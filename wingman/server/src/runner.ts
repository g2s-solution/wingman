/**
 * Runner design
 *
 * The MCP server process never holds a pipe to the agent. `startRun` spawns a detached
 * supervisor (`node <entry> --supervise <runId>`, own process group, `unref`ed) whose stdout
 * and stderr are a file descriptor on `events.jsonl` opened here. The run spec (including the
 * prompt) is handed to the supervisor on stdin and is never written to disk; the supervisor's
 * environment is the adapter's allowlisted env, so no credential or caller variable reaches it.
 * The supervisor spawns the agent command with a pipe to itself, tees every raw line to
 * `events.jsonl`, parses events through the adapter and, when the agent ends, writes
 * `result.md` and the final status. Because the supervisor is the group leader, cancel and the
 * wall-clock timeout signal the whole group.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync, rmSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { relative, join, isAbsolute } from 'node:path';
import { getAdapter } from './adapters/index.js';
import { maskSecrets } from './mask.js';
import {
  DEFAULT_PRESET,
  defaultMaxTurns,
  guardPrompt,
  parseStatusLine,
  runMayCommit,
  resolveTools,
} from './guard.js';
import { assertMcpRequest, mcpConfigFile, removeMcpConfig } from './mcp.js';
import { runDir, wingmanHome } from './paths.js';
import { breakerConfig, isAccountFailure, tripBreaker } from './breaker.js';
import { classifyFailure, isLimitReason, limitDurationMs, type FailureReason } from './failure.js';
import {
  assertModelName,
  markLimited,
  RATE_LIMIT_REASON,
  recordRateLimit,
  resolveModel,
} from './registry.js';
import {
  appendEvent,
  createRun,
  type EventLog,
  listRuns,
  pruneEvents,
  modifyMeta,
  openEventLog,
  patchRunning,
  readMeta,
  updateStatus,
  writeResult,
} from './runs.js';
import { isAlive, isSameProcess, readStartTime } from './proc.js';
import { reconcile } from './reconcile.js';
import { assertCanStart, currentDepth } from './self.js';
import { changedSince, takeSnapshot, type GuardrailChange } from './snapshot.js';
import {
  baseBranches,
  createWorktree,
  DEFAULT_ADD_TIMEOUT_MS,
  DEFAULT_SETUP_TIMEOUT_MS,
  START_BUDGET_MS,
  defaultExec,
  releaseLocksOf,
  removeWorktree,
  runSetup,
  setLockOwner,
  withoutProxy,
  type ExecFn,
} from './worktree.js';
import {
  TERMINAL_STATUSES,
  type Account,
  type Adapter,
  type RateLimitInfo,
  type RefSnapshot,
  type RunMeta,
  type RunStatus,
  type StartSpec,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const KILL_GRACE_MS = 3000;
const DRAIN_MS = 2000;
const MAX_EVENTS_BYTES = 20 * 1024 * 1024;

const PLUGIN_COMMAND = /\bclaude\s+plugins?\s+(?:install|update|uninstall)\b/i;
const PLUGIN_UPDATED = /\bplugins?\s+(?:was\s+|were\s+|has\s+been\s+|have\s+been\s+)?updated\b/i;

/** An explicit plugin command, or a sentence that names claude and says a plugin was updated. */
export function reportsPluginChange(text: string): boolean {
  if (PLUGIN_COMMAND.test(text)) return true;
  return text
    .split(/[.!?\n]+/)
    .some((sentence) => /\bclaude\b/i.test(sentence) && PLUGIN_UPDATED.test(sentence));
}

export interface StartRunOptions {
  account: Account;
  prompt: string;
  cwd: string;
  model?: string;
  preset?: string;
  allowed_tools?: string[];
  /** Names of MCP servers from the account's own config to load into the run (Claude accounts with `mcp_allow`). */
  mcp_servers?: string[];
  max_turns?: number;
  worktree?: boolean;
  /** Create a run branch in the worktree; default: only when the run may commit (not the readonly preset). */
  create_branch?: boolean;
  lock_key?: string;
  parentEnv?: NodeJS.ProcessEnv;
  adapter?: Adapter;
  /** Wall-clock limit for the agent; a hung child is killed and the run is `failed`. */
  timeout_ms?: number;
  /** Shell command run in a fresh worktree before the task. */
  setup?: string;
  /** Script the supervisor is started from; defaults to the running entry (`process.argv[1]`). */
  supervisorEntry?: string;
  exec?: ExecFn;
  /** `git worktree add`; default 60s. */
  worktree_timeout_ms?: number;
  /** The setup command; default 600s. */
  setup_timeout_ms?: number;
  /** Total start phase (worktree add, setup); default 15 min, below reconcile's grace. */
  start_budget_ms?: number;
}

