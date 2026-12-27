import { EventEmitter } from 'events';
import * as realFs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preferences = vi.hoisted(() => ({ piInstructions: false }));
vi.mock('../../src/main/agent-preferences', () => ({ agentPreferences: () => preferences }));
const files = vi.hoisted(() => new Map<string, string>());
const links = vi.hoisted(() => new Map<string, string>());
vi.mock('../../src/main/pi-context', () => ({ getPiAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? 'C:\\Users\\Test\\.pi\\agent' }));
const spawn = vi.hoisted(() => vi.fn());
const execFile = vi.hoisted(() => vi.fn());
vi.mock('fs/promises', () => ({
  stat: vi.fn(async (p: string) => { if (!files.has(p)) throw new Error('ENOENT'); return { isDirectory: () => files.get(p) === '<directory>', isFile: () => files.get(p) !== '<directory>', size: files.get(p)!.length }; }),
  access: vi.fn(async (p: string) => { if (!files.has(p)) throw new Error('ENOENT'); }),
  realpath: vi.fn(async (p: string) => { const result = links.get(p) ?? p; if (!files.has(result)) throw new Error('ENOENT'); return result; }),
  readFile: vi.fn(async (p: string) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); }),
}));
vi.mock('child_process', () => ({ spawn, execFile }));
import { piSessionsDir } from '../../src/main/pi-resume';
import {
  piNativeEnv, bindPiSurface, windowsPiInvocation, darwinPiInvocation, forceDarwinPi, wslPiInvocation, parsePiNativeLinuxRoot,
  spawnPiNative, stopPiNative, forceWindowsPi, forceWslPi, piNativeSessionExists, validatePiNativeSession,
} from '../../src/main/pi-native-launch';

function child(): ChildProcessWithoutNullStreams {
  return Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() }) as unknown as ChildProcessWithoutNullStreams;
}

beforeEach(() => {
  preferences.piInstructions = false;
  files.clear(); links.clear(); spawn.mockReset(); spawn.mockImplementation(() => child()); execFile.mockReset();
  Object.assign(execFile, { [promisify.custom]: (...args: unknown[]) => new Promise((resolve, reject) => {
    execFile(...args, (error: Error | null, stdout: string, stderr: string) => error ? reject(error) : resolve({ stdout, stderr }));
  }) });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function npmInstall(bin = 'dist/bundle/cli.js'): void {
  const root = 'C:\\pi\\node_modules\\@earendil-works\\pi-coding-agent';
  files.set('C:\\pi\\pi.cmd', `@ECHO off\r\nSET dp0=%~dp0\r\nnode.exe %dp0%/node_modules/@earendil-works/pi-coding-agent/${bin}`);
  files.set(root + '\\package.json', JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: bin } }));
  files.set(root + '\\' + bin.replaceAll('/', '\\'), '');
  files.set('C:\\pi\\node.exe', '');
}

