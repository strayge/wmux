import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => new Map<string, string>());
const spawn = vi.hoisted(() => vi.fn());
const execFile = vi.hoisted(() => vi.fn());
vi.mock('fs/promises', () => ({
  stat: vi.fn(async (p: string) => { if (!files.has(p)) throw new Error('ENOENT'); return { isFile: () => files.get(p) !== '<directory>', size: files.get(p)!.length }; }),
  readFile: vi.fn(async (p: string) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); }),
}));
vi.mock('child_process', () => ({ spawn, execFile }));
import { piSessionsDir } from '../../src/main/pi-resume';
import {
  piNativeEnv, windowsPiInvocation, wslPiInvocation, parsePiNativeLinuxRoot,
  spawnPiNative, stopPiNative, forceWindowsPi, forceWslPi, piNativeSessionExists, validatePiNativeSession,
} from '../../src/main/pi-native-launch';

function child(): ChildProcessWithoutNullStreams {
  return Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() }) as unknown as ChildProcessWithoutNullStreams;
}

beforeEach(() => { files.clear(); spawn.mockReset(); execFile.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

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
    const file = piSessionsDir() + '\\project\\saved.jsonl';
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

  it('places the WSL regular/nonempty guard after owned root identity and before Pi exec', () => {
    let command = wslPiInvocation({ distro: 'Ubuntu', cwd: '/tmp' }, '/tmp/saved.jsonl').args.at(-1)!;
    for (let i = 0; i < 8; i++) command = command.replace(/[A-Za-z0-9+/=]{80,}/g, value => {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      return decoded.includes('�') ? value : decoded;
    });
    expect(command).toContain('[ -f "$2" ] && [ -s "$2" ]');
    expect(command).toContain('exit 75');
    expect(command.indexOf('wmux-pi-native-root:')).toBeLessThan(command.indexOf('[ -f "$2" ]'));
    expect(command.indexOf('[ -f "$2" ]')).toBeLessThan(command.indexOf('exec "$node" "$entry" --mode rpc'));
  });
  it('strips all reserved keys and WSLENV entries without changing other extension environment', () => {
    const source = { WMUX: '1', wmux_secret: 'x', WMUXISH: 'keep', Path: 'path', WSLENV: 'LANG/u:WMUX_SURFACE_ID/u:wmux/x:OTHER/p', ELECTRON_RUN_AS_NODE: '1', EXTENSION: 'unchanged' };
    expect(piNativeEnv(source)).toEqual({ WMUXISH: 'keep', Path: 'path', WSLENV: 'LANG/u:OTHER/p', EXTENSION: 'unchanged' });
    expect(source.WMUX).toBe('1');
  });

  it('uses package metadata, adjacent Node and separate fresh/resume args', async () => {
    npmInstall('other/new-entry.js');
    const cwd = 'C:\\space é\\project';
    const session = 'C:\\space é\\session & x.jsonl';
    const result = await windowsPiInvocation(cwd, session, { Path: 'C:\\other;C:\\pi' });
    expect(result.file).toBe('C:\\pi\\node.exe');
    expect(result.args).toEqual(['C:\\pi\\node_modules\\@earendil-works\\pi-coding-agent\\other\\new-entry.js', '--mode', 'rpc', '--session', session]);
    expect(result.cwd).toBe(cwd);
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
    expect(args.slice(0, 5)).toEqual(['-d', 'Ubuntu', '-u', 'user', '--exec']);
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
