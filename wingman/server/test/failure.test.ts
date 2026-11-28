import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { consecutiveFailures, isAccountFailure } from '../src/breaker.js';
import {
  classifyFailure,
  DEFAULT_LIMIT_MS,
  limitDurationMs,
  MAX_LIMIT_MS,
  parseResetDuration,
} from '../src/failure.js';
import { loadAccounts, saveAccounts } from '../src/registry.js';
import { mapOutcome, waitForRun } from '../src/runner.js';
import { createRun, listRuns, readMeta, runSummary, updateStatus } from '../src/runs.js';
import { createHandlers } from '../src/tools.js';
import type { Account } from '../src/types.js';
import { bundleSupervisor, makeLauncher, tmp } from './helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('classifyFailure', () => {
  it.each([
    [
      "API Error: Request rejected (429) This request would exceed your account's rate limit. Please try again later. (reset after 23h 45m 11s)",
      'rate_limit',
    ],
    ['API Error: 429 Too Many Requests', 'rate_limit'],
    ['all claude accounts have exhausted their quota', 'quota'],
    ['this api key reached its daily usage quota (97%), resets in 30m', 'quota'],
    ['Not logged in · Please run /login', 'auth'],
    ['API Error: 401 unauthorized', 'auth'],
    ['[wingman] agent exceeded the time limit and was killed (exit code 143)', 'timeout'],
    ['[wingman] agent ended without a result message (could not start: spawn x ENOENT)', 'spawn'],
    ['the tests failed', 'other'],
    ['', 'other'],
  ])('%s -> %s', (text, reason) => {
    expect(classifyFailure(text)).toBe(reason);
  });

  it('reads quota and rate-limit words from the head only, so a long report that mentions them is not one', () => {
    const long = `${'The build failed in module x. '.repeat(50)} We also added a rate limit and a daily usage quota.`;
    expect(classifyFailure(long)).toBe('other');
  });

  it('does not take a word that merely contains "limit" for a rate limit', () => {
    expect(classifyFailure('the rate limiter module has a bug')).toBe('other');
  });
});

describe('parseResetDuration', () => {
  it.each([
    ['(reset after 23h 45m 11s)', ((23 * 60 + 45) * 60 + 11) * 1000],
    ['resets in 30m', 30 * MIN],
    ['please try again in 2h', 2 * HOUR],
    ['try again in 2 hours and 5 minutes', 2 * HOUR + 5 * MIN],
    ['limit hit, back in 90 seconds', 90_000],
    ['reset after 1d 2h', 26 * HOUR],
  ])('%s', (text, ms) => {
    expect(parseResetDuration(text)).toBe(ms);
  });

  it('returns undefined without a usable duration', () => {
    expect(parseResetDuration('rate limited')).toBeUndefined();
    expect(parseResetDuration('resets in 0m')).toBeUndefined();
    expect(parseResetDuration('')).toBeUndefined();
    expect(parseResetDuration('stopped in 3 files')).toBeUndefined();
  });

  it('reads milliseconds as a small positive wait of at least one second', () => {
    expect(parseResetDuration('retry in 500ms')).toBe(1000);
    expect(parseResetDuration('retry in 2500 milliseconds')).toBe(2500);
  });

  it('reads only the head of the text', () => {
    const late = `${'x '.repeat(600)}the build will finish in 5 minutes`;
    expect(parseResetDuration(late)).toBeUndefined();
    expect(limitDurationMs(late)).toBe(DEFAULT_LIMIT_MS);
    expect(parseResetDuration('rate limited, retry in 5 minutes')).toBe(5 * MIN);
  });
});

describe('limitDurationMs', () => {
  it('adds a minute to a quoted wait, defaults to one hour and caps at a day plus a minute', () => {
    expect(limitDurationMs('resets in 30m')).toBe(31 * MIN);
    expect(limitDurationMs('rate limited')).toBe(DEFAULT_LIMIT_MS);
    expect(limitDurationMs('reset after 6d')).toBe(MAX_LIMIT_MS);
    expect(MAX_LIMIT_MS).toBe(24 * HOUR + MIN);
  });
});

describe('isAccountFailure with limit texts', () => {
  it('does not count quota or rate-limit texts: those runs end rate_limited', () => {
    expect(isAccountFailure({ timedOut: false, text: 'API Error: Request rejected (429)' })).toBe(
      false,
    );
    expect(
      isAccountFailure({ timedOut: false, text: 'all claude accounts have exhausted their quota' }),
    ).toBe(false);
    expect(isAccountFailure({ timedOut: false, text: 'Not logged in' })).toBe(true);
  });
});