describe('native Pi installation and argv', () => {
  it('requires actual nonempty Windows regular files and rejects cross-host path shapes', async () => {
    const target = { host: 'windows' as const, cwd: 'C:\\work' };
    const file = piSessionsDir(undefined, 'win32') + '\\project\\saved.jsonl';
    expect(await piNativeSessionExists(target, file)).toBe(false);
    files.set(file, ''); expect(await piNativeSessionExists(target, file)).toBe(false);
    files.set(file, '<directory>'); expect(await piNativeSessionExists(target, file)).toBe(false);
    files.set(file, 'persisted'); expect(await piNativeSessionExists(target, file)).toBe(true);
    expect(() => validatePiNativeSession(target, '/tmp/s.jsonl')).toThrow();
    expect(() => validatePiNativeSession({ host: 'wsl', distro: 'Ubuntu', cwd: '/' }, file)).toThrow();
    expect(() => validatePiNativeSession({ host: 'wsl', distro: 'Ubuntu', cwd: '/' }, '/tmp/../s.jsonl')).toThrow();
  });

  it('probes persisted WSL files only in the captured distro/user with bounded read-only argv', async () => {
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '', ''));
    expect(await piNativeSessionExists({ host: 'wsl', distro: 'Ubuntu', cwd: '/', user: 'chosen' }, '/home/chosen/s.jsonl')).toBe(true);
    expect(execFile.mock.calls[0][1].slice(0, 7)).toEqual(['-d', 'Ubuntu', '-u', 'chosen', '--exec', 'sh', '-c']);
    expect(execFile.mock.calls[0][2]).toMatchObject({ timeout: 5000, maxBuffer: 8192, windowsHide: true });
    execFile.mockImplementation((_file, _args, _options, callback) => callback(new Error('unavailable')));
    expect(await piNativeSessionExists({ host: 'wsl', distro: 'Ubuntu', cwd: '/' }, '/tmp/s.jsonl')).toBe(false);
  });

  it('owns cwd, scrub, discovery and the regular/nonempty session guard before Pi exec', () => {
    let command = wslPiInvocation({ distro: 'Ubuntu', cwd: '/tmp' }, '/tmp/saved.jsonl').args.at(-1)!;
    for (let i = 0; i < 8; i++) command = command.replace(/[A-Za-z0-9+/=]{80,}/g, value => {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      return decoded.includes('�') ? value : decoded;
    });
    expect(command).toContain('[ -f "$2" ] && [ -s "$2" ]');
    expect(command).toContain('exit 75');
    for (const step of ['cd -- "$1"', 'unset ELECTRON_RUN_AS_NODE', 'command -v node', 'command -v pi', 'entry=$("$node"', '[ -f "$2" ]']) {
      expect(command.indexOf(step)).toBeGreaterThan(command.indexOf('wmux-pi-native-root:'));
    }
    expect(command.indexOf('exec setsid --wait sh -c')).toBeLessThan(command.indexOf('wmux-pi-native-root:'));
    expect(command.indexOf('unset CDPATH')).toBeLessThan(command.indexOf('cd -- "$1"'));
    expect(command.indexOf('[ -f "$2" ]')).toBeLessThan(command.indexOf('"$node" "$entry" --mode rpc'));
    expect(command).toContain('kill -KILL "-$$"');
    let fork = wslPiInvocation({ distro: 'Ubuntu', cwd: '/tmp' }, '/tmp/saved.jsonl', undefined, true).args.at(-1)!;
    for (let i = 0; i < 8; i++) fork = fork.replace(/[A-Za-z0-9+/=]{80,}/g, value => {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      return decoded.includes('�') ? value : decoded;
    });
    expect(fork).toContain('--fork');
    expect(fork).not.toBe(command);
  });
  it('binds only the authorized surface and keeps fresh credentials off the command line', () => {
    vi.stubEnv('WMUX_PIPE_TOKEN', 'current-secret');
    const source = { Path: 'C:\\tools', WMUX_SURFACE_ID: 'parent', WMUX_REMOTE: 'other', WMUX_PIPE_TOKEN: 'stale', WSLENV: 'LANG/u:WMUX_PIPE_TOKEN' };
    const local = bindPiSurface({ file: 'node.exe', args: [], cwd: 'C:\\work', env: piNativeEnv(source) }, 'surf-new', 'windows');
    expect(local.env).toMatchObject({ WMUX: '1', WMUX_SURFACE_ID: 'surf-new', WMUX_NATIVE_PI: 'surf-new', WMUX_PIPE_TOKEN: 'current-secret', WMUX_NODE: 'node.exe' });
    expect(local.env.Path).toContain(';C:\\tools');
    expect(local.env.WMUX_REMOTE).toBeUndefined();
    const wsl = bindPiSurface(wslPiInvocation({ distro: 'Ubuntu', cwd: '/home/user' }, undefined, source), 'surf-wsl', 'wsl');
    expect(wsl.env).toMatchObject({ WMUX_NATIVE_PI: 'surf-wsl', WMUX_NATIVE_TOKEN: 'current-secret' });
    expect(wsl.env.WSLENV).toContain('WMUX_NATIVE_CLI/up');
    expect(wsl.env.WSLENV).not.toContain('WMUX_PIPE_TOKEN');
    expect(wsl.args.join(' ')).not.toContain('current-secret');
  });
  it.each(['darwin', 'windows'] as const)('adds the bundled absolute extension only when binding %s, preserving literal resume argv', host => {
    vi.stubEnv('WMUX_PIPE_TOKEN', 'never-in-argv');
    const entry = host === 'darwin' ? '/pi/cli.js' : 'C:\\pi\\cli.js';
    const session = host === 'darwin' ? "/saved/session é ' $(x).jsonl" : 'C:\\saved\\session & é.jsonl';
    const invocation = { file: 'node', args: [entry, '--mode', 'rpc', '--session', session], cwd: 'unused', env: {} };
    bindPiSurface(invocation, 'surf-native', host);
    expect(invocation.args).toEqual([entry, '--mode', 'rpc', '--session', session, '--extension', path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js')]);
    expect(path.isAbsolute(invocation.args.at(-1)!)).toBe(true);
    expect(realFs.statSync(invocation.args.at(-1)!).isFile()).toBe(true);
    expect(invocation.args.join(' ')).not.toContain('never-in-argv');
  });

  it('uses in-memory Pi with the captured model only for a private BTW launch', () => {
    vi.stubEnv('WMUX_PIPE_TOKEN', 'never-in-argv');
    const env = { WMUX_NATIVE_BTW: 'nonce', WMUX_BTW_MODEL: 'provider/model', WMUX_BTW_EFFORT: 'high' };
    const local = bindPiSurface({ file: 'node', args: ['--mode', 'rpc'], cwd: '/work', env: { ...env } }, 'btw-nonce', 'darwin');
    expect(local.args.slice(2, 7)).toEqual(['--no-session', '--model', 'provider/model', '--thinking', 'high']);
    expect(local.args).not.toContain('nonce');
    const wsl = wslPiInvocation({ distro: 'Ubuntu', cwd: '/home/user' });
    Object.assign(wsl.env, env);
    bindPiSurface(wsl, 'btw-nonce', 'wsl');
    expect(wsl.env.WSLENV).toContain('WMUX_NATIVE_BTW/u:WMUX_BTW_MODEL/u:WMUX_BTW_EFFORT/u');
    expect(wsl.args.join(' ')).not.toContain('provider/model');
  });

  it('adds native instructions independently while retaining RPC and the bundled ask tool', () => {
    vi.stubEnv('WMUX_PIPE_TOKEN', 'never-in-argv');
    preferences.piInstructions = true;
    const local = bindPiSurface({ file: 'node', args: ['cli.js', '--mode', 'rpc'], cwd: '/work', env: {} }, 'surf-native', 'darwin');
    expect(local.args).toEqual(['cli.js', '--mode', 'rpc', '--extension', path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js'), '--extension', path.resolve(__dirname, '../../resources/pi-extension/wmux.js')]);
    expect(local.env).toMatchObject({ WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_STATUS: '0' });
    const wsl = bindPiSurface(wslPiInvocation({ distro: 'Ubuntu', user: 'chosen', cwd: '/home/chosen' }), 'surf-native', 'wsl');
    expect(wsl.env.WSLENV).toContain('WMUX_NATIVE_INTEGRATION/up:WMUX_NATIVE_REFERENCE/up');
    expect(wsl.args.slice(0, 7)).toEqual(['-d', 'Ubuntu', '-u', 'chosen', '--exec', 'sh', '-c']);
    expect(wsl.args.join(' ')).not.toContain('never-in-argv');
  });

  it('translates the WSL extension path through WSLENV and passes it quoted after the unchanged session guard', () => {
    vi.stubEnv('WMUX_PIPE_TOKEN', 'never-in-argv');
    const invocation = bindPiSurface(wslPiInvocation({ distro: 'Ubuntu', cwd: '/home/user' }, '/home/user/saved.jsonl'), 'surf-native', 'wsl');
    expect(invocation.env.WSLENV).toContain('WMUX_NATIVE_ASK/up:WMUX_NATIVE_SUBAGENTS/u:WMUX_NATIVE_STEER/u');
    expect(invocation.env.WMUX_NATIVE_ASK).toBe(path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js'));
    expect(invocation.args.join(' ')).not.toContain(invocation.env.WMUX_NATIVE_ASK);
    expect(invocation.args.join(' ')).not.toContain('never-in-argv');
    let command = invocation.args.at(-1)!;
    for (let i = 0; i < 8; i++) command = command.replace(/[A-Za-z0-9+/=]{80,}/g, value => {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      return decoded.includes('�') ? value : decoded;
    });
    expect(command).toContain('ask=${WMUX_NATIVE_ASK-}');
    expect(command).toContain('set -- --no-session --model "$model" --thinking "$effort"');
    expect(command).toContain('subagents=${WMUX_NATIVE_SUBAGENTS-}');
    expect(command).toContain('export WMUX_NATIVE_SUBAGENTS="$subagents" WMUX_NATIVE_STEER="$steer"');
    expect(command).toContain('case "$ask" in /*)');
    expect(command).toContain('exec setsid --wait sh -c');
    expect(command).toContain('sh "$@"');
    expect(command).toContain('set -- --extension "$ask" "$@"');
    expect(command.indexOf('[ -f "$2" ] && [ -s "$2" ]')).toBeLessThan(command.indexOf('set -- --extension'));
    expect(command).toContain('"$node" "$entry" --mode rpc "$@"');
  });

  it('strips all reserved keys and WSLENV entries without changing other extension environment', () => {
    const source = { WMUX: '1', wmux_secret: 'x', WMUXISH: 'keep', Path: 'path', WSLENV: 'LANG/u:WMUX_SURFACE_ID/u:wmux/x:OTHER/p', ELECTRON_RUN_AS_NODE: '1', EXTENSION: 'unchanged' };
    expect(piNativeEnv(source)).toEqual({ WMUXISH: 'keep', Path: 'path', WSLENV: 'LANG/u:OTHER/p', EXTENSION: 'unchanged' });
    expect(source.WMUX).toBe('1');
  });

  it('uses package metadata, adjacent Node and separate fresh/resume args', async () => {
    vi.stubEnv('WMUX_PIPE_TOKEN', 'never-in-argv');
    npmInstall('other/new-entry.js');
    const cwd = 'C:\\space é\\project';
    const session = 'C:\\space é\\session & x.jsonl';
    const result = await windowsPiInvocation(cwd, session, { Path: 'C:\\other;C:\\pi' });
    expect(result.file).toBe('C:\\pi\\node.exe');
    expect(result.args).toEqual(['C:\\pi\\node_modules\\@earendil-works\\pi-coding-agent\\other\\new-entry.js', '--mode', 'rpc', '--session', session]);
    expect(result.cwd).toBe(cwd);
    const fork = bindPiSurface(await windowsPiInvocation(cwd, session, { PATH: 'C:\\pi' }, true), 'adjacent', 'windows');
    expect(fork.args.slice(1, 5)).toEqual(['--mode', 'rpc', '--fork', session]);
    expect(fork.args).toContain('--extension');
    expect(fork.args).not.toContain('--session');
    expect((await windowsPiInvocation(cwd, undefined, { PATH: 'C:\\pi' })).args.slice(-2)).toEqual(['--mode', 'rpc']);
  });

  it('falls back only to PATH Node, never wmux/Electron', async () => {
    npmInstall(); files.delete('C:\\pi\\node.exe'); files.set('C:\\node\\node.exe', '');
    expect((await windowsPiInvocation('C:\\cwd', undefined, { Path: 'C:\\pi;C:\\node' })).file).toBe('C:\\node\\node.exe');
    files.delete('C:\\node\\node.exe');
    await expect(windowsPiInvocation('C:\\cwd', undefined, { Path: 'C:\\pi', WMUX_NODE: 'C:\\wmux.exe' })).rejects.toThrow('Node unavailable');
  });

  it('fails explicitly for unknown launchers, missing installations and escaped bins', async () => {
    await expect(windowsPiInvocation('C:\\cwd', undefined, {})).rejects.toThrow('not found');
    files.set('C:\\pi\\pi.exe', '');
    await expect(windowsPiInvocation('C:\\cwd', undefined, { Path: 'C:\\pi' })).rejects.toThrow('Unsupported');
    files.clear(); npmInstall('../escape.js');
    await expect(windowsPiInvocation('C:\\cwd', undefined, { Path: 'C:\\pi' })).rejects.toThrow('package bin');
    files.clear(); npmInstall(); files.set('C:\\pi\\pi.cmd', 'echo custom wrapper');
    await expect(windowsPiInvocation('C:\\cwd', undefined, { Path: 'C:\\pi' })).rejects.toThrow('npm shim');
  });

  it('preserves WSL distro/explicit user, with hostile paths only in encoded positional data', () => {
    const target = { distro: 'Ubuntu-24.04', user: 'user', cwd: "/home/user/space é/'$(touch BAD)\\x" };
    const result = wslPiInvocation(target, '/home/user/session & é.jsonl', { SystemRoot: 'C:\\Windows', WMUX: '1' });
    expect(result.file).toBe('C:\\Windows\\System32\\wsl.exe');
    expect(result.args.slice(0, 7)).toEqual(['-d', target.distro, '-u', 'user', '--exec', 'sh', '-c']);
    expect(result.args.at(-1)).not.toContain(target.cwd);
    expect(result.args.at(-1)).toMatch(/^set -f;IFS=;eval \$\(echo [A-Za-z0-9+/=]+\|base64 -d\)$/);
    expect(result.env.WMUX).toBeUndefined();
    expect(wslPiInvocation({ distro: 'Ubuntu', cwd: '/tmp' }).args).not.toContain('-u');
    expect(() => wslPiInvocation({ distro: '', cwd: '/tmp' })).toThrow();
    expect(() => wslPiInvocation({ distro: 'Ubuntu', cwd: 'relative' })).toThrow();
    expect(() => wslPiInvocation({ distro: 'Ubuntu', cwd: '/tmp\0x' })).toThrow();
  });

  it('keeps shell disabled and all three pipes available', () => {
    const invocation = { file: 'node.exe', args: ['entry.js', '--mode', 'rpc'], cwd: 'C:\\cwd', env: {} };
    spawnPiNative(invocation);
    expect(spawn).toHaveBeenCalledWith(invocation.file, invocation.args, expect.objectContaining({ shell: false, stdio: ['pipe', 'pipe', 'pipe'] }));
  });
});

describe('macOS native Pi', () => {
  function install(dir = '/custom/bin') {
    const root = '/packages/pi'; const entry = root + '/dist/cli.js';
    files.set('/work', '<directory>'); files.set(dir + '/pi', ''); links.set(dir + '/pi', entry);
    files.set(entry, ''); files.set(root + '/package.json', JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: 'dist/cli.js' } }));
    files.set(dir + '/node', '');
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{"platform":"darwin","electron":false}', ''));
    return { dir, root, entry };
  }
  it('resolves npm symlinks, verifies user Node and passes literal cwd without a shell', async () => {
    const f = install(); const cwd = '/Space é/$(touch nope)\\literal ';
    files.set(cwd, '<directory>');
    const invocation = await darwinPiInvocation(cwd, undefined, { PATH: f.dir, WMUX: '1', ELECTRON_RUN_AS_NODE: '1' });
    expect(invocation).toMatchObject({ file: f.dir + '/node', args: [f.entry, '--mode', 'rpc'], cwd });
    expect(invocation.env).not.toHaveProperty('WMUX'); expect(invocation.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    expect(execFile.mock.calls[0][2]).toMatchObject({ cwd, timeout: 5000 });
  });
  it.each(['/opt/homebrew/bin', '/usr/local/bin'])('supports Finder fallback %s', async dir => {
    const f = install(dir);
    expect((await darwinPiInvocation('/work', undefined, { PATH: '/usr/bin:/bin' })).file).toBe(f.dir + '/node');
  });
  it('refuses missing cwd, wrappers, mismatched npm bins and Electron', async () => {
    const f = install();
    await expect(darwinPiInvocation('/missing', undefined, { PATH: f.dir })).rejects.toThrow();
    await expect(darwinPiInvocation('relative', undefined, { PATH: f.dir })).rejects.toThrow('absolute');
    files.set('/first/pi', 'wrapper');
    await expect(darwinPiInvocation('/work', undefined, { PATH: '/first:' + f.dir })).rejects.toThrow('Unsupported');
    files.set(f.root + '/package.json', JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: '../escape.js' } }));
    await expect(darwinPiInvocation('/work', undefined, { PATH: f.dir })).rejects.toThrow();
    install(); execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{"platform":"darwin","electron":true}', ''));
    await expect(darwinPiInvocation('/work', undefined, { PATH: f.dir })).rejects.toThrow('not Electron');
  });
  it.skipIf(process.platform === 'win32')('uses native terminal session containment, readability and nonempty-file proof', async () => {
    const dir = realFs.mkdtempSync(path.join(tmpdir(), 'wmux-native-pi-'));
    try {
      vi.stubEnv('PI_CODING_AGENT_DIR', dir); install();
      const root = path.join(dir, 'sessions'); realFs.mkdirSync(root);
      const saved = path.join(root, 'saved.jsonl'); realFs.writeFileSync(saved, 'persisted'); files.set(saved, 'persisted');
      expect((await darwinPiInvocation('/work', saved, { PATH: '/custom/bin' })).args.slice(-2)).toEqual(['--session', saved]);
      expect((await darwinPiInvocation('/work', saved, { PATH: '/custom/bin' }, true)).args.slice(-2)).toEqual(['--fork', saved]);
      realFs.writeFileSync(saved, '');
      await expect(darwinPiInvocation('/work', saved, { PATH: '/custom/bin' })).rejects.toThrow('session');
      realFs.writeFileSync(path.join(dir, 'outside.jsonl'), 'persisted');
      realFs.symlinkSync(path.join(dir, 'outside.jsonl'), path.join(root, 'escape.jsonl'));
      expect(await piNativeSessionExists({ host: 'darwin', cwd: '/work' }, path.join(root, 'escape.jsonl'))).toBe(false);
      expect(await piNativeSessionExists({ host: 'darwin', cwd: '/work' }, path.join(dir, 'outside.jsonl'))).toBe(false);
      expect(() => validatePiNativeSession({ host: 'darwin', cwd: '/work' }, path.join(root, 'not-yet-written.jsonl'))).not.toThrow();
    } finally { realFs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('owns a detached group and kills descendants even after leader close, never a foreign child', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const p = spawnPiNative({ file: '/node', args: [], cwd: '/work', env: {} });
    expect(spawn.mock.calls[0][2]).toMatchObject({ detached: true, shell: false });
    Object.assign(p, { exitCode: 0 }); p.emit('close', 0);
    await stopPiNative(p, vi.fn(), () => forceDarwinPi(p));
    expect(kill).toHaveBeenCalledExactlyOnceWith(-123, 'SIGKILL');
    await expect(forceDarwinPi(child())).rejects.toThrow('not owned');
    expect(kill).toHaveBeenCalledOnce();
  });
  it('does not detach Windows launches on Windows', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    spawnPiNative({ file: 'node.exe', args: [], cwd: 'C:\\work', env: {} });
    expect(spawn.mock.calls[0][2]).toMatchObject({ detached: false });
  });
  it('treats a vanished owned group as clean and propagates permission failures', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const p = spawnPiNative({ file: '/node', args: [], cwd: '/work', env: {} });
    await forceDarwinPi(p);
    const other = spawnPiNative({ file: '/node', args: [], cwd: '/work', env: {} });
    kill.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    await expect(forceDarwinPi(other)).rejects.toThrow('denied');
  });
});

