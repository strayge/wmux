import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyWmuxHooks, ensureClaudeHooks, isWmuxHookCommand, removeWmuxHooks, stripWmuxBlock } from '../../src/main/claude-context';
import { injectWmuxBlock, pluginNeedsUpdate } from '../../src/main/opencode-context';
import { isWmuxPluginFile } from '../../src/main/agent-plugin-file';

const owned = { type: 'command', command: 'node "/app/cli/wmux-hook.js" --event Stop' };

afterEach(() => vi.restoreAllMocks());

describe('shared agent files preserve foreign content', () => {
  it('removes only the owned handler in a shared matcher', () => {
    const user = { type: 'command', command: 'echo wmux-hook' };
    const input = { hooks: { Stop: [{ matcher: '*', timeout: 5, hooks: [owned, user, null] }] } };
    expect(removeWmuxHooks(input)).toEqual({ hooks: { Stop: [{ matcher: '*', timeout: 5, hooks: [user, null] }] } });
    expect(input.hooks.Stop[0].hooks).toHaveLength(3);
    expect(applyWmuxHooks(input, '/app/cli/wmux-hook.js').hooks.Stop[0].hooks).toEqual([user, null]);
  });

  it('does not reinterpret malformed settings as empty objects or arrays', () => {
    for (const settings of [null, [], 'text', { hooks: [] }, { hooks: { Stop: { user: true } } }]) {
      expect(removeWmuxHooks(settings)).toEqual(settings);
      expect(applyWmuxHooks(settings, '/app/cli/wmux-hook.js')).toEqual(settings);
    }
  });

  it('recognises exact supported variants but not similar names or shell tails', () => {
    for (const command of [owned.command, `${owned.command} 2>/dev/null || true`,
      'node C:/app/wmux-qwen-hook.cjs Read --provider qwen',
      'node "C:/app/wmux-hook.js" --event StopFailure',
      '[ ! -f "${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh" ] || sh "${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh" --event Stop']) {
      expect(isWmuxHookCommand(command), command).toBe(true);
    }
    for (const command of [null, 4, 'echo wmux-hook', 'node "/app/my-wmux-hook.js" --event Stop',
      `${owned.command} && user-command`, 'node "/app/wmux-hook.js" --event Unknown',
      'node "/app/wmux-hook.js.bak" --event Stop']) {
      expect(isWmuxHookCommand(command), String(command)).toBe(false);
    }
  });

  it('never claims unmarked plugins or marker text embedded in user code', () => {
    const src = '// wmux-plugin-version: 2\nbody';
    for (const target of ['user plugin', 'const note = "wmux-plugin-version: 1";', '// wmux-plugin-version:\nuser code']) {
      expect(isWmuxPluginFile(target)).toBe(false);
      expect(pluginNeedsUpdate(src, target)).toBe(false);
    }
  });

  it('preserves incomplete, reversed and nested marker boundaries', () => {
    const block = '<!-- wmux:start -->\nowned\n<!-- wmux:end -->';
    for (const raw of ['notes\n<!-- wmux:start -->\nuser tail', '<!-- wmux:end -->\nnotes',
      `<!-- wmux:start -->\n${block}\nuser tail`, '<!-- wmux:start broken\nnotes']) {
      expect(stripWmuxBlock(raw)).toBeNull();
      expect(injectWmuxBlock(raw, block)).toBe(raw);
    }
  });

  it('does not rewrite semantically identical Claude settings', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-safe-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    try {
      const dir = path.join(os.homedir(), '.claude');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'settings.json');
      fs.writeFileSync(file, '{}');
      ensureClaudeHooks();
      const current = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const compact = JSON.stringify(current);
      fs.writeFileSync(file, compact);
      ensureClaudeHooks();
      expect(fs.readFileSync(file, 'utf-8')).toBe(compact);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
