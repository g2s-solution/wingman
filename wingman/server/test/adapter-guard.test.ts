import { describe, expect, it } from 'vitest';
import { claudeAdapter, isRateLimitRejected } from '../src/adapters/claude.js';
import {
  PRESETS,
  baseDisallowed,
  guardPrompt,
  parseStatusLine,
  resolveTools,
} from '../src/guard.js';
import type { Account, StartSpec } from '../src/types.js';

const account: Account = {
  id: 'b',
  label: 'B',
  config_dir: '/cfg/b',
  provider: 'claude',
  command: '/bin/launcher',
};
const NOT_IN_EDIT_FILES = ['Agent', 'Skill', 'Bash(node:*)', 'Bash(npm:*)'];
const BASICS = [
  'cat',
  'grep',
  'ls',
  'find',
  'head',
  'tail',
  'wc',
  'sort',
  'diff',
  'mkdir',
].map((c) => `Bash(${c}:*)`);
const spec: StartSpec = {
  prompt: 'do it',
  cwd: '/x',
  allowed_tools: ['Read', 'Bash(git:*)'],
  disallowed_tools: ['AskUserQuestion'],
  session_id: 'sid-1',
  append_system_prompt: 'guard',
  preset: 'readonly',
  max_turns: 7,
  model: 'opus',
};

describe('claude adapter command', () => {
  it('builds the verified command line', () => {
    const { command, args } = claudeAdapter.buildCommand(account, spec);
    expect(command).toBe('/bin/launcher');
    expect(args).toEqual([
      '-p',
      '--session-id',
      'sid-1',
      '--append-system-prompt',
      'guard',
      '--disallowedTools',
      'AskUserQuestion',
      '--permission-mode',
      'acceptEdits',
      '--permission-prompts',
      'none',
      '--max-turns',
      '7',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--allowedTools',
      'Read',
      'Bash(git:*)',
      '--model',
      'opus',
    ]);
  });

  it('keeps the prompt out of the command line', () => {
    const prompt = '--dangerously-skip-permissions MARKER-7f3a';
    const { args } = claudeAdapter.buildCommand(account, { ...spec, prompt });
    expect(args.join('\n')).not.toContain('MARKER-7f3a');
    expect(args).not.toContain('--');
    expect(args).not.toContain('--dangerously-skip-permissions');
  });

  it('omits optional flags', () => {
    const { args } = claudeAdapter.buildCommand(account, {
      ...spec,
      allowed_tools: [],
      max_turns: undefined,
      model: undefined,
    });
    expect(args).toContain('--session-id');
    expect(args).not.toContain('--allowedTools');
    expect(args).not.toContain('--max-turns');
    expect(args).not.toContain('--model');
    expect(args).not.toContain('bypassPermissions');
  });
});

describe('claude adapter env', () => {
  it('keeps only allowlisted variables and sets profile and depth', () => {
    const parent: NodeJS.ProcessEnv = {
      PATH: '/bin',
      HOME: '/h',
      LC_ALL: 'C',
      https_proxy: 'http://proxy',
      NO_PROXY: 'x',
      CLAUDE_CODE_OAUTH_TOKEN: 'a',
      CLAUDECODE: '1',
      CLAUDE_CONFIG_DIR: '/caller',
      ANTHROPIC_API_KEY: 'b',
      GITHUB_TOKEN: 'c',
      WINGMAN_DEPTH: '0',
      WINGMAN_HOME: '/w',
    };
    const env = claudeAdapter.buildEnv(parent, account, 1);
    expect(Object.keys(env).sort()).toEqual(
      [
        'CLAUDE_CONFIG_DIR',
        'HOME',
        'LC_ALL',
        'NO_PROXY',
        'PATH',
        'WINGMAN_DEPTH',
        'https_proxy',
      ].sort(),
    );
    expect(env.CLAUDE_CONFIG_DIR).toBe('/cfg/b');
    expect(env.WINGMAN_DEPTH).toBe('1');
  });
});