interface SupervisorPayload {
  repo?: string;
  ref_snapshot?: RefSnapshot;
  provider: string;
  command: string;
  args: string[];
  prompt: string;
  cwd: string;
  timeout_ms: number;
  wingman_home: string;
  /** The agent cannot commit in a worktree: the supervisor commits its changes after the run. */
  auto_commit?: boolean;
}

export interface Outcome {
  status: RunStatus;
  text: string;
  /** Set for failed, failed_no_report and rate_limited. */
  reason?: FailureReason;
}

export function mapOutcome(input: {
  finished: { result: string | null; is_error: boolean; max_turns?: boolean } | undefined;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  rateRejected: boolean;
  spawnError?: string;
  provider?: string;
}): Outcome {
  const { finished, exitCode, timedOut, rateRejected } = input;
  const exit = `exit code ${exitCode ?? 'none'}${input.signal ? `, signal ${input.signal}` : ''}`;
  // a result that arrived before the kill stands; the kill then explains any nonzero exit
  const killedAfterResult = timedOut && finished !== undefined;
  if (timedOut && !killedAfterResult) {
    return {
      status: 'failed',
      text: `[wingman] agent exceeded the time limit and was killed (${exit})`,
      reason: 'timeout',
    };
  }
  if (!finished) {
    const detail = input.spawnError ? `could not start: ${input.spawnError}` : exit;
    if (rateRejected) {
      return {
        status: 'rate_limited',
        text: `[wingman] rate limited before a result (${detail})`,
        reason: 'rate_limit',
      };
    }
    return {
      status: 'failed_no_report',
      text: `[wingman] agent ended without a result message (${detail})`,
      reason: input.spawnError ? 'spawn' : 'other',
    };
  }
  if (finished.max_turns) {
    return {
      status: 'partial',
      text:
        finished.result ??
        '[wingman] the agent stopped at its turn limit (max_turns) before finishing',
    };
  }
  const text = finished.result ?? '';
  if (finished.is_error || (!killedAfterResult && exitCode !== null && exitCode !== 0)) {
    const found = classifyFailure(text);
    // a report of a run that merely exited nonzero is the task's text, even when it mentions a limit
    const reason = finished.is_error || !isLimitReason(found) ? found : 'other';
    // a 429 or quota error arrives as an error result without any rate_limit_event
    if (rateRejected || isLimitReason(reason)) {
      return {
        status: 'rate_limited',
        text,
        reason: isLimitReason(reason) ? reason : 'rate_limit',
      };
    }
    return { status: 'failed', text, reason };
  }
  if ((input.provider ?? 'claude') === 'claude' && reportsPluginChange(text))
    return { status: 'needs_caller', text };
  // a clean finish without the status line is a formatting miss, not a question for the caller
  return { status: parseStatusLine(text) ?? 'no_status', text };
}

const CLEAN_STATUSES: readonly RunStatus[] = [
  'done',
  'partial',
  'blocked',
  'needs_input',
  'no_status',
];

const CHANGE_NOTES: Record<GuardrailChange, string> = {
  refs: 'the base branch or caller branch ref',
  config: 'the local git config',
  hooks: 'the git hooks directory',
};