describe('mapOutcome and failure_reason', () => {
  const base = { exitCode: 1, signal: null, timedOut: false, rateRejected: false };
  const finished = (result: string) => ({ result, is_error: true });

  it('maps a 429 error result to rate_limited with the reason', () => {
    expect(
      mapOutcome({ ...base, finished: finished('API Error: Request rejected (429) slow down') }),
    ).toMatchObject({ status: 'rate_limited', reason: 'rate_limit' });
    expect(
      mapOutcome({ ...base, finished: finished('all claude accounts have exhausted their quota') }),
    ).toMatchObject({ status: 'rate_limited', reason: 'quota' });
  });

  it('keeps other errors failed and records the reason', () => {
    expect(mapOutcome({ ...base, finished: finished('the build broke') })).toMatchObject({
      status: 'failed',
      reason: 'other',
    });
    expect(mapOutcome({ ...base, finished: finished('Not logged in') })).toMatchObject({
      status: 'failed',
      reason: 'auth',
    });
    expect(mapOutcome({ ...base, finished: undefined, timedOut: true })).toMatchObject({
      status: 'failed',
      reason: 'timeout',
    });
    expect(
      mapOutcome({ ...base, finished: undefined, spawnError: 'spawn x ENOENT' }),
    ).toMatchObject({ status: 'failed_no_report', reason: 'spawn' });
    expect(mapOutcome({ ...base, finished: undefined })).toMatchObject({
      status: 'failed_no_report',
      reason: 'other',
    });
  });

  it('a nonzero exit with an ordinary report that mentions a rate limit stays failed', () => {
    expect(
      mapOutcome({
        ...base,
        finished: {
          result: 'Added a rate limit to the login endpoint; 2 tests failed',
          is_error: false,
        },
      }),
    ).toMatchObject({ status: 'failed', reason: 'other' });
  });

  it('a rejected rate_limit_event still wins; a clean finish has no reason', () => {
    expect(
      mapOutcome({ ...base, rateRejected: true, finished: finished('You have hit your limit') }),
    ).toMatchObject({ status: 'rate_limited', reason: 'rate_limit' });
    const ok = mapOutcome({
      ...base,
      exitCode: 0,
      finished: { result: 'ok\nWINGMAN_STATUS: done', is_error: false },
    });
    expect(ok.status).toBe('done');
    expect(ok).not.toHaveProperty('reason');
  });
});

describe('runs that hit a 429 or a quota', () => {
  let home: string;
  let callerDir: string;
  let work: string;
  let entry: string;
  let saved: Record<string, string | undefined>;

  beforeAll(async () => {
    work = tmp('failure-bundle');
    entry = await bundleSupervisor(work);
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  beforeEach(() => {
    home = tmp('failure');
    callerDir = join(home, 'caller-profile');
    mkdirSync(callerDir);
    saved = {
      WINGMAN_HOME: process.env.WINGMAN_HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    };
    process.env.WINGMAN_HOME = join(home, 'state');
    process.env.CLAUDE_CONFIG_DIR = callerDir;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });

  function account(id: string, extra: Partial<Account> = {}): Account {
    return {
      id,
      label: id,
      config_dir: join(home, `profile-${id}`),
      provider: 'claude',
      command: 'claude',
      ...extra,
    };
  }

  async function runWith(mode: string) {
    const launcher = makeLauncher(work, mode, join(work, `log-${mode}.jsonl`));
    await saveAccounts({
      accounts: [
        account('a', { command: launcher }),
        account('b', { command: launcher }),
        account('self', { config_dir: callerDir }),
      ],
    });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: callerDir };
    const h = createHandlers({ env, supervisorEntry: entry, random: () => 0 });
    const started = await h.start({ account: 'a', prompt: 'task', cwd: tmp('cwd') });
    const done = await waitForRun(started.run_id as string, { timeoutMs: 20000, pollMs: 50 });
    const a = (await loadAccounts()).accounts.find((x) => x.id === 'a')!;
    return { h, done, a };
  }

  it('a 429 error result ends rate_limited and limits the account for the quoted wait', async () => {
    const before = Date.now();
    const { h, done, a } = await runWith('api_429');
    expect(done.status).toBe('rate_limited');
    expect(done.failure_reason).toBe('rate_limit');
    expect(done.failure_scope).toBeUndefined();
    expect(a).toMatchObject({ status: 'rate_limited', limited_reason: 'rate_limit' });
    const until = Date.parse(a.limited_until!);
    expect(until).toBeGreaterThanOrEqual(before + 2 * HOUR + 6 * MIN - 5000);
    expect(until).toBeLessThanOrEqual(Date.now() + 2 * HOUR + 6 * MIN + 5000);
    const status = await h.status({ run_id: done.id });
    expect(status).toMatchObject({ failure_reason: 'rate_limit', other_active_accounts: ['b'] });
    const list = h.list({}) as { runs: { failure_reason?: string }[] };
    expect(list.runs[0]!.failure_reason).toBe('rate_limit');
  });

  it('a quota text with a duration and one without both limit the account', async () => {
    const timed = await runWith('quota_text');
    expect(timed.done.failure_reason).toBe('quota');
    const wait = Date.parse(timed.a.limited_until!) - Date.now();
    expect(wait).toBeGreaterThan(30 * MIN);
    expect(wait).toBeLessThanOrEqual(31 * MIN + 5000);
  });

  it('a quota text without a duration limits the account for the default hour', async () => {
    const { done, a } = await runWith('quota_nodur');
    expect(done).toMatchObject({ status: 'rate_limited', failure_reason: 'quota' });
    const wait = Date.parse(a.limited_until!) - Date.now();
    expect(wait).toBeGreaterThan(HOUR - 60_000);
    expect(wait).toBeLessThanOrEqual(HOUR + 5000);
  });

  it('an allowed rate_limit_event followed by an ordinary error limits nothing', async () => {
    const { done, a } = await runWith('allowed_then_error');
    expect(done.status).toBe('failed');
    expect(done.failure_reason).toBe('other');
    expect(a.status).toBeUndefined();
  });

  it('loads an older failed meta that has no failure_reason, and the breaker still ignores it', () => {
    const meta = createRun({ account: 'a', cwd: home, session_id: 's', depth: 0, prompt_chars: 1 });
    updateStatus(meta.id, 'failed');
    expect(readMeta(meta.id).failure_reason).toBeUndefined();
    expect(runSummary(meta.id)).not.toHaveProperty('failure_reason');
    expect(consecutiveFailures(listRuns(), 'a')).toBe(0);
  });

  it('stores only the enum, never the error text', async () => {
    const { done } = await runWith('api_429');
    expect(JSON.stringify(readMeta(done.id))).not.toContain("account's rate limit");
    expect(JSON.stringify(runSummary(done.id, { limit: 1 }).failure_reason)).toBe('"rate_limit"');
  });
});
