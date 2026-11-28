import { describe, expect, it } from 'vitest';
import { claudeAdapter } from '../src/adapters/claude.js';
import { denialHint, HINT_MAX_CHARS } from '../src/denial.js';

const denialsOf = (permission_denials: unknown[]): string[] => {
  const [event] = claudeAdapter.parseLine(
    JSON.stringify({ type: 'result', subtype: 'success', result: 'x', permission_denials }),
  );
  return event?.kind === 'finished' ? event.permission_denials : [];
};

describe('denialHint', () => {
  it('is absent without denials', () => {
    expect(denialHint([])).toBeUndefined();
  });

  it('says a run already starts in its working directory for cd and git -C', () => {
    expect(denialHint(['Bash(cd /w)'])).toMatch(/already starts in its working directory/);
    expect(denialHint(['Bash(git -C)'])).toMatch(/already starts in its working directory/);
  });

  it('points file changers and heredocs at the Edit and Write tools', () => {
    for (const head of [
      'Bash(sed -i)',
      'Bash(python3 -)',
      'Bash(node -e)',
      'Bash(tee out.txt)',
      "Bash(cat <<'EOF')",
    ]) {
      expect(denialHint([head], 'edit-files'), head).toMatch(/Edit or Write tool/);
    }
  });

  it('points denied readers and mkdir at the file tools when a preset is known', () => {
    for (const cmd of [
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
    ]) {
      for (const preset of ['readonly', 'edit-files', 'edit']) {
        expect(denialHint([`Bash(${cmd})`], preset), cmd).toContain(
          'Use the Read, Grep and Glob tools; create or change files with Edit and Write.',
        );
      }
    }
    expect(denialHint(['Bash(find)'])).not.toMatch(/Read, Grep and Glob/);
  });

  it('says the caller must do what the preset never allows', () => {
    for (const [head, word] of [
      ['Bash(git push)', 'git push'],
      ['Bash(glab mr)', 'glab'],
      ['Bash(curl -s)', 'curl'],
      ['Bash(docker ps)', 'docker'],
      ['Bash(env -u)', 'env'],
    ] as const) {
      expect(denialHint([head]), head).toContain(`does not allow ${word}; the caller must do it`);
    }
  });

  it('says a bare Bash denial was not recorded', () => {
    expect(denialHint(['Bash'])).toMatch(/not recorded/);
    expect(denialHint(['Bash(no command; keys: description)'])).toMatch(/not recorded/);
  });

  it('names a blocked edit tool and adds nothing for an unknown tool', () => {
    expect(denialHint(['Write'], 'readonly')).toMatch(/edit-files preset/);
    expect(denialHint(['WebFetch'])).toBe(
      'The run was denied: WebFetch. Fix the prompt or start a new run with another preset.',
    );
  });

  it('stays under the limit with many different denials', () => {
    const hint = denialHint(
      ['Bash(cd)', 'Bash(sed)', 'Bash(git push)', 'Bash(glab)', 'Bash(grep)'],
      'readonly',
    )!;
    expect(hint.length).toBeLessThanOrEqual(HINT_MAX_CHARS);
    expect(hint).toContain('The run was denied: Bash(cd), Bash(sed)');
  });
});

describe('denial records from the Claude adapter', () => {
  it('keeps only the first word of a command, and a plain subcommand for git and npm', () => {
    expect(
      denialsOf([
        { tool_name: 'Bash', tool_input: { command: 'sed -i s/a/b/ file.txt' } },
        { tool_name: 'Bash', tool_input: { command: 'cat fake-value-1' } },
        { tool_name: 'Bash', tool_input: { command: 'git push origin main' } },
        { tool_name: 'Bash', tool_input: { command: 'git -C /x status' } },
        { tool_name: 'Bash', tool_input: { command: 'npm run build' } },
        { tool_name: 'Bash', tool_input: { command: 'npm fake-value-1' } },
      ]),
    ).toEqual([
      'Bash(sed)',
      'Bash(cat)',
      'Bash(git push)',
      'Bash(git)',
      'Bash(npm run)',
      'Bash(npm)',
    ]);
  });

  it('records the keys, never the values, when a Bash denial has no command', () => {
    const [text] = denialsOf([
      { tool_name: 'Bash', tool_input: { description: 'a secret value', timeout: 5 } },
    ]);
    expect(text).toBe('Bash(no command; keys: description,timeout)');
    expect(text).not.toContain('secret value');
    expect(denialsOf([{ tool_name: 'Bash', tool_input: {} }])).toEqual([
      'Bash(no command; keys: none)',
    ]);
    expect(denialsOf([{ tool_name: 'Bash', tool_input: { command: 5 } }])).toEqual([
      'Bash(no command; keys: command)',
    ]);
  });

  it('keeps a bare name when there is no tool_input object', () => {
    expect(denialsOf([{ tool_name: 'Bash' }])).toEqual(['Bash']);
    expect(denialsOf([{ tool_name: 'Write', tool_input: { file_path: '/x' } }])).toEqual(['Write']);
  });
});