/** A run that moved a ref, or changed the local config or hooks it must not touch, goes back to the caller. */
export function flagGuardrail(outcome: Outcome, changed: GuardrailChange[]): Outcome {
  const what = changed.map((c) => CHANGE_NOTES[c]).join(' and ');
  const note = `[wingman] guardrail: ${what} changed while this run was active (the run, or you, moved it). Review with git before trusting this result.`;
  return {
    ...outcome,
    status: CLEAN_STATUSES.includes(outcome.status) ? 'needs_caller' : outcome.status,
    text: `${outcome.text}\n\n${note}`,
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const RISKY_STAGED_PATH =
  /(^|\/)(\.env(\..*)?|.*\.pem|id_(rsa|ed25519|ecdsa).*|auth\.json|\.credentials\.json|api-key\.env|\.netrc)$/;

/** Config that would make git run a program or sign with a key while wingman commits for the agent. */
const SAFE_GIT = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.sshCommand=false',
];

/** Commits what a provider that cannot commit left in the worktree; returns a note for the report. */
/** A full disk or a run directory removed under us must not kill the supervisor and lose the result. */
export function recordEvent(runId: string, line: string, log?: EventLog): void {
  try {
    if (log) log.append(line);
    else appendEvent(runId, line);
  } catch {
    // the event is dropped; the run goes on
  }
}

async function commitForAgent(cwd: string, runId: string): Promise<string> {
  const exec = defaultExec;
  const env = {
    ...withoutProxy(process.env),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  const opts = { cwd, env, timeoutMs: 60_000 };
  const git = (...args: string[]) => exec('git', [...SAFE_GIT, ...args], opts);
  const failed =
    '[wingman] the agent left changes in the worktree and wingman could not commit them';
  const status = await git('status', '--porcelain');
  if (status.code !== 0) return failed;
  if (status.stdout.trim() === '') return '';
  if ((await git('add', '-A')).code !== 0) return failed;
  // -z: without it git C-quotes a path with non-ASCII characters and the credential-name match misses it
  const staged = await git('diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff');
  const fields = staged.stdout.split('\0');
  const entries: { meta: string; path: string }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    entries.push({ meta: fields[i]!, path: fields[i + 1]! });
  }
  const risky = entries.filter(({ meta, path }) => {
    const modes = meta.replace(/^:/, '').split(' ');
    return (
      modes[0] === '160000' ||
      modes[1] === '160000' ||
      modes[1] === '120000' ||
      RISKY_STAGED_PATH.test(path)
    );
  });
  if (staged.code !== 0 || risky.length > 0) {
    await git('reset', '-q');
    return risky.length > 0
      ? `[wingman] the agent left changes in the worktree and wingman did not commit them: ${risky.length} staged entries are symlinks, nested repositories or look like credential files`
      : failed;
  }
  const commit = await git(
    '-c',
    'user.name=wingman',
    '-c',
    'user.email=wingman@localhost',
    'commit',
    '--no-verify',
    '-q',
    '-m',
    `wingman run ${runId}`,
  );
  return commit.code === 0
    ? '[wingman] the agent cannot commit here; wingman committed its changes on the run branch'
    : failed;
}

export async function runSupervisor(runId: string): Promise<void> {
  const payload = JSON.parse(await readStdin()) as SupervisorPayload;
  const childEnv = { ...process.env } as Record<string, string>;
  process.env.WINGMAN_HOME = payload.wingman_home;
  const adapter = getAdapter(payload.provider);
  const parseLine = adapter.createLineParser?.() ?? ((line: string) => adapter.parseLine(line));

  let sessionRateLimit: RateLimitInfo | undefined;
  let rejectedRateLimit: RateLimitInfo | undefined;
  let rateRejected = false;
  let finished:
    | {
        result: string | null;
        is_error: boolean;
        permission_denials: string[];
        max_turns?: boolean;
      }
    | undefined;
  let timedOut = false;
  let spawnError: string | undefined;
  let eventLog: EventLog | undefined;
  try {
    eventLog = openEventLog(runId, MAX_EVENTS_BYTES);
  } catch {
    // recordEvent falls back to one append per line
  }

  const child: ChildProcess = spawn(payload.command, payload.args, {
    cwd: payload.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // the prompt travels over stdin so it never shows in the process list; an agent that exits
  // without reading it surfaces as EPIPE
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(payload.prompt);

  const terminateGroup = (): void => {
    try {
      process.kill(-process.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
  };
  process.on('SIGTERM', () => {
    setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
  });

  let timer: NodeJS.Timeout | undefined;
  if (payload.timeout_ms > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      terminateGroup();
    }, payload.timeout_ms);
  }

  if (child.stdout) {
    createInterface({ input: child.stdout }).on('line', (line) => {
      recordEvent(runId, line, eventLog);
      for (const event of parseLine(line)) {
        if (event.kind === 'rate_limited') {
          sessionRateLimit = event.info;
          if (adapter.isRateLimitRejected(event.info)) {
            rateRejected = true;
            rejectedRateLimit = event.info;
          }
        } else if (event.kind === 'finished') {
          finished = event;
        }
      }
    });
  }
  child.stderr?.on('data', (chunk: Buffer) => {
    recordEvent(
      runId,
      JSON.stringify({ type: 'stderr', text: chunk.toString('utf8').slice(0, 2000) }),
      eventLog,
    );
  });
  child.on('error', (err) => {
    spawnError = err.message;
  });

  // `close` waits for every holder of the pipes, so a grandchild that outlives the agent would
  // hang the run: finalize on `exit` once the pipes had a short time to drain.
  const end = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    let settled = false;
    const settle = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    };
    child.on('close', (code, signal) => settle(code, signal));
    child.on('exit', (code, signal) => {
      setTimeout(() => settle(code, signal), DRAIN_MS).unref();
    });
    child.on('error', () => settle(null, null));
  });
  if (timer) clearTimeout(timer);
  removeMcpConfig(runId);
  try {
    eventLog?.close();
  } catch {
    // nothing left to flush
  }

  const current = readMeta(runId);
  if (TERMINAL_STATUSES.includes(current.status)) return;
  let commitNote = '';
  if (payload.auto_commit) {
    commitNote = timedOut
      ? '[wingman] the run timed out; any changes it made are left uncommitted in the worktree'
      : await commitForAgent(payload.cwd, runId);
  }
  const input: Parameters<typeof mapOutcome>[0] = {
    finished,
    exitCode: end.code,
    signal: end.signal,
    timedOut,
    rateRejected,
    provider: payload.provider,
  };
  if (spawnError !== undefined) input.spawnError = spawnError;
  let outcome = mapOutcome(input);
  if (payload.repo && payload.ref_snapshot) {
    const changed = await changedSince(defaultExec, payload.repo, payload.ref_snapshot);
    if (changed.length > 0) outcome = flagGuardrail(outcome, changed);
  }
  if (commitNote) outcome = { ...outcome, text: `${outcome.text}\n\n${commitNote}` };
  writeResult(runId, outcome.text);
  const patch: Partial<Omit<RunMeta, 'id' | 'status'>> = {
    exit_code: end.code,
    permission_denials: [...new Set(finished?.permission_denials ?? [])],
  };
  if (sessionRateLimit) patch.rate_limit = sessionRateLimit;
  // before the status flips, so a caller that sees `rate_limited` also sees the account limited
  if (outcome.reason !== undefined) patch.failure_reason = outcome.reason;
  if (outcome.status === 'rate_limited') {
    const recorded = await recordRateLimit(current.account, rejectedRateLimit);
    if (!recorded && !rateRejected) {
      // limited by its error text alone: no rate_limit_event told us when it resets
      await markLimited(
        current.account,
        new Date(Date.now() + limitDurationMs(outcome.text)),
        RATE_LIMIT_REASON,
        true,
      ).catch(() => undefined);
    }
  } else if (outcome.status === 'failed' || outcome.status === 'failed_no_report') {
    const scope = isAccountFailure({ timedOut, spawnError, text: outcome.text })
      ? 'account'
      : 'run';
    patch.failure_scope = scope;
    const ended: RunMeta = {
      ...current,
      status: outcome.status,
      failure_scope: scope,
      finished_at: new Date().toISOString(),
    };
    const others = listRuns().filter((r) => r.id !== runId);
    await tripBreaker(current.account, breakerConfig(), [...others, ended]).catch(() => false);
  }
  try {
    updateStatus(runId, outcome.status, patch);
  } catch {
    // the run was cancelled while we were finalizing; the cancel status stands
  }
  pruneEvents(runId, MAX_EVENTS_BYTES);
}

