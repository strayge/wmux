import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasPosixTools } from '../helpers/posix-tools';

const ROOT = path.resolve(__dirname, '../..');
const PLUGIN = path.join(ROOT, 'resources/wmux-claude-status-wsl');
const HELPER = path.join(ROOT, 'resources/shell-integration/wmux-hook-wsl.sh');
const readHooks = (plugin: string) => JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8')).hooks;
const hooks = readHooks(PLUGIN);
const SH = process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git/bin/sh.exe') : '/bin/sh';

describe('the static WSL Claude plugin', () => {
  it('uses the existing helper in pane mode with the same events, matchers and timing as Windows', () => {
    const expected = readHooks(path.join(ROOT, 'resources/wmux-claude-status'));
    for (const entries of Object.values(expected) as any[][]) {
      for (const entry of entries) {
        entry.hooks[0].command = 'sh';
        entry.hooks[0].args[0] = '${CLAUDE_PLUGIN_ROOT}/../shell-integration/wmux-hook-wsl.sh';
        entry.hooks[0].args.unshift('-c', '[ ! -f "$1" ] || sh "$@"; exit 0', 'wmux');
      }
    }
    expect(hooks).toEqual(expected);
    expect(fs.existsSync(HELPER)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin/plugin.json'), 'utf8')).name).toBe('wmux-claude-status-wsl');
  });

  it.skipIf(!fs.existsSync(SH)).each(['missing', 'exit 2'])('keeps the actual Stop hook inert when its helper is %s', (failure) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux Stop $(false) '));
    try {
      const plugin = path.join(home, 'plugin');
      fs.mkdirSync(plugin);
      if (failure === 'exit 2') {
        fs.mkdirSync(path.join(home, 'shell-integration'));
        fs.writeFileSync(path.join(home, 'shell-integration/wmux-hook-wsl.sh'), '#!/bin/sh\nexit 2\n');
      }
      const hook = hooks.Stop[0].hooks[0];
      expect(hook.command).toBe('sh');
      const args = hook.args.map((arg: string) => arg.replace('${CLAUDE_PLUGIN_ROOT}', plugin.replace(/\\/g, '/')));
      const result = spawnSync(SH, args, { cwd: home, input: '{"hook_event_name":"Stop"}', encoding: 'utf8', timeout: 5000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe.skipIf(!hasPosixTools())('Linux guard before WSL interop', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let file: string;
  let trace: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux Claude WSL '));
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    const config = path.join(home, 'custom config');
    fs.mkdirSync(config);
    file = path.join(config, 'settings.json');
    trace = path.join(home, 'interop');
    fs.writeFileSync(path.join(bin, 'wslpath'), '#!/bin/sh\nprintf "translate\\n" >> "$WMUX_TEST_TRACE"\nprintf "%s\\n" "$2"\n', { mode: 0o700 });
    fs.writeFileSync(path.join(bin, 'runtime'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$WMUX_TEST_TRACE"\ncat >> "$WMUX_TEST_TRACE"\nexit "${WMUX_TEST_EXIT:-0}"\n', { mode: 0o700 });
    env = {
      PATH: `${bin}:/usr/bin:/bin`, HOME: home, CLAUDE_CONFIG_DIR: config,
      CLAUDE_PLUGIN_ROOT: PLUGIN, CLAUDE_CODE_PLUGIN_DIRS: PLUGIN,
      WMUX: '1', WMUX_SURFACE_ID: 'synthetic-pane', WMUX_PIPE: 'unused-synthetic-pipe', WMUX_PIPE_TOKEN: 'synthetic-token',
      WMUX_WSL_NODE: path.join(bin, 'runtime'), WMUX_CLI: path.join(home, 'cli with spaces', 'wmux.js'), WMUX_TEST_TRACE: trace,
    };
  });

  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  function run(scoped = true): string {
    const args = scoped
      ? hooks.SessionStart[0].hooks[0].args.map((arg: string) => arg.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN))
      : [HELPER, '--event', 'SessionStart'];
    const result = spawnSync('/bin/sh', args, {
      env, cwd: home, input: '{"session_id":"synthetic-only"}', encoding: 'utf8', timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    return fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '';
  }

  it('passes arguments and stdin once, preserving spaces and the WSL host tag', () => {
    fs.writeFileSync(file, '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"audit.sh"}]}]}}');
    expect(run()).toBe(`translate\n${path.join(home, 'cli with spaces', 'wmux-hook.js')}\n--event\nSessionStart\n--wmux-pane\n--host\nwsl\n{"session_id":"synthetic-only"}`);
  });

  it.each([
    '{', '{"disableAllHooks":true}', '{"hooks":[]}',
    '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"sh wmux-hook-wsl.sh --event Stop"}]}]}}',
    '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node","args":["wmux-hook.js"]}]}]}}',
    '{"enabledPlugins":{"wmux-claude-status@local":true}}',
  ])('skips interop for conflicting settings: %s', (raw) => {
    fs.writeFileSync(file, raw);
    expect(run()).toBe('');
  });

  it('reads a symlink target, rejecting conflicts and broken links without editing either', () => {
    const target = path.join(home, 'symlink target');
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, file);
    expect(run()).toContain('synthetic-only');
    fs.unlinkSync(trace);
    fs.writeFileSync(target, '{"disableAllHooks":true}');
    expect(run()).toBe('');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"disableAllHooks":true}');
    fs.unlinkSync(target);
    expect(run()).toBe('');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it('skips unreadable, oversized and non-regular files', () => {
    fs.writeFileSync(file, '{}', { mode: 0o000 });
    expect(run()).toBe('');
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, ' '.repeat(2 * 1024 * 1024) + '{}');
    expect(run()).toBe('');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    expect(run()).toBe('');
  });

  it.each(['other-plugin', `${PLUGIN}:/tmp/another-plugin`, `${PLUGIN}:${PLUGIN}`, `${PLUGIN}:`])('skips inherited or duplicate plugin directories: %s', (dirs) => {
    env.CLAUDE_CODE_PLUGIN_DIRS = dirs;
    expect(run()).toBe('');
  });

  it('checks the pinned project settings and effective config override, not Windows home', () => {
    env.CLAUDE_PROJECT_DIR = home;
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude/settings.local.json'), '{"disableAllHooks":true}');
    expect(run()).toBe('');
    fs.unlinkSync(path.join(home, '.claude/settings.local.json'));
    env.CLAUDE_CONFIG_DIR = 'relative-config';
    expect(run()).toBe('');
  });

  it('isolates the config parser from user Python startup code', () => {
    fs.writeFileSync(path.join(home, 'sitecustomize.py'), 'raise RuntimeError("must not load user Python code")');
    env.PYTHONPATH = home;
    expect(run()).toContain('synthetic-only');
  });

  it('skips before interop without a parser or complete pane identity', () => {
    const realPath = env.PATH;
    env.PATH = path.join(home, 'bin');
    expect(run()).toBe('');
    env.PATH = realPath;
    delete env.WMUX_PIPE_TOKEN;
    expect(run()).toBe('');
  });

  it('always returns zero after a runtime failure, and leaves persistent hooks unchanged', () => {
    env.WMUX_TEST_EXIT = '2';
    expect(run()).toContain('--wmux-pane');
    fs.unlinkSync(trace);
    fs.writeFileSync(file, '{"disableAllHooks":true}');
    env.CLAUDE_CODE_PLUGIN_DIRS = 'inherited-plugin';
    expect(run(false)).toContain('--host\nwsl');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"disableAllHooks":true}');
  });
});
