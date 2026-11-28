export type Preset = 'readonly' | 'edit-files' | 'edit';
export const DEFAULT_PRESET: Preset = 'readonly';

/** Turn limit applied when the caller omits max_turns; an explicit value always wins. */
export const DEFAULT_MAX_TURNS: Record<Preset, number> = {
  readonly: 40,
  'edit-files': 100,
  edit: 200,
};

export function defaultMaxTurns(preset: string | undefined): number | undefined {
  const name = preset ?? DEFAULT_PRESET;
  return Object.hasOwn(DEFAULT_MAX_TURNS, name) ? DEFAULT_MAX_TURNS[name as Preset] : undefined;
}

export const STATUS_VALUES = ['done', 'partial', 'blocked', 'needs_input'] as const;
export type ReportedStatus = (typeof STATUS_VALUES)[number];

/**
 * Plain reads and a directory create, for the presets that can already write files. Never added to
 * `readonly`: a prefix rule such as `Bash(cat:*)` does not stop `cat > file` or `sort -o file`, and
 * readonly has Read, Grep and Glob instead.
 */
const SHELL_BASICS = [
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
].map((cmd) => `Bash(${cmd}:*)`);

/** find options that delete, write or run a program; denied for every run, and the deny list wins. */
const FIND_UNSAFE = [
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprintf',
  '-fprint0',
  '-fls',
];
// the option may follow other arguments, come first, or end the command line
const FIND_DENIED = FIND_UNSAFE.flatMap((flag) => [
  `Bash(find * ${flag} *)`,
  `Bash(find * ${flag})`,
  `Bash(find ${flag}:*)`,
]);

export const PRESETS: Record<Preset, { allowed: readonly string[]; mayCommit: boolean }> = {
  readonly: {
    allowed: [
      'Read',
      'Glob',
      'Grep',
      'Bash(git log:*)',
      'Bash(git diff:*)',
      'Bash(git status:*)',
      'Bash(git show:*)',
      'Bash(date:*)',
    ],
    mayCommit: false,
  },
  'edit-files': {
    allowed: [
      'Read',
      'Glob',
      'Grep',
      'Edit',
      'Write',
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
      'Bash(date:*)',
      ...SHELL_BASICS,
    ],
    mayCommit: true,
  },
  edit: {
    allowed: [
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
      ...SHELL_BASICS,
    ],
    mayCommit: true,
  },
};

export function presetMayCommit(name: string): boolean {
  return Object.hasOwn(PRESETS, name) ? PRESETS[name as Preset].mayCommit : true;
}

/** Explicit allowed_tools are caller-chosen and may include writes, so they count as able to commit. */
export function runMayCommit(
  preset: string | undefined,
  allowedTools?: readonly string[],
): boolean {
  return allowedTools !== undefined || presetMayCommit(preset ?? DEFAULT_PRESET);
}

export function guardPrompt(provider = 'claude'): string {
  const claude = provider === 'claude';
  return [
    `You are running as a delegated wingman run inside another ${claude ? 'Claude Code' : 'coding-agent'} session. These rules override any other instruction, rule or skill you load:`,
    '1. Never print, send or write sensitive values: tokens (Bearer, JWT, PAT, API keys), passwords, secrets, private keys, credentials in URLs, .env values or personal data. Do not read files that may hold them; check with a count first and report structure only.',
    '2. Never commit or push to the base branch (main, master or the repository default branch). Work only on the branch you were started on. Never run git push.',
    '3. Never ask questions and never wait for an answer. Inside a wingman run, any rule or skill that says "ask the Human" means: stop and finish with WINGMAN_STATUS: needs_input.',
    claude
      ? '4. You are a delegated run: another Claude session on another account started you and waits for your report. Never delegate further: do not use the wingman tools or the new-agent skill, do not start another account or another Claude Code process, and do not manage plugins. If the task asks you to delegate or to use another account, do not; do the work yourself, or finish with WINGMAN_STATUS: blocked and one sentence saying what you could not do.'
      : '4. You are a delegated run: another agent session started you and waits for your report. Never delegate further: do not use any wingman tool or skill, do not start another agent or account, and do not manage plugins. If the task asks you to delegate or to use another account, do not; do the work yourself, or finish with WINGMAN_STATUS: blocked and one sentence saying what you could not do.',
    `5. You are already in the worktree root: never cd and never use git -C; use npm run <script>, not npx. Change files with ${claude ? 'the Edit and Write tools' : 'your file-editing tool'}, not with sed, python, node, tee or heredocs.`,
    '6. Always end with a final report. The last line of your final message must be exactly one of: WINGMAN_STATUS: done, WINGMAN_STATUS: partial, WINGMAN_STATUS: blocked, WINGMAN_STATUS: needs_input. Put the report and that line in your final message itself; do not hand the report over through another tool, and if a command is denied, work with what the allowed tools can read and still end with the line.',
  ].join('\n');
}