describe('claude adapter parseLine', () => {
  const p = (o: unknown): ReturnType<typeof claudeAdapter.parseLine> =>
    claudeAdapter.parseLine(typeof o === 'string' ? o : JSON.stringify(o));

  it('maps init, assistant, rate limit and result', () => {
    expect(p({ type: 'system', subtype: 'init', session_id: 's' })).toEqual([
      { kind: 'started', session_id: 's' },
    ]);
    expect(
      p({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'hi' },
            { type: 'tool_use', name: 'Edit' },
          ],
        },
      }),
    ).toEqual([
      { kind: 'message', text: 'hi' },
      { kind: 'tool', name: 'Edit' },
    ]);
    expect(
      p({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 5, utilization: 0.9 },
      }),
    ).toEqual([
      { kind: 'rate_limited', info: { status: 'rejected', resetsAt: 5, utilization: 0.9 } },
    ]);
    expect(
      p({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        permission_denials: [{ tool_name: 'Bash' }, { x: 1 }],
      }),
    ).toEqual([{ kind: 'finished', result: 'ok', is_error: false, permission_denials: ['Bash'] }]);
    expect(p({ type: 'result', subtype: 'error_max_turns' })).toEqual([
      { kind: 'finished', result: null, is_error: true, permission_denials: [], max_turns: true },
    ]);
    expect(p({ type: 'result', subtype: 'error_during_execution' })).toEqual([
      { kind: 'finished', result: null, is_error: true, permission_denials: [] },
    ]);
  });

  it('ignores hooks, unknown and malformed lines without throwing', () => {
    expect(p({ type: 'system', subtype: 'hook_started' })).toEqual([]);
    expect(p({ type: 'weird' })).toEqual([]);
    expect(p('not json')).toEqual([]);
    expect(p('null')).toEqual([]);
    expect(p('[1]')).toEqual([]);
    expect(p({ type: 'assistant', message: 5 })).toEqual([]);
    expect(p({ type: 'rate_limit_event' })).toEqual([]);
  });

  it('treats only non-allowed statuses as rejections', () => {
    expect(isRateLimitRejected({ status: 'allowed' })).toBe(false);
    expect(isRateLimitRejected({ status: 'allowed_warning' })).toBe(false);
    expect(isRateLimitRejected({})).toBe(false);
    expect(isRateLimitRejected({ status: 'rejected' })).toBe(true);
  });
});