describe('bounded owned-process shutdown', () => {
  it('awaits abort before EOF and drains final stdout through close', async () => {
    const p = child(); let acknowledge!: () => void;
    const abort = vi.fn(() => new Promise<void>(resolve => { acknowledge = resolve; }));
    const force = vi.fn(async () => {}); const output: string[] = [];
    p.stdout.on('data', data => output.push(data.toString()));
    const stopping = stopPiNative(p, abort, force);
    expect(p.stdin.writableEnded).toBe(false);
    acknowledge(); await Promise.resolve(); await Promise.resolve();
    expect(p.stdin.writableEnded).toBe(true);
    p.stdout.emit('data', Buffer.from('final output\n')); p.emit('exit', 0); p.emit('close', 0);
    await stopping;
    expect(output).toEqual(['final output\n']); expect(force).toHaveBeenCalledOnce();
  });

  it('awaits owned Linux cleanup after abort acknowledges and the live wrapper closes', async () => {
    const p = child(); let acknowledge!: () => void; let release!: () => void;
    let cleanupStarted!: () => void; let ownedRootAlive = true; let completed = false;
    const started = new Promise<void>(resolve => { cleanupStarted = resolve; });
    const abort = vi.fn(() => new Promise<void>(resolve => { acknowledge = resolve; }));
    const force = vi.fn(() => new Promise<void>(resolve => {
      expect(p.stdin.writableEnded).toBe(true);
      expect(p.exitCode).toBe(0);
      release = () => { ownedRootAlive = false; resolve(); };
      cleanupStarted();
    }));
    const stopping = stopPiNative(p, abort, force).then(() => { completed = true; });
    expect(force).not.toHaveBeenCalled();
    acknowledge(); await Promise.resolve(); await Promise.resolve();
    Object.assign(p, { exitCode: 0 }); p.emit('close', 0);
    await started;
    expect(ownedRootAlive).toBe(true); expect(completed).toBe(false);
    release(); await stopping;
    expect(ownedRootAlive).toBe(false); expect(force).toHaveBeenCalledOnce();
  });

  it('propagates post-close owned cleanup failure without retrying it', async () => {
    const p = child(); const force = vi.fn(async () => { throw new Error('owned root cleanup failed'); });
    const stopping = stopPiNative(p, async () => {}, force);
    const assertion = expect(stopping).rejects.toThrow('owned root cleanup failed');
    await Promise.resolve(); await Promise.resolve(); p.emit('close', 0);
    await assertion;
    expect(force).toHaveBeenCalledOnce();
  });

  it('does not spawn Windows cleanup after the owned root closes gracefully', async () => {
    const p = child(); const stopping = stopPiNative(p, async () => {}, () => forceWindowsPi(p));
    await Promise.resolve(); await Promise.resolve();
    Object.assign(p, { exitCode: 0 }); p.emit('close', 0);
    await stopping;
    expect(spawn).not.toHaveBeenCalled();
  });

  it('still checks Linux ownership when the Windows wrapper already closed', async () => {
    const p = child(); p.stdout.destroy(); p.stderr.destroy(); Object.assign(p, { signalCode: 'SIGTERM' });
    const abort = vi.fn(); const force = vi.fn(async () => {});
    await stopPiNative(p, abort, force);
    expect(abort).not.toHaveBeenCalled(); expect(force).toHaveBeenCalledOnce();
  });

  it('forces a live root on abort failure without racing EOF', async () => {
    const p = child(); const force = vi.fn(async () => { expect(p.stdin.writableEnded).toBe(false); p.emit('close', 1); });
    await stopPiNative(p, async () => { throw new Error('abort failed'); }, force);
    expect(force).toHaveBeenCalledOnce();
  });

  it('bounds stuck abort and forced-exit waits', async () => {
    vi.useFakeTimers(); const p = child(); const force = vi.fn(async () => {});
    const stopping = stopPiNative(p, () => new Promise(() => {}), force, 10);
    const assertion = expect(stopping).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(30); await assertion;
    expect(force).toHaveBeenCalledOnce(); expect(p.stdout.destroyed).toBe(false);
  });

  it('forces EOF timeout and reports cleanup failures', async () => {
    vi.useFakeTimers(); const p = child();
    const stopping = stopPiNative(p, async () => {}, async () => { throw new Error('cleanup failed'); }, 10);
    const assertion = expect(stopping).rejects.toThrow('cleanup failed');
    await vi.advanceTimersByTimeAsync(20); await assertion;
  });

  it('accepts only tagged Linux ownership and checks identity before group kill', async () => {
    expect(parsePiNativeLinuxRoot('ordinary diagnostic')).toBeUndefined();
    const root = { pid: 123, startTime: '456' };
    expect(parsePiNativeLinuxRoot('wmux-pi-native-root:' + JSON.stringify(root))).toEqual(root);
    expect(() => parsePiNativeLinuxRoot('wmux-pi-native-root:{"pid":1,"startTime":"2"}')).toThrow();
    const cleanup = child(); spawn.mockReturnValue(cleanup);
    const force = forceWslPi({ distro: 'Ubuntu', user: 'user', cwd: '/tmp' }, root);
    const args = spawn.mock.calls[0][1] as string[];
    expect(args.slice(0, 7)).toEqual(['-d', 'Ubuntu', '-u', 'user', '--exec', 'sh', '-c']);
    const script = Buffer.from(args[7].match(/echo ([A-Za-z0-9+/=]+)\|/)![1], 'base64').toString();
    expect(script).toContain('/proc/$pid/stat');
    expect(script).toContain('kill -0 "-$pid"');
    expect(script).toContain('[ "${20}" = "$start" ]');
    expect(script).not.toMatch(/getent|exec node/);
    cleanup.emit('close', 0); await force;
  });

  it('only taskkills a still-live owned Windows child', async () => {
    const p = child(); const taskkill = child(); spawn.mockReturnValue(taskkill);
    const force = forceWindowsPi(p);
    expect(spawn.mock.calls[0][0]).toMatch(/System32[\\/]taskkill.exe$/);
    expect(spawn.mock.calls[0][1]).toEqual(['/PID', '123', '/T', '/F']);
    taskkill.emit('close', 0); await force;
    Object.assign(p, { exitCode: 0 }); spawn.mockClear();
    await forceWindowsPi(p); expect(spawn).not.toHaveBeenCalled();
  });
});
