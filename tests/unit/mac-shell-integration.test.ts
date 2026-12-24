import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import * as nodePty from 'node-pty';
import { buildShellArgs, PtyManager, resetShellPathCache, resolveExistingShellPath, resolveShell } from '../../src/main/pty-manager';
import { detectShells } from '../../src/main/shell-detector';

const integrationDir = path.resolve('src/shell-integration');
const fish = '/opt/homebrew/bin/fish';
let testHome: string;
let cliBin: string;

function fakePty(): nodePty.IPty {
  return Object.assign(new EventEmitter(), {
    pid: 0, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(),
  }) as unknown as nodePty.IPty;
}

function shellEnv(): Record<string, string> {
  const env = {
    ...process.env, HOME: testHome, XDG_CONFIG_HOME: path.join(testHome, 'config'),
    XDG_DATA_HOME: path.join(testHome, 'data'), PATH: '/usr/bin:/bin',
    WMUX_CLI_BIN: cliBin, WMUX_SURFACE_ID: 'surf-test', WMUX_PIPE: '/no/such/wmux.sock',
  } as Record<string, string>;
  delete env.ZDOTDIR;
  return env;
}

beforeEach(() => {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux shell café '));
  cliBin = path.join(testHome, 'bin');
  fs.mkdirSync(cliBin);
  fs.writeFileSync(path.join(cliBin, 'wmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  vi.stubEnv('HOME', testHome);
  resetShellPathCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetShellPathCache();
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe.runIf(process.platform === 'darwin')('Mac shell startup integration', () => {
  it.each(['unset', 'custom', 'changed'] as const)('sources user declarations at top level with %s ZDOTDIR', (mode) => {
    const custom = path.join(testHome, 'custom');
    fs.mkdirSync(custom);
    const env = shellEnv();
    if (mode === 'custom') env.ZDOTDIR = custom;
    if (mode === 'changed') fs.writeFileSync(path.join(testHome, '.zshenv'), 'export ZDOTDIR="$HOME/custom"\n');
    const userDir = mode === 'unset' ? testHome : custom;
    if (mode !== 'changed') fs.writeFileSync(path.join(userDir, '.zshenv'), 'typeset ENV_SETTING=visible\n');
    fs.writeFileSync(path.join(userDir, '.zprofile'), 'typeset PROFILE_SETTING=visible\n');
    fs.writeFileSync(path.join(userDir, '.zshrc'), 'typeset TEST_SETTING=visible\ntypeset -a TEST_ARRAY=(one "two words")\nexport PATH=/usr/bin:/bin\n');
    fs.writeFileSync(path.join(userDir, '.zlogin'), 'typeset LOGIN_SETTING=visible\n');
    const args = buildShellArgs('zsh', env, integrationDir, undefined);
    expect(args).toEqual(['-l']);
    const out = execFileSync('/bin/zsh', [...args, '-ic', 'print -r -- "$PROFILE_SETTING:$TEST_SETTING:${TEST_ARRAY[2]}:$LOGIN_SETTING:$+ZDOTDIR:${ZDOTDIR-}:${commands[wmux]}"; /bin/zsh -ic \'print -r -- "nested:$TEST_SETTING:${TEST_ARRAY[2]}:$+ZDOTDIR:${ZDOTDIR-}"\''], {
      env, encoding: 'utf8', timeout: 5000,
    });
    const state = mode === 'unset' ? '0:' : `1:${custom}`;
    expect(out).toContain(`visible:visible:two words:visible:${state}:${cliBin}/wmux`);
    expect(out).toContain(`nested:visible:two words:${state}`);
  });

  it('lets user startup unset a custom ZDOTDIR, and leaves login/logout to zsh', () => {
    const custom = path.join(testHome, 'custom');
    fs.mkdirSync(custom);
    fs.writeFileSync(path.join(custom, '.zshenv'), 'unset ZDOTDIR\n');
    fs.writeFileSync(path.join(testHome, '.zshrc'), 'typeset TEST_SETTING=visible\n');
    fs.writeFileSync(path.join(testHome, '.zlogin'), 'print login\n');
    fs.writeFileSync(path.join(testHome, '.zlogout'), 'print logout\n');
    const env = shellEnv();
    env.ZDOTDIR = custom;
    const args = buildShellArgs('zsh', env, integrationDir, undefined);
    const out = execFileSync('/bin/zsh', [...args, '-ic', 'print -r -- "$TEST_SETTING:$+ZDOTDIR"'], { env, encoding: 'utf8', timeout: 5000 });
    expect(out).toContain('login\nvisible:0\nlogout');
  });

  it('keeps zsh prompt status and OSC marks without waiting for Git, and reasserts the shim after .zlogin', () => {
    fs.writeFileSync(path.join(cliBin, 'git'), '#!/bin/sh\n/bin/sleep 3\n', { mode: 0o755 });
    fs.writeFileSync(path.join(testHome, '.zshrc'), 'PS1="<prompt:%?>"\n');
    fs.writeFileSync(path.join(testHome, '.zlogin'), 'export PATH=/usr/bin:/bin\n');
    const env = shellEnv();
    const args = buildShellArgs('zsh', env, integrationDir, undefined);
    const result = spawnSync('/bin/zsh', [...args, '-i'], {
      env, input: 'false\nprint -r -- "shim:${commands[wmux]}"\nexit\n',
      encoding: 'utf8', timeout: 1500,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toContain('<prompt:1>');
    expect(out).toContain(`shim:${cliBin}/wmux`);
    expect(fs.existsSync(path.join(testHome, '.zsh_history'))).toBe(true);
    for (const mark of ['A', 'B', 'C', 'D;1']) expect(out).toContain(`\x1b]133;${mark}\x1b\\`);
  });

  it.runIf(fs.existsSync(fish))('runs real fish config before integration and preserves prompt status without waiting for Git', () => {
    const configDir = path.join(testHome, 'config', 'fish');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.fish'), 'set -gx USER_CONFIG loaded\nset -gx PATH /usr/bin /bin\nfunction fish_prompt\n printf "<prompt:%s>" $status\nend\n');
    fs.writeFileSync(path.join(cliBin, 'git'), '#!/bin/sh\n/bin/sleep 3\n', { mode: 0o755 });
    const env = shellEnv();
    const args = buildShellArgs('fish', env, integrationDir, undefined);
    // With piped stdin fish skips the interactive reader, so drive its actual event handlers explicitly.
    const result = spawnSync(fish, [...args, '-ic',
      'emit fish_preexec false; false; emit fish_postexec false; fish_prompt; echo config:$USER_CONFIG; command -s wmux',
    ], { env, encoding: 'utf8', timeout: 1500 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toContain('config:loaded');
    expect(out).toContain(`${cliBin}/wmux`);
    expect(out).toContain('<prompt:1>');
    for (const mark of ['A', 'B', 'C', 'D;1']) expect(out).toContain(`\x1b]133;${mark}\x1b\\`);
  });

  it('ships static zsh dotfiles in packaged builds', () => {
    const config = JSON.parse(fs.readFileSync(path.resolve('electron-builder.json'), 'utf8'));
    expect(config.extraResources.find((entry: { from: string }) => entry.from === 'src/shell-integration').filter).toContain('**/.*');
    expect(fs.readdirSync(path.join(integrationDir, 'zsh')).sort()).toEqual(['.zprofile', '.zshenv', '.zshrc']);
  });

  it.each([undefined, '/no/such/shell', '/bin'])('uses the detected available shell choices when SHELL is %s', async (shell) => {
    if (shell === undefined) vi.stubEnv('SHELL', undefined);
    else vi.stubEnv('SHELL', shell);
    const shells = await detectShells();
    expect(resolveShell(undefined)).toBe(shells[0].command);
    expect(shells.some((entry) => entry.command === '/bin/zsh')).toBe(true);
    expect(shells.every((entry) => entry.command !== shell)).toBe(true);
  });

  it('rejects directories and non-executable files for explicit and default shells', async () => {
    const file = path.join(testHome, 'not-executable');
    fs.writeFileSync(file, '');
    vi.stubEnv('SHELL', file);
    expect((await detectShells()).some((shell) => shell.command === file)).toBe(false);
    expect(resolveExistingShellPath(file)).toBeUndefined();
    expect(resolveExistingShellPath(testHome)).toBeUndefined();
  });

  it('spawns a Unix PTY without ConPTY options and keeps the bundled CLI first', () => {
    const pty = fakePty();
    const spawn = vi.spyOn(nodePty, 'spawn').mockReturnValue(pty);
    const manager = new PtyManager();
    try {
      manager.create({ shell: '/bin/zsh', cwd: testHome, env: {} });
      const [, args, options] = spawn.mock.calls[0];
      expect(args).toContain('-l');
      expect(options.cwd).toBe(testHome);
      expect(options).not.toHaveProperty('useConpty');
      expect(options).not.toHaveProperty('conptyInheritCursor');
      const env = options.env as Record<string, string>;
      expect(env.PATH.split(path.delimiter)[0]).toBe(env.WMUX_CLI_BIN);
      expect(env).toHaveProperty('WMUX_PIPE_TOKEN');
    } finally { manager.killAll(); }
  });

  it.each([{ startupCommands: [] }, { startupCommands: ['npm test', 'claude --resume session-1'] }])('warns on missing cwd and refuses startup, resume and deferred commands: $startupCommands', ({ startupCommands }) => {
    const pty = fakePty();
    const spawn = vi.spyOn(nodePty, 'spawn').mockReturnValue(pty);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new PtyManager();
    try {
      const created = manager.create({ shell: '/bin/zsh', cwd: path.join(testHome, 'deleted\x1b]0;unsafe\x07'), env: {}, startupCommands });
      expect(spawn.mock.calls[0][2].cwd).toBe(testHome);
      expect(created.cwdFallback).toBe(true);
      expect(warn).toHaveBeenCalled();
      expect(created.startupCommandsConsumed).toBe(startupCommands.length > 0);
      expect(manager.deliverCommands(created.id, ['pi --resume session'])).toBe(false);
      expect(pty.write).not.toHaveBeenCalled();
      expect(spawn.mock.calls[0][2].env).not.toHaveProperty('WMUX_STARTUP_COMMANDS');
    } finally { manager.killAll(); }
  });
});