/**
 * Takes down whatever the agent left behind in the supervisor's process group. The supervisor
 * is the group leader and has a SIGTERM handler, so the first signal spares it; the final
 * SIGKILL ends the supervisor too, which is why it runs only after the run is finalized.
 */
async function reapGroup(): Promise<void> {
  try {
    process.kill(-process.pid, 'SIGTERM');
  } catch {
    return;
  }
  await sleepMs(500);
  try {
    process.kill(-process.pid, 'SIGKILL');
  } catch {
    // not a group leader, or the group is already gone
  }
}

/** Call first thing in the process entry; returns true when this process is a supervisor. */
export function maybeRunSupervisor(argv: string[] = process.argv): boolean {
  const index = argv.indexOf('--supervise');
  const runId = index === -1 ? undefined : argv[index + 1];
  if (!runId) return false;
  runSupervisor(runId).then(
    async () => {
      await reapGroup();
      process.exit(0);
    },
    async (err: unknown) => {
      removeMcpConfig(runId);
      process.stderr.write(
        `supervisor failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      try {
        updateStatus(runId, 'failed_no_report', { exit_code: null, failure_reason: 'other' });
      } catch {
        // already terminal or run missing
      }
      await reapGroup();
      process.exit(1);
    },
  );
  return true;
}

async function gitOut(exec: ExecFn, cwd: string, args: string[]): Promise<string | undefined> {
  const res = await exec('git', args, { cwd, env: process.env });
  return res.code === 0 ? res.stdout.trim() : undefined;
}

function launchSupervisor(
  meta: RunMeta,
  payload: SupervisorPayload,
  env: Record<string, string>,
  entry: string,
): { pid: number; startTime: string | undefined } {
  const dir = runDir(meta.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(join(dir, 'events.jsonl'), 'a', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [entry, '--supervise', meta.id], {
      detached: true,
      stdio: ['pipe', fd, fd],
      env,
      cwd: payload.cwd,
    });
  } finally {
    closeSync(fd);
  }
  child.on('error', () => {
    try {
      updateStatus(meta.id, 'failed_no_report', { failure_reason: 'spawn' });
    } catch {
      // already terminal
    }
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('Could not start the supervisor process');
  const startTime = readStartTime(pid);
  const patch: Partial<Omit<RunMeta, 'id' | 'status'>> = {
    pid,
    started_at: new Date().toISOString(),
  };
  if (startTime !== undefined) patch.pid_start_time = startTime;
  try {
    patchRunning(meta.id, patch);
  } catch (err) {
    // the run was ended during start: the supervisor never gets its payload, so stop it
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    throw err;
  }
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(JSON.stringify(payload));
  child.unref();
  return { pid, startTime };
}

export async function startRun(opts: StartRunOptions): Promise<RunMeta> {
  const parentEnv = opts.parentEnv ?? process.env;
  assertCanStart(parentEnv);
  const adapter = opts.adapter ?? getAdapter(opts.account.provider);
  if (!adapter.capabilities.allowedTools && opts.allowed_tools !== undefined) {
    throw new Error(
      `allowed_tools are Claude tool rules and are not supported for provider "${adapter.provider}"; choose a preset instead`,
    );
  }
  const mcpServers = opts.mcp_servers !== undefined && opts.mcp_servers.length > 0;
  if (mcpServers) {
    if (!adapter.capabilities.mcpServers) {
      throw new Error(
        `mcp_servers are not supported for provider "${adapter.provider}"; only Claude accounts can load MCP servers`,
      );
    }
    assertMcpRequest(opts.account, opts.mcp_servers ?? [], opts.allowed_tools);
  }
  const model = resolveModel(opts.account, opts.model);
  if (model !== undefined) assertModelName(model);
  if (!adapter.capabilities.maxTurns && opts.max_turns !== undefined) {
    throw new Error(
      `max_turns is not supported for provider "${adapter.provider}"; the run is bounded by its time limit`,
    );
  }
  const exec = opts.exec ?? defaultExec;
  const depth = currentDepth(parentEnv) + 1;
  const tools = resolveTools({
    ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
    ...(opts.allowed_tools !== undefined ? { allowed_tools: opts.allowed_tools } : {}),
  });

  const top = await gitOut(exec, opts.cwd, ['rev-parse', '--show-toplevel']);
  const callerBranch = top
    ? await gitOut(exec, top, ['rev-parse', '--abbrev-ref', 'HEAD'])
    : undefined;
  const mayCommit = runMayCommit(opts.preset, opts.allowed_tools);
  if (top && callerBranch !== undefined && mayCommit) {
    if (callerBranch === 'HEAD') throw new Error('Refusing to start a run on a detached HEAD');
    if (!opts.worktree && (await baseBranches(exec, top, parentEnv)).includes(callerBranch)) {
      throw new Error(
        `Refusing to start a run on the base branch "${callerBranch}" without a worktree; use a worktree or switch to a feature branch`,
      );
    }
  }
  if (opts.create_branch === false && mayCommit && opts.worktree) {
    throw new Error(
      'branch:false is only for runs that cannot commit: commits in a detached worktree would be lost on cleanup',
    );
  }
  const repo = opts.worktree ? top : undefined;
  if (opts.lock_key !== undefined && !repo) {
    throw new Error('lock_key needs a worktree run inside a git repository');
  }
  if (opts.setup !== undefined && !repo) {
    throw new Error(
      'setup needs a worktree run inside a git repository: pass worktree:true (the readonly preset runs in cwd by default)',
    );
  }
  const offset = repo ? offsetInRepo(repo, opts.cwd) : '';

  const sessionId = randomUUID();
  const meta = createRun({
    account: opts.account.id,
    cwd: opts.cwd,
    run_cwd: opts.cwd,
    session_id: sessionId,
    depth,
    prompt_chars: opts.prompt.length,
    ...(top !== undefined ? { repo: top } : {}),
    ...(callerBranch !== undefined ? { branch: callerBranch } : {}),
    ...(opts.lock_key !== undefined ? { lock_key: opts.lock_key } : {}),
    ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
  });

  const deadline = Date.now() + (opts.start_budget_ms ?? START_BUDGET_MS);
  let runCwd = opts.cwd;
  let lockPath: string | undefined;
  try {
    if (repo && callerBranch !== undefined) {
      const wt = await createWorktree({
        repo,
        callerBranch,
        runId: meta.id,
        env: parentEnv,
        exec,
        deadline,
        createBranch: opts.create_branch ?? mayCommit,
        ...(opts.lock_key !== undefined ? { lock_key: opts.lock_key } : {}),
        ...(opts.worktree_timeout_ms !== undefined
          ? { addTimeoutMs: opts.worktree_timeout_ms }
          : {}),
      });
      lockPath = wt.lockPath;
      meta.worktree = wt.path;
      if (wt.branch !== undefined) meta.run_branch = wt.branch;
      runCwd = offset ? join(wt.path, offset) : wt.path;
      meta.run_cwd = runCwd;
      patchRunning(meta.id, {
        worktree: wt.path,
        ...(wt.branch !== undefined ? { run_branch: wt.branch } : {}),
        run_cwd: runCwd,
      });
      if (opts.setup) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('Worktree setup skipped: the start budget is used up');
        const setup = await runSetup(
          wt.path,
          opts.setup,
          adapter.buildEnv(parentEnv, opts.account, depth),
          Math.min(opts.setup_timeout_ms ?? DEFAULT_SETUP_TIMEOUT_MS, left),
        );
        if (!setup.ok) {
          throw new Error(
            `Worktree setup command failed: ${maskSecrets(setup.output).slice(-300)}`,
          );
        }
      }
    }
  } catch (err) {
    await discardStart(meta, exec);
    throw err;
  }

  if (top && callerBranch !== undefined) {
    const snapshot = await takeSnapshot(exec, top, callerBranch).catch(() => undefined);
    if (snapshot) {
      meta.ref_snapshot = snapshot;
      patchRunning(meta.id, { ref_snapshot: snapshot });
    }
  }

  const maxTurns = adapter.capabilities.maxTurns
    ? (opts.max_turns ?? defaultMaxTurns(opts.preset))
    : undefined;
  const spec: StartSpec = {
    prompt: opts.prompt,
    cwd: runCwd,
    allowed_tools: tools.allowed,
    disallowed_tools: tools.disallowed,
    session_id: sessionId,
    append_system_prompt: guardPrompt(adapter.provider),
    preset: opts.preset ?? DEFAULT_PRESET,
    ...(mcpServers
      ? { mcp_servers: opts.mcp_servers ?? [], mcp_config_path: mcpConfigFile(meta.id) }
      : {}),
    ...(model !== undefined ? { model } : {}),
    ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
  };
  try {
    const autoCommit =
      !adapter.capabilities.agentCommits &&
      mayCommit &&
      opts.worktree === true &&
      meta.run_branch !== undefined;
    return spawnRun(meta, opts, adapter, spec, depth, parentEnv, lockPath, autoCommit);
  } catch (err) {
    await discardStart(meta, exec);
    throw err;
  }
}

/** Offset of `cwd` inside `repo`, from realpaths so a symlinked cwd resolves to the same place. */
function offsetInRepo(repo: string, cwd: string): string {
  const rel = relative(realpathSync(repo), realpathSync(cwd));
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('cwd resolves outside its git repository');
  }
  return rel;
}

/** Undoes a start that failed before the agent ran: worktree, run branch, lock and run directory. */
async function discardStart(meta: RunMeta, exec: ExecFn): Promise<void> {
  try {
    updateStatus(meta.id, 'failed_no_report');
  } catch {
    // already terminal or run dir gone
  }
  if (meta.worktree) {
    try {
      // the disk copy may predate the worktree when the start-phase patch was refused
      modifyMeta(meta.id, (current) => ({ ...current, worktree: meta.worktree }));
    } catch {
      // run dir gone
    }
    await removeWorktree(meta.id, exec).catch(() => undefined);
  }
  await deleteRunBranch(meta, exec);
  releaseLocksOf(meta.id);
  rmSync(runDir(meta.id), { recursive: true, force: true });
}

/** Deletes the run branch a failed start created; only a branch named for this run, never another. */
async function deleteRunBranch(meta: RunMeta, exec: ExecFn): Promise<void> {
  const branch = meta.run_branch;
  if (!branch || !meta.repo) return;
  if (branch !== `wingman/${meta.id}` && !branch.endsWith(`-wm-${meta.id}`)) return;
  await exec('git', ['branch', '-D', branch], {
    cwd: meta.repo,
    env: withoutProxy(process.env),
    timeoutMs: DEFAULT_ADD_TIMEOUT_MS,
  }).catch(() => undefined);
}

function spawnRun(
  meta: RunMeta,
  opts: Pick<StartRunOptions, 'account' | 'timeout_ms' | 'supervisorEntry'>,
  adapter: Adapter,
  spec: StartSpec,
  depth: number,
  parentEnv: NodeJS.ProcessEnv,
  lockPath: string | undefined,
  autoCommit: boolean,
): RunMeta {
  const { command, args } = adapter.buildCommand(opts.account, spec);
  const payload: SupervisorPayload = {
    ...(meta.repo !== undefined ? { repo: meta.repo } : {}),
    ...(meta.ref_snapshot !== undefined ? { ref_snapshot: meta.ref_snapshot } : {}),
    provider: adapter.provider,
    command,
    args,
    prompt: adapter.buildPrompt ? adapter.buildPrompt(spec) : spec.prompt,
    cwd: spec.cwd,
    ...(autoCommit ? { auto_commit: true } : {}),
    timeout_ms: opts.timeout_ms ?? DEFAULT_TIMEOUT_MS,
    wingman_home: wingmanHome(),
  };
  const entry = opts.supervisorEntry ?? process.argv[1];
  try {
    if (!entry) throw new Error('No supervisor entry script');
    const { pid } = launchSupervisor(
      meta,
      payload,
      adapter.buildEnv(parentEnv, opts.account, depth, spec),
      entry,
    );
    if (lockPath) setLockOwner(lockPath, pid);
  } catch (err) {
    try {
      updateStatus(meta.id, 'failed_no_report', { failure_reason: 'spawn' });
    } catch {
      // already terminal
    }
    releaseLocksOf(meta.id);
    throw err;
  }
  return readMeta(meta.id);
}

export interface CancelResult {
  cancelled: boolean;
  killed: boolean;
  reason?: string;
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function cancelRun(runId: string): Promise<CancelResult> {
  const meta = reconcile(readMeta(runId));
  if (meta.status !== 'running') {
    return { cancelled: false, killed: false, reason: `run is already ${meta.status}` };
  }
  const pid = meta.pid;
  if (pid === undefined)
    return { cancelled: false, killed: false, reason: 'run has no recorded pid' };
  if (!isSameProcess(pid, meta.pid_start_time)) {
    return {
      cancelled: false,
      killed: false,
      reason: 'recorded pid is gone or was reused by another process; nothing was killed',
    };
  }
  try {
    updateStatus(runId, 'cancelled');
  } catch {
    return { cancelled: false, killed: false, reason: 'run finished while cancelling' };
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // group already gone
  }
  const deadline = Date.now() + KILL_GRACE_MS + 1000;
  while (isAlive(pid) && Date.now() < deadline) await sleepMs(50);
  if (isAlive(pid) && isSameProcess(pid, meta.pid_start_time)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // group already gone
    }
  }
  return { cancelled: true, killed: true };
}

export async function waitForRun(
  runId: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<RunMeta> {
  const pollMs = opts.pollMs ?? 500;
  const deadline = opts.timeoutMs === undefined ? Infinity : Date.now() + opts.timeoutMs;
  for (;;) {
    const meta = reconcile(readMeta(runId));
    if (TERMINAL_STATUSES.includes(meta.status)) return meta;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for run ${runId}`);
    await sleepMs(pollMs);
  }
}
