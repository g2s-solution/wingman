import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runBranchGc } from '../src/gc.js';
import { createRun, readMeta, updateStatus } from '../src/runs.js';
import { git, makeRepo, tmp } from './helpers.js';

const BIN = resolve(__dirname, '../../bin/wingman');
const DAY = 24 * 60 * 60 * 1000;

let home: string;
let saved: string | undefined;

beforeEach(() => {
  home = tmp('gcb');
  saved = process.env.WINGMAN_HOME;
  process.env.WINGMAN_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.WINGMAN_HOME;
  else process.env.WINGMAN_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

function commitOn(repo: string, branch: string, file: string): void {
  git(repo, 'switch', '-q', '-c', branch);
  writeFileSync(join(repo, file), file);
  git(repo, 'add', file);
  git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', file);
  git(repo, 'switch', '-q', 'main');
}

interface Setup {
  repo: string;
  /** Branch of the finished run named for it; created from main unless `commits` adds one. */
  commits?: boolean;
  cleanedDaysAgo?: number | undefined;
  status?: 'done' | 'running';
  name?: (id: string) => string;
}

/** A terminal run whose run branch exists in `repo`; returns the run id and branch. */
function finishedRun(s: Setup): { id: string; branch: string } {
  const meta = createRun({
    account: 'a',
    cwd: s.repo,
    repo: s.repo,
    branch: 'main',
    session_id: 's',
    depth: 0,
    prompt_chars: 1,
  });
  const branch = (s.name ?? ((id: string) => `wingman/${id}`))(meta.id);
  if (s.commits) commitOn(s.repo, branch, `${meta.id}.txt`);
  else git(s.repo, 'branch', branch, 'main');
  const patch: Parameters<typeof updateStatus>[2] = { run_branch: branch };
  if (s.cleanedDaysAgo !== undefined) {
    patch.cleaned_at = new Date(Date.now() - s.cleanedDaysAgo * DAY).toISOString();
    patch.cleaned_action = 'accept';
  }
  updateStatus(meta.id, s.status ?? 'done', patch);
  return { id: meta.id, branch };
}

const branchesOf = (repo: string): string[] =>
  git(repo, 'branch', '--format=%(refname:short)').split('\n');

describe('runBranchGc', () => {
  it('reports by default and deletes nothing', async () => {
    const repo = makeRepo();
    const { branch } = finishedRun({ repo, cleanedDaysAgo: 40 });
    const list = await runBranchGc({ olderThanDays: 30 });
    expect(list).toMatchObject([{ branch, state: 'merged', action: 'would_delete' }]);
    expect(branchesOf(repo)).toContain(branch);
  });

  it('deletes a merged branch only with yes', async () => {
    const repo = makeRepo();
    const { branch } = finishedRun({ repo, cleanedDaysAgo: 40 });
    const list = await runBranchGc({ olderThanDays: 30, yes: true });
    expect(list[0]).toMatchObject({ branch, action: 'deleted' });
    expect(branchesOf(repo)).not.toContain(branch);
  });

  it('keeps a branch with unmerged commits unless force is also given', async () => {
    const repo = makeRepo();
    const { branch } = finishedRun({ repo, cleanedDaysAgo: 40, commits: true });
    const kept = await runBranchGc({ olderThanDays: 30, yes: true });
    expect(kept[0]).toMatchObject({ branch, state: 'unmerged', action: 'kept_unmerged' });
    expect(branchesOf(repo)).toContain(branch);
    const forcedDry = await runBranchGc({ olderThanDays: 30, force: true });
    expect(forcedDry[0]).toMatchObject({ action: 'would_delete' });
    expect(branchesOf(repo)).toContain(branch);
    const forced = await runBranchGc({ olderThanDays: 30, yes: true, force: true });
    expect(forced[0]).toMatchObject({ action: 'deleted' });
    expect(branchesOf(repo)).not.toContain(branch);
  });

  it('treats a branch as merged once the caller branch contains it', async () => {
    const repo = makeRepo();
    const { branch } = finishedRun({ repo, cleanedDaysAgo: 40, commits: true });
    git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '-q', branch);
    const list = await runBranchGc({ olderThanDays: 30, yes: true });
    expect(list[0]).toMatchObject({ state: 'merged', action: 'deleted' });
  });

  it('skips runs not cleaned, too young, still running, or with a foreign branch name', async () => {
    const repo = makeRepo();
    finishedRun({ repo });
    finishedRun({ repo, cleanedDaysAgo: 5 });
    finishedRun({ repo, cleanedDaysAgo: 40, status: 'running' });
    const foreign = finishedRun({ repo, cleanedDaysAgo: 40, name: () => 'feature/mine' });
    expect(await runBranchGc({ olderThanDays: 30, yes: true, force: true })).toEqual([]);
    expect(branchesOf(repo)).toContain(foreign.branch);
    expect(branchesOf(repo)).toContain('main');
  });

  it('accepts the -wm-<id> branch names too and ignores a branch that is already gone', async () => {
    const repo = makeRepo();
    const named = finishedRun({ repo, cleanedDaysAgo: 40, name: (id) => `claude/x-wm-${id}` });
    const gone = finishedRun({ repo, cleanedDaysAgo: 40 });
    git(repo, 'branch', '-D', gone.branch);
    const list = await runBranchGc({ olderThanDays: 30, yes: true });
    expect(list.map((c) => c.branch)).toEqual([named.branch]);
  });

  it('never deletes a branch that is also the caller branch, even with force', async () => {
    const repo = makeRepo();
    const { id, branch } = finishedRun({ repo, cleanedDaysAgo: 40, commits: true });
    updateStatus(id, 'done', { branch });
    const list = await runBranchGc({ olderThanDays: 30, yes: true, force: true });
    expect(list).toMatchObject([
      { branch, action: 'skipped', note: 'branch is the caller branch' },
    ]);
    expect(branchesOf(repo)).toContain(branch);
  });

  it('reports a failure instead of deleting a branch that is checked out in a worktree', async () => {
    const repo = makeRepo();
    const { branch } = finishedRun({ repo, cleanedDaysAgo: 40 });
    git(repo, 'worktree', 'add', '-q', join(home, 'wt'), branch);
    const list = await runBranchGc({ olderThanDays: 30, yes: true });
    expect(list[0]).toMatchObject({ branch, action: 'failed' });
    expect(branchesOf(repo)).toContain(branch);
  });
});

describe('wingman gc --branches', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [BIN, 'gc', ...args], {
      env: { ...process.env, WINGMAN_HOME: home },
      encoding: 'utf8',
    });

  it('lists in a dry run by default, deletes with --yes, and keeps unmerged without --force', () => {
    const repo = makeRepo();
    const merged = finishedRun({ repo, cleanedDaysAgo: 40 });
    const unmerged = finishedRun({ repo, cleanedDaysAgo: 40, commits: true });

    const dry = run('--branches');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain(`would_delete merged ${merged.branch}`);
    expect(dry.stdout).toContain(`kept_unmerged unmerged ${unmerged.branch}`);
    expect(dry.stdout).toMatch(/\(dry run\): would delete 1, keep 1 unmerged; pass --yes/);
    expect(branchesOf(repo)).toContain(merged.branch);

    const yes = run('--branches', '--yes');
    expect(yes.stdout).toMatch(/deleted 1, kept 1 unmerged, failed 0/);
    expect(branchesOf(repo)).not.toContain(merged.branch);
    expect(branchesOf(repo)).toContain(unmerged.branch);

    expect(run('--branches', '--yes', '--force').stdout).toMatch(/deleted 1/);
    expect(branchesOf(repo)).not.toContain(unmerged.branch);
    expect(readMeta(merged.id).run_branch).toBe(merged.branch);
  });

  it('--dry-run wins over --yes, and --yes alone is a usage error', () => {
    const repo = makeRepo();
    const { branch } = finishedRun({ repo, cleanedDaysAgo: 40 });
    expect(run('--branches', '--yes', '--dry-run').stdout).toMatch(/dry run/);
    expect(branchesOf(repo)).toContain(branch);
    const bad = run('--yes');
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/go with --branches/);
  });
});
