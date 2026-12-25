import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  applyWmuxHooks,
  removeWmuxHooks,
  stripWmuxBlock,
} from '../../src/main/claude-context';

const HOOK = '/res/cli/wmux-hook.js';
const require = createRequire(import.meta.url);
const { buildClaudeArgs, permissionNotice, resolveExecutable } =
  require('../../resources/wmux-orchestrator/scripts/launch-agent.js') as {
    buildClaudeArgs: (prompt: string, env?: NodeJS.ProcessEnv) => string[];
    permissionNotice: (env?: NodeJS.ProcessEnv) => string | null;
    resolveExecutable: (name: string, env?: NodeJS.ProcessEnv) => string | null;
  };

describe('removeWmuxHooks (issue #132)', () => {
  it('takes back exactly what applyWmuxHooks installed', () => {
    const restored = removeWmuxHooks(applyWmuxHooks({}, HOOK));
    // Not merely "no wmux entries" — an empty `hooks: {}` left behind is still a
    // footprint in a file wmux was asked to stay out of.
    expect(restored.hooks).toBeUndefined();
  });

  it('leaves the user\'s own hooks in place', () => {
    const userHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-audit.sh' }] };
    const withBoth = applyWmuxHooks({ hooks: { PostToolUse: [userHook] } }, HOOK);
    const restored = removeWmuxHooks(withBoth);
    expect(restored.hooks.PostToolUse).toEqual([userHook]);
  });

  it('keeps every other setting untouched', () => {
    const settings = applyWmuxHooks({ model: 'opus', env: { FOO: '1' } }, HOOK);
    const restored = removeWmuxHooks(settings);
    expect(restored.model).toBe('opus');
    expect(restored.env).toEqual({ FOO: '1' });
  });

  it('is a no-op on settings that never had wmux hooks', () => {
    const settings = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine.sh' }] }] } };
    expect(removeWmuxHooks(settings)).toEqual(settings);
  });

  it('survives settings with no hooks key at all', () => {
    expect(removeWmuxHooks({ model: 'opus' })).toEqual({ model: 'opus' });
    expect(removeWmuxHooks({})).toEqual({});
  });

  it('does not mutate the settings it was given', () => {
    const settings = applyWmuxHooks({}, HOOK);
    const before = JSON.stringify(settings);
    removeWmuxHooks(settings);
    expect(JSON.stringify(settings)).toBe(before);
  });

  it('is idempotent when removing hooks twice', () => {
    const once = removeWmuxHooks(applyWmuxHooks({}, HOOK));
    expect(removeWmuxHooks(once)).toEqual(once);
  });
});

describe('stripWmuxBlock (issue #132)', () => {
  const BLOCK = '<!-- wmux:start -->\ninstructions here\n<!-- wmux:end -->';

  it('reports nothing to do when the document has no wmux block', () => {
    // null, not '' — the caller skips the write entirely rather than rewriting
    // a file it did not change.
    expect(stripWmuxBlock('# My notes\n')).toBeNull();
  });

  it('empties a document that was nothing but the wmux block', () => {
    // '' is the signal to delete the file: wmux created it, so leaving an empty
    // CLAUDE.md behind is still a file the user never asked for.
    expect(stripWmuxBlock(BLOCK)).toBe('');
  });

  it('keeps the user text that surrounded the block', () => {
    const out = stripWmuxBlock(`# Mine\n\n${BLOCK}\n\n## Also mine\n`);
    expect(out).toContain('# Mine');
    expect(out).toContain('## Also mine');
    expect(out).not.toContain('wmux:start');
    expect(out).not.toContain('instructions here');
  });

  it('does not leave a growing gap where the block was', () => {
    const out = stripWmuxBlock(`# Mine\n\n${BLOCK}\n\n## Also mine\n`);
    expect(out).toBe('# Mine\n\n## Also mine\n');
  });

  it('preserves a document whose end marker was lost to a hand-edit', () => {
    expect(stripWmuxBlock('# Mine\n\n<!-- wmux:start -->\ndangling\n')).toBeNull();
  });

  it('is idempotent', () => {
    const once = stripWmuxBlock(`# Mine\n\n${BLOCK}\n`)!;
    expect(stripWmuxBlock(once)).toBeNull();
  });
});

describe('safe agent integration defaults', () => {
  it('keeps Claude permission prompts by default', () => {
    expect(buildClaudeArgs('do the task', {})).toEqual(['--', 'do the task']);
  });

  it('only bypasses permissions after an explicit opt-in', () => {
    expect(buildClaudeArgs('do the task', { WMUX_ORCHESTRATOR_SKIP_PERMISSIONS: 'true' }))
      .toEqual(['--', 'do the task']);
    expect(buildClaudeArgs('do the task', { WMUX_ORCHESTRATOR_SKIP_PERMISSIONS: '1' }))
      .toEqual(['--dangerously-skip-permissions', '--', 'do the task']);
  });

  it('tells the user why the worker is asking, unless they opted out', () => {
    // A silent behaviour change reads as a bug — a wave that used to run
    // unattended now stops on every Bash call with nothing explaining it.
    const notice = permissionNotice({});
    expect(notice).toContain('WMUX_ORCHESTRATOR_SKIP_PERMISSIONS');
    expect(notice).toContain('answer-agent');
    expect(permissionNotice({ WMUX_ORCHESTRATOR_SKIP_PERMISSIONS: '1' })).toBeNull();
  });

  it('resolves the agent to an absolute path instead of trusting PATH at exec time', () => {
    // Bare-name exec lets any writable directory earlier in PATH shadow the
    // real binary — unacceptable for the process that is handed a prompt and
    // told to edit the repo.
    const dir = path.dirname(process.execPath);
    const name = path.basename(process.execPath, path.extname(process.execPath));
    const found = resolveExecutable(name, { PATH: dir, PATHEXT: process.env.PATHEXT });
    expect(found).toBeTruthy();
    expect(path.isAbsolute(found as string)).toBe(true);

    expect(resolveExecutable('definitely-not-a-real-agent-xyz', { PATH: dir })).toBeNull();
    expect(resolveExecutable('anything', { PATH: '' })).toBeNull();
  });
});
