import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDir } from './paths.js';
import type { Account } from './types.js';

/** One name of an entry in the account's `mcpServers`: a bare word, never a path or a flag. */
export const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MCP_MAX_SERVERS = 20;

const WINGMAN_TOOL = /^mcp__(?:plugin_)?wingman/i;

/** Wingman's own server, however the plugin names it: a run that loaded it could delegate again. */
export function isWingmanServer(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'wingman' || lower.startsWith('plugin_wingman');
}

/** Claude Code builds the tool prefix from the server name with every other character as `_`. */
function toolPrefix(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function mcpConfigFile(runId: string): string {
  return join(runDir(runId), 'mcp.json');
}

/**
 * Checks that need no file access: the names, the recursion guard, the account's ceiling and that
 * the caller listed tools of every server. Messages name servers and tools, never config values.
 */
export function assertMcpRequest(
  account: Pick<Account, 'id' | 'mcp_allow'>,
  servers: readonly string[],
  allowedTools: readonly string[] | undefined,
): void {
  for (const name of servers) {
    if (!MCP_NAME.test(name)) {
      throw new Error(
        `Invalid mcp_servers name "${name.slice(0, 40)}": use letters, digits, _ . - (up to 64 characters)`,
      );
    }
    if (isWingmanServer(name)) {
      throw new Error(
        `mcp_servers may not include "${name}": a run must not load wingman's own server`,
      );
    }
  }
  for (const item of allowedTools ?? []) {
    if (WINGMAN_TOOL.test(item)) {
      throw new Error(
        `allowed_tools may not include "${item.slice(0, 60)}": wingman tools are never available in a run`,
      );
    }
  }
  if (new Set(servers).size !== servers.length) throw new Error('mcp_servers has duplicate names');
  if (account.mcp_allow === undefined) {
    throw new Error(
      `Account "${account.id}" has no mcp_allow, so no MCP server may be requested; add "mcp_allow": [<server names>] to that account in the registry to opt in`,
    );
  }
  const denied = servers.filter((s) => !account.mcp_allow?.includes(s));
  if (denied.length > 0) {
    throw new Error(
      `mcp_servers not allowed on account "${account.id}" (its mcp_allow does not list them): ${denied.join(', ')}`,
    );
  }
  const unlisted = servers.filter((s) => {
    const prefix = toolPrefix(s);
    return !(allowedTools ?? []).some((t) => t === prefix || t.startsWith(`${prefix}__`));
  });
  if (unlisted.length > 0) {
    throw new Error(
      `mcp_servers without tools in allowed_tools: ${unlisted.join(', ')}; the presets allow no MCP tool, so name them as mcp__<server>__<tool> (and also list Read, Grep, Glob)`,
    );
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Copies only the requested servers from the account's `<config_dir>/.claude.json` into `file`
 * (mode 0600). Errors never include file content (a JSON parse error can quote it).
 */
export function writeMcpConfig(account: Account, names: readonly string[], file: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(account.config_dir, '.claude.json'), 'utf8'));
  } catch {
    throw new Error(
      `Cannot read the MCP servers of account "${account.id}": its .claude.json is missing or not valid JSON`,
    );
  }
  const all = isObject(parsed) && isObject(parsed.mcpServers) ? parsed.mcpServers : {};
  const missing = names.filter((n) => !Object.hasOwn(all, n) || !isObject(all[n]));
  if (missing.length > 0) {
    throw new Error(`MCP server not configured on account "${account.id}": ${missing.join(', ')}`);
  }
  const picked: Record<string, unknown> = {};
  for (const n of names) picked[n] = all[n];
  writeFileSync(file, JSON.stringify({ mcpServers: picked }), { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
}

export function removeMcpConfig(runId: string): void {
  try {
    rmSync(mcpConfigFile(runId), { force: true });
  } catch {
    // the run directory is already gone
  }
}
