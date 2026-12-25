import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyClaudePaneEnv, applyClaudeWslPaneEnv } from '../../src/main/claude-pane-integration';
import { changeIntegration, inspectLocalIntegration } from '../../src/main/agent-integration';
import { listKnownTranscriptIds } from '../../src/main/claude-resume';

const prefs = vi.hoisted(() => ({ claudeStatus: true }));
vi.mock('../../src/main/agent-preferences', () => ({ agentPreferences: () => prefs }));
vi.mock('../../src/main/settings-store', () => {
  const settings: Record<string, unknown> = {};
  return { loadSettings: () => settings, saveSetting: (k: string, v: unknown) => { settings[k] = v; return true; } };
});
let home: string;
let file: string;
let env: Record<string, string>;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-claude-'));
  file = path.join(home, 'custom', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  prefs.claudeStatus = true;
  env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.dirname(file) };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });
const inspect = () => inspectLocalIntegration('claude')!;

describe('Claude WSL launch environment', () => {
  const plugin = path.resolve(__dirname, '../../resources/wmux-claude-status-wsl');

  it('uses the existing preference and leaves Linux settings verification to the hook', () => {
    prefs.claudeStatus = false;
    const before = { ...env };
    applyClaudePaneEnv(env, 'wsl');
    expect(env).toEqual(before);
    prefs.claudeStatus = true;
    fs.writeFileSync(file, '{');
    applyClaudePaneEnv(env, 'wsl');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBe(plugin);
    expect(env.WSLENV).toBe('CLAUDE_CODE_PLUGIN_DIRS/up');
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });

  it('prepares one /up path without replacing unrelated WSLENV entries', () => {
    env.WSLENV = 'WMUX_PIPE/u:OTHER/l';
    applyClaudeWslPaneEnv(env, plugin);
    applyClaudeWslPaneEnv(env, plugin);
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBe(plugin);
    expect(env.WSLENV).toBe('WMUX_PIPE/u:OTHER/l:CLAUDE_CODE_PLUGIN_DIRS/up');
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each(['user-plugin', '/home/user/plugin with spaces', 'C:\\user-plugin;C:\\other'])('preserves inherited plugin directories: %s', (dirs) => {
    env.CLAUDE_CODE_PLUGIN_DIRS = dirs;
    const before = { ...env };
    applyClaudeWslPaneEnv(env, plugin);
    expect(env).toEqual(before);
  });

  it.each(['CLAUDE_CODE_PLUGIN_DIRS', 'CLAUDE_CODE_PLUGIN_DIRS/u', 'CLAUDE_CODE_PLUGIN_DIRS/ulp',
    'CLAUDE_CODE_PLUGIN_DIRS/up:CLAUDE_CODE_PLUGIN_DIRS/up'])('does not reinterpret existing WSLENV flags: %s', (flags) => {
    env.WSLENV = flags;
    const before = { ...env };
    applyClaudeWslPaneEnv(env, plugin);
    expect(env).toEqual(before);
  });

  it('reuses an existing exact /up entry without duplicates', () => {
    env.WSLENV = 'WMUX_PIPE/u:CLAUDE_CODE_PLUGIN_DIRS/up';
    applyClaudeWslPaneEnv(env, plugin);
    expect(env.WSLENV).toBe('WMUX_PIPE/u:CLAUDE_CODE_PLUGIN_DIRS/up');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBe(plugin);
  });
});

describe('Claude configuration and pane plugin', () => {
  it('only appends the bundled plugin once to new local terminals when enabled', () => {
    prefs.claudeStatus = false;
    env.CLAUDE_CODE_PLUGIN_DIRS = 'my-plugin';
    applyClaudePaneEnv(env, 'zsh');
    prefs.claudeStatus = true;
    applyClaudePaneEnv(env, 'wsl');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBe('my-plugin');
    applyClaudePaneEnv(env, 'zsh');
    applyClaudePaneEnv(env, 'zsh');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS.split(path.delimiter)).toEqual(['my-plugin', path.resolve(__dirname, '../../resources/wmux-claude-status')]);
    expect(fs.existsSync(file)).toBe(false);
  });
  it('preserves unrelated hook names, rejects duplicate reporting, and removes only managed entries', async () => {
    const user = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo my-wmux-hook' }] }] } };
    fs.writeFileSync(file, JSON.stringify(user), { mode: 0o600 });
    expect(inspect().localIssue).toBeUndefined();
    await changeIntegration('claude', 'status', true, inspect().status);
    expect(inspect().status?.state).toBe('installed');
    expect(inspect().localIssue).toContain(file);
    applyClaudePaneEnv(env, 'zsh');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBeUndefined();
    await changeIntegration('claude', 'status', false, inspect().status);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(user);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
  it('creates missing settings only in the confirmed home, and looks for transcripts there', async () => {
    const before = inspect().status!;
    expect(before.paths).toEqual([file]);
    fs.writeFileSync(file, '{"model":"new choice"}');
    await expect(changeIntegration('claude', 'status', true, before)).rejects.toThrow('changed since confirmation');
    fs.unlinkSync(file);
    await changeIntegration('claude', 'status', true, before);
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
    const project = path.join(path.dirname(file), 'projects', 'example');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'my-session.jsonl'), '');
    expect(listKnownTranscriptIds()).toEqual(new Set(['my-session']));
    delete env.CLAUDE_CONFIG_DIR;
    env.HOME = env.USERPROFILE = path.join(home, 'other');
    fs.mkdirSync(path.join(env.HOME, '.claude'), { recursive: true });
    fs.copyFileSync(file, path.join(env.HOME, '.claude', 'settings.json'));
    applyClaudePaneEnv(env, 'fish');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBeUndefined();
  });
  it('permits a read-only symlink but never follows it for edits', async () => {
    const dest = path.join(home, 'dotfile');
    fs.writeFileSync(dest, '{}');
    fs.symlinkSync(dest, file);
    expect(inspect().status?.state).toBe('conflict');
    expect(inspect().localIssue).toBeUndefined();
    applyClaudePaneEnv(env, 'zsh');
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBeTruthy();
    await expect(changeIntegration('claude', 'status', true)).rejects.toThrow('symlink');
    expect(fs.readFileSync(dest, 'utf8')).toBe('{}');
  });
  it('does not inject if hooks are disabled or cannot be verified', () => {
    for (const raw of ['{"disableAllHooks":true}', '{', ' '.repeat(2 * 1024 * 1024) + '{}']) {
      fs.writeFileSync(file, raw);
      expect(inspect().localIssue).toContain(file);
      applyClaudePaneEnv(env, 'fish');
      expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBeUndefined();
    }
  });
});