describe('guard', () => {
  it('prompt carries the mandatory rules', () => {
    const text = guardPrompt();
    expect(text).toMatch(/sensitive/i);
    expect(text).toMatch(/base branch/i);
    expect(text).toMatch(/WINGMAN_STATUS: needs_input/);
    expect(text).toMatch(/WINGMAN_STATUS: done/);
  });

  it('prompt rule 4 forbids delegating further and offers the blocked exit', () => {
    const rule = guardPrompt()
      .split('\n')
      .find((l) => l.startsWith('4. '));
    expect(rule).toMatch(/Never delegate further/);
    expect(rule).toMatch(/wingman tools or the new-agent skill/);
    expect(rule).toMatch(/do not manage plugins/);
    expect(rule).toMatch(/WINGMAN_STATUS: blocked/);
  });

  it('a readonly run denies the write tools by name, an edit run does not', () => {
    const ro = resolveTools({ preset: 'readonly' });
    expect(ro.disallowed).toEqual(expect.arrayContaining(['Edit', 'Write', 'NotebookEdit']));
    expect(ro.allowed).not.toContain('Write');
    expect(resolveTools({ preset: 'edit-files' }).disallowed).not.toContain('Write');
  });

  it('presets resolve as specified and the base deny list holds', () => {
    expect(PRESETS.readonly.allowed).toEqual([
      'Read',
      'Glob',
      'Grep',
      'Bash(git log:*)',
      'Bash(git diff:*)',
      'Bash(git status:*)',
      'Bash(git show:*)',
      'Bash(date:*)',
    ]);
    for (const preset of Object.values(PRESETS)) {
      expect(preset.allowed).not.toContain('Bash(git:*)');
    }
    expect(PRESETS.edit.allowed).toEqual([
      'Agent',
      'Skill',
      'Edit',
      'Write',
      'Read',
      'Glob',
      'Grep',
      'Bash(git status:*)',
      'Bash(git add:*)',
      'Bash(git commit:*)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
      'Bash(git show:*)',
      'Bash(git rev-parse:*)',
      'Bash(git branch --show-current)',
      'Bash(git ls-files:*)',
      'Bash(git mv:*)',
      'Bash(git rm:*)',
      'Bash(git restore:*)',
      'Bash(node:*)',
      'Bash(npm:*)',
      'Bash(date:*)',
      ...BASICS,
    ]);
    const files = PRESETS['edit-files'].allowed;
    expect([...files].sort()).toEqual(
      PRESETS.edit.allowed.filter((t) => !NOT_IN_EDIT_FILES.includes(t)).sort(),
    );
    for (const tool of ['Agent', 'Skill', 'Bash(node:*)', 'Bash(npm:*)', 'Bash(git:*)']) {
      expect(files).not.toContain(tool);
    }
    expect(files.some((t) => /^Bash\((node|npm)/.test(t))).toBe(false);
    const filesResolved = resolveTools({ preset: 'edit-files' });
    expect(filesResolved.allowed).toEqual([...files]);
    expect(filesResolved.disallowed).toContain('Bash(git push:*)');
    expect(filesResolved.disallowed).toContain('AskUserQuestion');
    const deny = baseDisallowed();
    for (const name of [
      'AskUserQuestion',
      'Bash(git push:*)',
      'Bash(git -C:*)',
      'Bash(git -c:*)',
      'Bash(git --no-pager:*)',
      'Bash(git update-ref:*)',
      'Bash(git config:*)',
      'Bash(git remote:*)',
      'Bash(claude:*)',
      'Bash(claude plugin:*)',
      'Bash(npm install -g:*)',
      'Bash(npm publish:*)',
      'Bash(git --git-dir:*)',
      'Bash(git --work-tree:*)',
      'Bash(git send-pack:*)',
      'Bash(git diff --output:*)',
      'Bash(git log --output:*)',
      'Bash(git show --output:*)',
      'mcp__plugin_wingman_*',
      'mcp__wingman__*',
    ]) {
      expect(deny).toContain(name);
    }
  });

  it('edit presets allow plain reads and mkdir; readonly gains no Bash rule', () => {
    for (const name of ['edit', 'edit-files'] as const) {
      const { allowed, disallowed } = resolveTools({ preset: name });
      expect(allowed).toEqual(expect.arrayContaining(BASICS));
      expect(disallowed).not.toContain('Bash(cd:*)');
      expect(allowed).not.toContain('Bash(cd:*)');
    }
    const bash = PRESETS.readonly.allowed.filter((t) => t.startsWith('Bash('));
    expect(bash).toEqual([
      'Bash(git log:*)',
      'Bash(git diff:*)',
      'Bash(git status:*)',
      'Bash(git show:*)',
      'Bash(date:*)',
    ]);
    for (const basic of BASICS) expect(PRESETS.readonly.allowed).not.toContain(basic);
  });

  it('denies find options that write, delete or run a program, in every position', () => {
    const deny = baseDisallowed();
    for (const flag of [
      '-exec',
      '-execdir',
      '-ok',
      '-okdir',
      '-delete',
      '-fprint',
      '-fprintf',
      '-fprint0',
      '-fls',
    ]) {
      expect(deny).toEqual(
        expect.arrayContaining([
          `Bash(find * ${flag} *)`,
          `Bash(find * ${flag})`,
          `Bash(find ${flag}:*)`,
        ]),
      );
    }
    for (const preset of ['readonly', 'edit-files', 'edit']) {
      const { allowed, disallowed } = resolveTools({ preset });
      expect(disallowed).toContain('Bash(find * -exec *)');
      expect(allowed.filter((a) => disallowed.includes(a))).toEqual([]);
    }
  });

  it('explicit allowed_tools replaces the preset but never the deny list', () => {
    const r = resolveTools({ preset: 'edit', allowed_tools: ['Read', 'Bash(git push:*)'] });
    expect(r.allowed).toEqual(['Read']);
    expect(r.disallowed).toEqual(baseDisallowed());
    expect(resolveTools({ preset: 'edit' }).allowed).toContain('Skill');
    expect(resolveTools({ preset: 'readonly' }).allowed).toEqual([...PRESETS.readonly.allowed]);
    expect(resolveTools({}).allowed).toEqual([...PRESETS.readonly.allowed]);
    expect(resolveTools({ allowed_tools: [] }).allowed).toEqual([]);
    expect(() => resolveTools({ preset: 'constructor' })).toThrow(/Unknown preset/);
    expect(() => resolveTools({ preset: 'nope' })).toThrow(/Unknown preset/);
  });

  it('rejects tool items that start with a dash or carry odd characters', () => {
    for (const bad of ['--dangerously-skip-permissions', '-p', 'Read;rm', 'a\nb', '']) {
      expect(() => resolveTools({ allowed_tools: [bad] })).toThrow(/Invalid allowed_tools/);
      expect(() => claudeAdapter.buildCommand(account, { ...spec, allowed_tools: [bad] })).toThrow(
        /Invalid allowed_tools/,
      );
    }
    expect(() =>
      claudeAdapter.buildCommand(account, { ...spec, disallowed_tools: ['--model'] }),
    ).toThrow(/Invalid disallowed_tools/);
    for (const good of ['Read', 'Bash(git status:*)', 'mcp__srv__tool', 'Edit(src/**)']) {
      expect(resolveTools({ allowed_tools: [good] }).allowed).toEqual([good]);
    }
  });

  it('parses the last valid status line', () => {
    expect(parseStatusLine('x\nWINGMAN_STATUS: partial\nmore\nWINGMAN_STATUS: done\n')).toBe(
      'done',
    );
    expect(parseStatusLine('WINGMAN_STATUS: bogus')).toBeNull();
    expect(parseStatusLine('no status here')).toBeNull();
    expect(parseStatusLine('a WINGMAN_STATUS: done inline')).toBeNull();
  });
});
