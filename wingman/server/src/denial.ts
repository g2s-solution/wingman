import { NO_COMMAND } from './adapters/claude.js';

const DENIED_HEADS_MAX = 5;
export const HINT_MAX_CHARS = 400;

const FILE_CHANGERS = new Set(['sed', 'cat', 'python', 'python3', 'node', 'tee', 'perl', 'awk']);
const READERS = new Set([
  'grep',
  'find',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'sort',
  'mkdir',
  'diff',
]);
const CALLER_ONLY = new Set([
  'glab',
  'curl',
  'wget',
  'docker',
  'env',
  'ssh',
  'gh',
  'kubectl',
  'sudo',
]);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);

/** The command words inside `Bash(...)`; undefined for another tool, '' for a Bash denial with no command recorded. */
function bashWords(head: string): string[] | undefined {
  if (head === 'Bash') return [];
  const inner = /^Bash\((.*)\)$/s.exec(head)?.[1];
  if (inner === undefined) return undefined;
  return inner.startsWith(NO_COMMAND) ? [] : inner.split(/\s+/).filter((w) => w !== '');
}

function tipFor(head: string, preset: string | undefined): string | undefined {
  const words = bashWords(head);
  if (words === undefined) {
    return EDIT_TOOLS.has(head)
      ? 'This preset cannot edit files; start a run with the edit-files preset.'
      : undefined;
  }
  const [cmd = '', arg = ''] = words;
  if (cmd === '') return 'A Bash command was denied but its text was not recorded.';
  if (cmd === 'cd' || (cmd === 'git' && arg === '-C')) {
    return 'The run already starts in its working directory: no cd, no git -C.';
  }
  if (cmd === 'npx') return 'Use npm run <script>, not npx.';
  if (cmd === 'git' && arg === 'push') {
    return 'The preset does not allow git push; the caller must do it.';
  }
  if (CALLER_ONLY.has(cmd)) {
    return `The preset does not allow ${cmd}; the caller must do it.`;
  }
  const changeFiles = 'Use the Edit or Write tool to change files.';
  if (words.some((w) => w.startsWith('<<'))) return changeFiles;
  if (READERS.has(cmd) && preset !== undefined) {
    return 'Use the Read, Grep and Glob tools; create or change files with Edit and Write.';
  }
  return FILE_CHANGERS.has(cmd) ? changeFiles : undefined;
}

/**
 * Names the denied commands and says what to do instead, in under 400 characters. Tips come in the
 * order the denials were recorded, one per kind, and stop when the budget is used up.
 */
export function denialHint(denials: string[], preset?: string): string | undefined {
  const heads = [...new Set(denials)].slice(0, DENIED_HEADS_MAX);
  if (heads.length === 0) return undefined;
  let text = `The run was denied: ${heads.join(', ')}.`;
  const seen = new Set<string>();
  for (const head of heads) {
    const tip = tipFor(head, preset);
    if (tip === undefined || seen.has(tip)) continue;
    seen.add(tip);
    if (text.length + 1 + tip.length > HINT_MAX_CHARS) break;
    text += ` ${tip}`;
  }
  const tail = ' Fix the prompt or start a new run with another preset.';
  if (text.length + tail.length <= HINT_MAX_CHARS) text += tail;
  return text.slice(0, HINT_MAX_CHARS);
}
