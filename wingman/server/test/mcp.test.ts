import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeAdapter } from '../src/adapters/claude.js';
import { codexAdapter } from '../src/adapters/codex.js';
import { assertMcpRequest, isWingmanServer, mcpConfigFile } from '../src/mcp.js';
import { publicAccounts } from '../src/accounts.js';
import { readMeta } from '../src/runs.js';
import { cancelRun, startRun, type StartRunOptions } from '../src/runner.js';
import type { Account, StartSpec } from '../src/types.js';
import { bundleSupervisor, makeAccount, makeLauncher, readLog, tmp, waitUntil } from './helpers.js';

const FAKE_VALUE = '<FAKE_TOKEN>';
const FIXTURE_SERVERS = {
  alpha: { command: 'alpha-bin', args: ['--serve'], env: { ALPHA_KEY: FAKE_VALUE } },
  beta: { type: 'http', url: 'https://beta.example.test/mcp', headers: { A: FAKE_VALUE } },
  gamma: { command: 'gamma-bin' },
};

let work: string;
let entry: string;
let home: string;
let cfg: string;
let saved: string | undefined;

beforeAll(async () => {
  work = tmp('mcp-bundle');
  entry = await bundleSupervisor(work);
});
afterAll(() => rmSync(work, { recursive: true, force: true }));
beforeEach(() => {
  saved = process.env.WINGMAN_HOME;
  home = tmp('mcp-home');
  process.env.WINGMAN_HOME = home;
  cfg = join(home, 'cfg-target');
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ mcpServers: FIXTURE_SERVERS }));
});
afterEach(() => {
  if (saved === undefined) delete process.env.WINGMAN_HOME;
  else process.env.WINGMAN_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const TOOLS = ['Read', 'Grep', 'Glob', 'mcp__alpha__lookup'];

function opts(
  mode: string,
  extra: Partial<StartRunOptions> = {},
): { log: string; o: StartRunOptions } {
  const log = join(work, `log-${Math.random().toString(16).slice(2)}.jsonl`);
  const account: Account = {
    ...makeAccount(makeLauncher(work, mode, log), cfg),
    mcp_allow: ['alpha', 'beta'],
  };
  return {
    log,
    o: {
      account,
      prompt: 'look it up',
      cwd: tmp('mcp-cwd'),
      parentEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
      supervisorEntry: entry,
      allowed_tools: TOOLS,
      mcp_servers: ['alpha'],
      ...extra,
    },
  };
}

describe('claude adapter --mcp-config', () => {
  const account: Account = { ...makeAccount('/bin/launcher', ''), mcp_allow: ['alpha'] };
  const spec = (extra: Partial<StartSpec> = {}): StartSpec => ({
    prompt: 'x',
    cwd: '/x',
    allowed_tools: TOOLS,
    disallowed_tools: ['AskUserQuestion'],
    session_id: 's',
    append_system_prompt: 'guard',
    preset: 'readonly',
    ...extra,
  });

  it('passes no --mcp-config unless servers are requested, and keeps the strict flag', () => {
    const plain = claudeAdapter.buildCommand({ ...account, config_dir: cfg }, spec());
    expect(plain.args).toContain('--strict-mcp-config');
    expect(plain.args).not.toContain('--mcp-config');
    const file = join(home, 'mcp.json');
    const withMcp = claudeAdapter.buildCommand(
      { ...account, config_dir: cfg },
      spec({ mcp_servers: ['alpha'], mcp_config_path: file }),
    );
    expect(withMcp.args).toContain('--strict-mcp-config');
    expect(withMcp.args.slice(withMcp.args.indexOf('--mcp-config'))[1]).toBe(file);
  });

  it('writes only the requested servers, mode 0600', () => {
    const file = join(home, 'mcp.json');
    claudeAdapter.buildCommand(
      { ...account, config_dir: cfg },
      spec({ mcp_servers: ['alpha', 'gamma'], mcp_config_path: file }),
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: object };
    expect(Object.keys(written)).toEqual(['mcpServers']);
    expect(Object.keys(written.mcpServers)).toEqual(['alpha', 'gamma']);
    expect(readFileSync(file, 'utf8')).not.toContain('beta.example.test');
  });

  it('refuses an unknown server naming it, without config values', () => {
    const file = join(home, 'mcp.json');
    const run = (): unknown =>
      claudeAdapter.buildCommand(
        { ...account, config_dir: cfg },
        spec({ mcp_servers: ['alpha', 'nope'], mcp_config_path: file }),
      );
    expect(run).toThrow(/nope/);
    expect(run).not.toThrow(/FAKE_TOKEN|alpha-bin/);
    expect(existsSync(file)).toBe(false);
  });

  it('does not quote the config when it is not valid JSON', () => {
    writeFileSync(join(cfg, '.claude.json'), `{"secret": "${FAKE_VALUE}" oops`);
    let message = '';
    try {
      claudeAdapter.buildCommand(
        { ...account, config_dir: cfg },
        spec({ mcp_servers: ['alpha'], mcp_config_path: join(home, 'mcp.json') }),
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('FAKE_TOKEN');
  });
});

describe('assertMcpRequest', () => {
  const ok: Pick<Account, 'id' | 'mcp_allow'> = { id: 't', mcp_allow: ['alpha', 'beta'] };

  it('accepts a listed server with a tool rule', () => {
    expect(() => assertMcpRequest(ok, ['alpha'], TOOLS)).not.toThrow();
    expect(() => assertMcpRequest(ok, ['alpha'], ['mcp__alpha'])).not.toThrow();
  });

  it('refuses wingman servers whatever the account allows', () => {
    const wide = { id: 't', mcp_allow: ['wingman', 'plugin_wingman_wingman', 'Wingman'] };
    for (const name of ['wingman', 'Wingman', 'plugin_wingman', 'plugin_wingman_wingman']) {
      expect(isWingmanServer(name)).toBe(true);
      expect(() => assertMcpRequest(wide, [name], [`mcp__${name}__x`])).toThrow(/wingman/i);
    }
  });

  it('refuses wingman entries in allowed_tools', () => {
    for (const item of [
      'mcp__wingman__wingman_start',
      'mcp__wingman*',
      'mcp__plugin_wingman_x__y',
    ]) {
      expect(() => assertMcpRequest(ok, ['alpha'], [...TOOLS, item])).toThrow(/wingman tools/);
    }
  });

  it('refuses a server with no mcp__<server>__ entry', () => {
    expect(() => assertMcpRequest(ok, ['alpha'], ['Read', 'mcp__beta__x'])).toThrow(/alpha/);
    expect(() => assertMcpRequest(ok, ['alpha'], undefined)).toThrow(/allowed_tools/);
  });

  it('refuses without mcp_allow and for a server outside it', () => {
    expect(() => assertMcpRequest({ id: 't' }, ['alpha'], TOOLS)).toThrow(/no mcp_allow/);
    expect(() => assertMcpRequest(ok, ['gamma'], ['mcp__gamma__x'])).toThrow(/gamma/);
  });

  it('refuses bad and duplicate names', () => {
    expect(() => assertMcpRequest(ok, ['--x'], TOOLS)).toThrow(/Invalid/);
    expect(() => assertMcpRequest(ok, ['alpha', 'alpha'], TOOLS)).toThrow(/duplicate/);
  });
});

describe('startRun with mcp_servers', () => {
  it('loads only the requested servers, keeps strict mode, removes the file afterwards', async () => {
    const { log, o } = opts('hang');
    const meta = await startRun(o);
    const file = mcpConfigFile(meta.id);
    await waitUntil(() => existsSync(log), { what: 'the fake agent to start' });
    const argv = readLog(log)[0]!.argv;
    expect(argv).toContain('--strict-mcp-config');
    expect(argv[argv.indexOf('--mcp-config') + 1]).toBe(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: object };
    expect(Object.keys(written.mcpServers)).toEqual(['alpha']);
    expect(argv.join(' ')).not.toContain('FAKE_TOKEN');
    await cancelRun(meta.id);
    await waitUntil(() => !existsSync(file), { what: 'the mcp file to be removed' });
    const events = join(home, 'runs', meta.id, 'events.jsonl');
    expect(!existsSync(events) || !readFileSync(events, 'utf8').includes('alpha-bin')).toBe(true);
  });

  it('removes the file when the run finishes', async () => {
    const { o } = opts('ok');
    const meta = await startRun(o);
    await waitUntil(() => readMeta(meta.id).status !== 'running', { what: 'the run to end' });
    expect(existsSync(mcpConfigFile(meta.id))).toBe(false);
  });

  it('adds no --mcp-config when not requested', async () => {
    const { log, o } = opts('ok', { mcp_servers: undefined });
    const meta = await startRun(o);
    await waitUntil(() => existsSync(log), { what: 'the fake agent to start' });
    expect(readLog(log)[0]!.argv).not.toContain('--mcp-config');
    await waitUntil(() => readMeta(meta.id).status !== 'running', { what: 'the run to end' });
  });

  it('refuses an account without mcp_allow and starts nothing', async () => {
    const { log, o } = opts('ok');
    delete o.account.mcp_allow;
    await expect(startRun(o)).rejects.toThrow(/no mcp_allow/);
    expect(existsSync(log)).toBe(false);
  });

  it('refuses an unknown server and leaves no run behind', async () => {
    const { log, o } = opts('ok', {
      mcp_servers: ['alpha', 'missing'],
      allowed_tools: [...TOOLS, 'mcp__missing__x'],
    });
    o.account.mcp_allow = ['alpha', 'missing'];
    await expect(startRun(o)).rejects.toThrow(/missing/);
    expect(existsSync(log)).toBe(false);
  });

  it('refuses a wingman server and a missing tool entry', async () => {
    const wing = opts('ok', {
      mcp_servers: ['wingman'],
      allowed_tools: ['Read', 'mcp__wingman__x'],
    });
    wing.o.account.mcp_allow = ['wingman'];
    await expect(startRun(wing.o)).rejects.toThrow(/wingman/);
    const bare = opts('ok', { allowed_tools: ['Read', 'Grep', 'Glob'] });
    await expect(startRun(bare.o)).rejects.toThrow(/allowed_tools/);
  });

  it('refuses mcp_servers for another provider', async () => {
    const { o } = opts('ok');
    await expect(
      startRun({
        ...o,
        account: { ...o.account, provider: 'codex' },
        adapter: codexAdapter,
        allowed_tools: undefined,
      }),
    ).rejects.toThrow(/not supported for provider "codex"/);
  });
});

describe('wingman_accounts', () => {
  it('shows mcp_allow only when set', () => {
    const a: Account = { ...makeAccount('c', '/cfg/a'), id: 'a', mcp_allow: ['alpha'] };
    const b: Account = { ...makeAccount('c', '/cfg/b'), id: 'b' };
    const [pa, pb] = publicAccounts([a, b], '/cfg/caller');
    expect(pa!.mcp_allow).toEqual(['alpha']);
    expect(pb).not.toHaveProperty('mcp_allow');
  });
});