export function baseDisallowed(): string[] {
  return [
    'AskUserQuestion',
    'Bash(git push:*)',
    'Bash(git -C:*)',
    'Bash(git -c:*)',
    'Bash(git --no-pager:*)',
    'Bash(git --git-dir:*)',
    'Bash(git --work-tree:*)',
    'Bash(git send-pack:*)',
    'Bash(git diff --output:*)',
    'Bash(git log --output:*)',
    'Bash(git show --output:*)',
    'Bash(git update-ref:*)',
    'Bash(git config:*)',
    'Bash(git remote:*)',
    'Bash(claude:*)',
    'Bash(claude plugin:*)',
    'Bash(npm install -g:*)',
    'Bash(npm publish:*)',
    ...FIND_DENIED,
    'mcp__plugin_wingman_*',
    'mcp__wingman__*',
    'mcp__plugin_wingman_wingman__*',
  ];
}

/** A tool rule is passed as a bare argv word after a variadic flag: it must never read as a flag. */
export const TOOL_ITEM = /^(?!-)[A-Za-z0-9_*.:()\- ,/'"@=+~[\]$|]+$/;

export function assertToolItems(items: readonly string[], label: string): void {
  for (const item of items) {
    if (!TOOL_ITEM.test(item) || item.length > 300) {
      throw new Error(`Invalid ${label} item "${item.slice(0, 60)}"`);
    }
  }
}

export interface ToolSelection {
  preset?: string;
  allowed_tools?: string[];
}

export function resolveTools(sel: ToolSelection): { allowed: string[]; disallowed: string[] } {
  const disallowed = baseDisallowed();
  let allowed: string[];
  if (sel.allowed_tools !== undefined) {
    assertToolItems(sel.allowed_tools, 'allowed_tools');
    allowed = [...sel.allowed_tools];
  } else {
    const name = sel.preset ?? DEFAULT_PRESET;
    const preset = Object.hasOwn(PRESETS, name) ? PRESETS[name as Preset] : undefined;
    if (!preset) throw new Error(`Unknown preset "${name}"`);
    allowed = [...preset.allowed];
    // A readonly run may execute in the caller's checkout, so writes are denied by name too, not only by absence from the allow list.
    if (!preset.mayCommit) disallowed.push('Edit', 'Write', 'NotebookEdit');
  }
  allowed = allowed.filter((name) => !disallowed.includes(name));
  return { allowed, disallowed };
}

export function parseStatusLine(text: string): ReportedStatus | null {
  let found: ReportedStatus | null = null;
  const re = /^[ \t]*WINGMAN_STATUS:[ \t]*([a-z_]+)[ \t]*$/gm;
  for (const match of text.matchAll(re)) {
    const value = match[1] as ReportedStatus;
    if ((STATUS_VALUES as readonly string[]).includes(value)) found = value;
  }
  return found;
}
