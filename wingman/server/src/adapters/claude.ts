import { assertToolItems } from '../guard.js';
import { safeSummary } from '../mask.js';
import { writeMcpConfig } from '../mcp.js';
import { allowlistedEnv } from './env.js';
import type { Account, Adapter, AgentEvent, RateLimitInfo, StartSpec } from '../types.js';

const NON_REJECTIONS = new Set(['allowed', 'allowed_warning']);

export function isRateLimitRejected(info: RateLimitInfo): boolean {
  return info.status !== undefined && !NON_REJECTIONS.has(info.status);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const DENIAL_HEAD_MAX = 40;
const DENIAL_KEYS_MAX = 5;
/** Marks a Bash denial whose input carried no `command` string; the hint in tools.ts reads it. */
export const NO_COMMAND = 'no command;';

/**
 * Tool name, plus for Bash only the first word of the command (and the subcommand of git or npm
 * when it is a plain word): a bare value in a later word would pass the name=value masker.
 */
function denialText(denial: Record<string, unknown>): string {
  const tool = denial.tool_name as string;
  if (tool !== 'Bash' || !isObject(denial.tool_input)) return tool;
  const command = str(denial.tool_input.command);
  if (command === undefined) {
    const keys = Object.keys(denial.tool_input).slice(0, DENIAL_KEYS_MAX).join(',');
    return `Bash(${safeSummary(`${NO_COMMAND} keys: ${keys || 'none'}`, DENIAL_HEAD_MAX * 2)})`;
  }
  const [first = '', second = ''] = command.trim().split(/\s+/);
  const keepSecond = (first === 'git' || first === 'npm') && /^[a-z-]+$/.test(second);
  const head = keepSecond ? `${first} ${second}` : first;
  if (head === '') return tool;
  return `Bash(${safeSummary(head, DENIAL_HEAD_MAX)})`;
}

export const claudeAdapter: Adapter = {
  provider: 'claude',
  capabilities: { allowedTools: true, maxTurns: true, agentCommits: true, mcpServers: true },

  isRateLimitRejected,

  buildCommand(account: Account, spec: StartSpec) {
    assertToolItems(spec.allowed_tools, 'allowed_tools');
    assertToolItems(spec.disallowed_tools, 'disallowed_tools');
    const args = ['-p'];
    args.push('--session-id', spec.session_id);
    args.push('--append-system-prompt', spec.append_system_prompt);
    args.push('--disallowedTools', ...spec.disallowed_tools);
    args.push('--permission-mode', 'acceptEdits', '--permission-prompts', 'none');
    if (spec.max_turns !== undefined) args.push('--max-turns', String(spec.max_turns));
    args.push('--output-format', 'stream-json', '--verbose', '--strict-mcp-config');
    if (spec.mcp_servers !== undefined && spec.mcp_servers.length > 0) {
      if (spec.mcp_config_path === undefined)
        throw new Error('mcp_servers need an mcp_config_path');
      writeMcpConfig(account, spec.mcp_servers, spec.mcp_config_path);
      // --mcp-config takes a list: the next word is a flag, so it ends there
      args.push('--mcp-config', spec.mcp_config_path);
    }
    if (spec.allowed_tools.length > 0) args.push('--allowedTools', ...spec.allowed_tools);
    if (spec.model) args.push('--model', spec.model);
    return { command: account.command, args };
  },

  buildEnv(parent, account, depth) {
    const env = allowlistedEnv(parent);
    env.CLAUDE_CONFIG_DIR = account.config_dir;
    env.WINGMAN_DEPTH = String(depth);
    return env;
  },

  parseLine(line: string): AgentEvent[] {
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isObject(data)) return [];
    const events: AgentEvent[] = [];
    switch (data.type) {
      case 'system': {
        const sessionId = str(data.session_id);
        if (data.subtype === 'init' && sessionId) {
          events.push({ kind: 'started', session_id: sessionId });
        }
        break;
      }
      case 'assistant': {
        const message = data.message;
        const content = isObject(message) ? message.content : undefined;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (!isObject(block)) continue;
          if (block.type === 'text' && typeof block.text === 'string') {
            events.push({ kind: 'message', text: block.text });
          } else if (block.type === 'tool_use' && typeof block.name === 'string') {
            events.push({ kind: 'tool', name: block.name });
          }
        }
        break;
      }
      case 'rate_limit_event': {
        const raw = data.rate_limit_info;
        if (!isObject(raw)) break;
        const info: RateLimitInfo = {};
        const status = str(raw.status);
        const resetsAt = num(raw.resetsAt);
        const rateLimitType = str(raw.rateLimitType);
        const utilization = num(raw.utilization);
        if (status !== undefined) info.status = status;
        if (resetsAt !== undefined) info.resetsAt = resetsAt;
        if (rateLimitType !== undefined) info.rateLimitType = rateLimitType;
        if (utilization !== undefined) info.utilization = utilization;
        events.push({ kind: 'rate_limited', info });
        break;
      }
      case 'result': {
        const denials: string[] = [];
        if (Array.isArray(data.permission_denials)) {
          for (const d of data.permission_denials) {
            if (isObject(d) && typeof d.tool_name === 'string') denials.push(denialText(d));
          }
        }
        const isError =
          data.is_error === true || (data.subtype !== undefined && data.subtype !== 'success');
        const finished: AgentEvent = {
          kind: 'finished',
          result: typeof data.result === 'string' ? data.result : null,
          is_error: isError,
          permission_denials: denials,
        };
        if (data.subtype === 'error_max_turns') finished.max_turns = true;
        events.push(finished);
        break;
      }
      default:
        break;
    }
    return events;
  },
};
