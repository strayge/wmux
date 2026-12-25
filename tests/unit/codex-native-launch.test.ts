import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { promisify } from 'util';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => new Map<string, string | Buffer>());
const links = vi.hoisted(() => new Map<string, string>());
const spawn = vi.hoisted(() => vi.fn());
const execFile = vi.hoisted(() => vi.fn());
const token = vi.hoisted(() => ({ value: 'fresh-secret' as string | undefined }));
vi.mock('child_process', () => ({ spawn, execFile }));
vi.mock('../../src/shared/instance', () => ({ readPipeToken: () => token.value, getPipePath: () => 'authenticated-pipe' }));
vi.mock('../../src/main/cli-paths', () => ({ getCliPath: () => '/wmux/cli/wmux.js', getCliBinPath: () => '/wmux/cli-bin' }));
vi.mock('fs/promises', () => ({
  stat: vi.fn(async (file: string) => {
    if (!files.has(file)) throw new Error('ENOENT');
    return { isDirectory: () => files.get(file) === '<directory>', isFile: () => files.get(file) !== '<directory>' };
  }),
  access: vi.fn(async (file: string) => { if (!files.has(file)) throw new Error('ENOENT'); }),
  realpath: vi.fn(async (file: string) => {
    const result = links.get(file) ?? file;
    if (!files.has(result)) throw new Error('ENOENT');
    return result;
  }),
  readFile: vi.fn(async (file: string) => { if (!files.has(file)) throw new Error('ENOENT'); return files.get(file)!.toString(); }),
  open: vi.fn(async (file: string) => ({
    read: async (buffer: Buffer) => { Buffer.from(files.get(file)!).copy(buffer, 0, 0, 4); },
    close: async () => {},
  })),
}));
import { codexInvocation, bindCodexSurface } from '../../src/main/codex-native-launch';
import { nativeEnv, spawnNative, parseNativeLinuxRoot, forceNative } from '../../src/main/native-launch';

function child(): ChildProcessWithoutNullStreams {
  return Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() }) as unknown as ChildProcessWithoutNullStreams;
}
function decode(command: string): string {
  for (let i = 0; i < 10; i++) command = command.replace(/[A-Za-z0-9+/=]{80,}/g, value => {
    const result = Buffer.from(value, 'base64').toString('utf8');
    return result.includes('�') ? value : result;
  });
  return command;
}
function macBinary(dir = '/custom/bin') {
  files.set('/work', '<directory>');
  files.set(dir + '/codex', 'symlink');
  files.set('/installed/codex', Buffer.from('cffaedfe', 'hex'));
  links.set(dir + '/codex', '/installed/codex');
  files.set(dir + '/node', 'node');
  vi.stubEnv('PATH', dir);
}
function windowsInstall(native = true) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{"platform":"win32","electron":false}', ''));
  vi.stubEnv('Path', 'C:\\codex;C:\\node');
  vi.stubEnv('PATH', 'C:\\codex;C:\\node');
  files.set('C:\\work', '<directory>');
  files.set('C:\\node\\node.exe', 'node');
  if (native) files.set('C:\\codex\\codex.exe', 'MZ');
  else {
    files.set('C:\\codex\\codex.cmd', '@ECHO off\r\nSET dp0=%~dp0\r\nnode.exe %dp0%/node_modules/@openai/codex/bin/codex.js');
    files.set('C:\\codex\\node_modules\\@openai\\codex\\package.json', JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
    files.set('C:\\codex\\node_modules\\@openai\\codex\\bin\\codex.js', 'entry');
  }
}

beforeEach(() => {
  files.clear(); links.clear(); spawn.mockReset(); execFile.mockReset(); token.value = 'fresh-secret';
  spawn.mockImplementation(() => child());
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.stubEnv('PATH', '/empty');
  execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{"platform":"darwin","electron":false}', ''));
  Object.assign(execFile, { [promisify.custom]: (...args: unknown[]) => new Promise((resolve, reject) => {
    execFile(...args, (error: Error | null, stdout: string, stderr: string) => error ? reject(error) : resolve({ stdout, stderr }));
  }) });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('installed native Codex app-server', () => {
  it('uses the installed Mac binary with literal cwd and user Node only for wmux', async () => {
    macBinary();
    const cwd = '/Space é/$(touch nope)\\literal ';
    files.set(cwd, '<directory>');
    vi.stubEnv('WMUX_PIPE_TOKEN', 'stale-parent-token');
    vi.stubEnv('WMUX_SURFACE_ID', 'parent');
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    const invocation = await codexInvocation({ host: 'darwin', cwd });
    expect(invocation).toMatchObject({ file: '/installed/codex', args: ['app-server', '--listen', 'stdio://'], cwd, cliNode: '/custom/bin/node' });
    expect(invocation.env).not.toHaveProperty('WMUX_SURFACE_ID');
    expect(invocation.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    bindCodexSurface(invocation, 'surf-codex', 'darwin');
    expect(invocation.env).toMatchObject({ WMUX: '1', WMUX_NATIVE_CODEX: 'surf-codex', WMUX_SURFACE_ID: 'surf-codex', WMUX_PIPE: 'authenticated-pipe', WMUX_PIPE_TOKEN: 'fresh-secret', WMUX_NODE: '/custom/bin/node', WMUX_CLI: '/wmux/cli/wmux.js' });
    expect(invocation.env.PATH).toMatch(/^\/wmux\/cli-bin:/);
    expect(invocation.args).toEqual(['app-server', '--listen', 'stdio://']);
    expect(execFile.mock.calls[0][2]).toMatchObject({ cwd, timeout: 5000, maxBuffer: 8192 });
    spawnNative(invocation);
    expect(spawn).toHaveBeenCalledWith(invocation.file, invocation.args, expect.objectContaining({ shell: false, detached: true, cwd, stdio: ['pipe', 'pipe', 'pipe'] }));
  });
  it.each(['/opt/homebrew/bin', '/usr/local/bin'])('supports Finder launch with installed binary in %s', async dir => {
    macBinary(dir); vi.stubEnv('PATH', '/usr/bin:/bin');
    expect((await codexInvocation({ host: 'darwin', cwd: '/work' })).file).toBe('/installed/codex');
  });
  it('resolves a verified Mac npm bin rather than executing its shebang', async () => {
    macBinary();
    files.set('/installed/codex', '#!/usr/bin/env node');
    files.set('/installed/package.json', JSON.stringify({ name: '@openai/codex', bin: { codex: 'codex.js' } }));
    files.set('/installed/codex.js', '#!/usr/bin/env node');
    links.set('/custom/bin/codex', '/installed/codex.js');
    const invocation = await codexInvocation({ host: 'darwin', cwd: '/work' });
    expect(invocation.file).toBe('/custom/bin/node');
    expect(invocation.args).toEqual(['/installed/codex.js', 'app-server', '--listen', 'stdio://']);
  });
  it('refuses unknown wrappers, mismatched package bins and earlier unsupported launchers', async () => {
    macBinary(); files.set('/first/codex', '#!/bin/sh\necho custom');
    vi.stubEnv('PATH', '/first:/custom/bin');
    await expect(codexInvocation({ host: 'darwin', cwd: '/work' })).rejects.toThrow('Unsupported');
    expect(execFile).not.toHaveBeenCalled();
    vi.stubEnv('PATH', '/custom/bin'); files.set('/installed/codex', '#!/usr/bin/env node');
    files.set('/installed/package.json', JSON.stringify({ name: '@openai/codex', bin: { codex: '../outside.js' } }));
    await expect(codexInvocation({ host: 'darwin', cwd: '/work' })).rejects.toThrow('Unsupported');
  });
  it('does not silently replace a missing cwd, Node, or Electron runtime', async () => {
    macBinary();
    await expect(codexInvocation({ host: 'darwin', cwd: '/missing' })).rejects.toThrow();
    await expect(codexInvocation({ host: 'darwin', cwd: 'relative' })).rejects.toThrow('absolute');
    files.delete('/custom/bin/node');
    await expect(codexInvocation({ host: 'darwin', cwd: '/work' })).rejects.toThrow('Node unavailable');
    files.set('/custom/bin/node', 'node');
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{"platform":"darwin","electron":true}', ''));
    await expect(codexInvocation({ host: 'darwin', cwd: '/work' })).rejects.toThrow('not Electron');
  });
  it.each([{ host: 'windows', cwd: 'C:\\work' }, { host: 'wsl', distro: 'Ubuntu', cwd: '/work' }] as const)('refuses explicit $host on the wrong host without probing', async target => {
    await expect(codexInvocation(target)).rejects.toThrow('does not match');
    expect(execFile).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled();
  });
  it('executes a Windows codex.exe without cmd.exe or the terminal resume shim', async () => {
    windowsInstall();
    const invocation = await codexInvocation({ host: 'windows', cwd: 'C:\\work' });
    expect(invocation).toMatchObject({ file: 'C:\\codex\\codex.exe', args: ['app-server', '--listen', 'stdio://'], cliNode: 'C:\\node\\node.exe' });
    bindCodexSurface(invocation, 'surf-windows', 'windows');
    expect(invocation.env.WMUX_NODE).toBe('C:\\node\\node.exe');
    expect(invocation.args.join(' ')).not.toMatch(/wmux-codex|extension|resume|fresh-secret/);
    spawnNative(invocation);
    expect(spawn.mock.calls[0][2]).toMatchObject({ shell: false, detached: false });
  });
  it('resolves a recognized Windows npm shim to its actual entry and adjacent Node', async () => {
    windowsInstall(false); files.set('C:\\codex\\node.exe', 'node');
    const invocation = await codexInvocation({ host: 'windows', cwd: 'C:\\work' });
    expect(invocation.file).toBe('C:\\codex\\node.exe');
    expect(invocation.args).toEqual(['C:\\codex\\node_modules\\@openai\\codex\\bin\\codex.js', 'app-server', '--listen', 'stdio://']);
  });
  it('does not reparse unknown npm/terminal wrappers or fall through to later installs', async () => {
    windowsInstall(false);
    files.set('C:\\codex\\codex.cmd', '@node "%WMUX_CODEX_LAUNCHER%" %*');
    files.set('C:\\node\\codex.exe', 'MZ');
    await expect(codexInvocation({ host: 'windows', cwd: 'C:\\work' })).rejects.toThrow('npm shim');
    expect(spawn).not.toHaveBeenCalled();
    files.set('C:\\codex\\codex.cmd', '@ECHO off\r\nSET dp0=%~dp0\r\nnode_modules/@openai/codex/../outside.js');
    files.set('C:\\codex\\node_modules\\@openai\\codex\\package.json', JSON.stringify({ name: '@openai/codex', bin: { codex: '../outside.js' } }));
    await expect(codexInvocation({ host: 'windows', cwd: 'C:\\work' })).rejects.toThrow('package bin');
  });
  it('requires Windows cwd and a user Node even for the binary CLI', async () => {
    windowsInstall(); files.delete('C:\\node\\node.exe');
    await expect(codexInvocation({ host: 'windows', cwd: 'C:\\work' })).rejects.toThrow('Node unavailable');
    for (const cwd of ['/work', '\\\\wsl$\\Ubuntu\\work']) await expect(codexInvocation({ host: 'windows', cwd })).rejects.toThrow('absolute Windows');
    files.set('C:\\node\\node.exe', 'node');
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{"platform":"win32","electron":true}', ''));
    await expect(codexInvocation({ host: 'windows', cwd: 'C:\\work' })).rejects.toThrow('not Electron');
  });
  it('keeps WSL selected distro/user, literal paths, authenticated CLI and group ownership', async () => {
    windowsInstall();
    const target = { host: 'wsl' as const, distro: 'Ubuntu-24.04', user: 'chosen', cwd: "/home/chosen/Space é/'$(touch BAD)\\x " };
    const invocation = await codexInvocation(target);
    bindCodexSurface(invocation, 'surf-wsl', 'wsl');
    expect(invocation.args.slice(0, 7)).toEqual(['-d', target.distro, '-u', 'chosen', '--exec', 'sh', '-c']);
    expect(invocation.args.at(-1)).not.toContain(target.cwd);
    expect(invocation.env).toMatchObject({ WMUX_NATIVE_CODEX: 'surf-wsl', WMUX_NATIVE_TOKEN: 'fresh-secret', WMUX_NATIVE_PIPE: 'authenticated-pipe' });
    expect(invocation.env.WSLENV).toContain('WMUX_NATIVE_CLI/up:WMUX_NATIVE_BIN/up');
    expect(invocation.args.join(' ')).not.toMatch(/fresh-secret|wmux-codex|--extension/);
    const command = decode(invocation.args.at(-1)!);
    expect(command).toContain('cd -- "$1"');
    expect(command).toContain('getent passwd');
    expect(command).toContain('surface=${WMUX_NATIVE_CODEX-}');
    expect(command).toContain('unset ELECTRON_RUN_AS_NODE');
    expect(command).toContain('WMUX_NODE="$node" PATH="$bin:$PATH"');
    expect(command).toContain('exec setsid --wait sh -c');
    expect(command).toContain('wmux-native-root:');
    expect(command.indexOf('wmux-native-root:')).toBeLessThan(command.indexOf('cd -- "$1"'));
    expect(command.indexOf('wmux-native-root:')).toBeLessThan(command.indexOf('command -v codex'));
    expect(command).toContain('kill -KILL "-$$"');
    expect(command).toContain('app-server --listen stdio://');
    expect(command).not.toContain('--mode rpc');
    expect(command).toContain('@openai/codex');
    expect(command).toContain('7f454c46');
    expect(command).toContain('process.versions.electron');
  });
  it('rejects unusable WSL identities before constructing a launcher', async () => {
    windowsInstall();
    for (const target of [
      { host: 'wsl' as const, distro: '-Ubuntu', cwd: '/work' },
      { host: 'wsl' as const, distro: 'Ubuntu', cwd: '/work', user: '-root' },
      { host: 'wsl' as const, distro: 'Ubuntu', cwd: 'relative' },
    ]) await expect(codexInvocation(target)).rejects.toThrow();
  });
  it('refuses binding without current instance authentication', async () => {
    macBinary(); const invocation = await codexInvocation({ host: 'darwin', cwd: '/work' });
    token.value = undefined;
    expect(() => bindCodexSurface(invocation, 'surf-denied', 'darwin')).toThrow('authenticated');
    expect(invocation.env.WMUX_SURFACE_ID).toBeUndefined();
  });
});

describe('provider-neutral lifecycle', () => {
  it('removes inherited identity and Electron transfer entries, without mutating its source', () => {
    const source = { WMUX: '1', wmux_secret: 'x', ELECTRON_RUN_AS_NODE: '1', WSLENV: 'LANG/u:WMUX_PIPE_TOKEN/u:ELECTRON_RUN_AS_NODE/u', EXTENSION: 'unchanged' };
    expect(nativeEnv(source)).toEqual({ WSLENV: 'LANG/u', EXTENSION: 'unchanged' });
    expect(source.WMUX).toBe('1');
  });
  it('accepts only generic tagged Linux ownership, not protocol or Pi diagnostics', () => {
    expect(parseNativeLinuxRoot('wmux-pi-native-root:{"pid":123,"startTime":"4"}')).toBeUndefined();
    expect(parseNativeLinuxRoot('{"pid":123,"startTime":"4"}')).toBeUndefined();
    expect(parseNativeLinuxRoot('wmux-native-root:{"pid":123,"startTime":"4"}')).toEqual({ pid: 123, startTime: '4' });
    for (const value of ['null', '{"pid":1,"startTime":"4"}', '{"pid":123,"startTime":"bad"}']) expect(() => parseNativeLinuxRoot('wmux-native-root:' + value)).toThrow();
  });
  it('cleans an owned Mac process group after leader exit and rejects foreign children', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const p = spawnNative({ file: '/codex', args: [], cwd: '/work', env: {} });
    Object.assign(p, { exitCode: 0 }); p.emit('close', 0);
    await forceNative(p, { host: 'darwin', cwd: '/work' });
    await forceNative(p, { host: 'darwin', cwd: '/work' });
    expect(kill).toHaveBeenCalledExactlyOnceWith(-123, 'SIGKILL');
    await expect(forceNative(child(), { host: 'darwin', cwd: '/work' })).rejects.toThrow('not owned');
  });
  it('cleans both the Windows wrapper and start-time-verified WSL group, on the selected user', async () => {
    windowsInstall(); const children: ChildProcessWithoutNullStreams[] = [];
    spawn.mockImplementation(() => { const p = child(); children.push(p); return p; });
    const stopping = forceNative(child(), { host: 'wsl', distro: 'Ubuntu', user: 'chosen', cwd: '/work' }, { pid: 456, startTime: '789' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[0][1].slice(0, 7)).toEqual(['-d', 'Ubuntu', '-u', 'chosen', '--exec', 'sh', '-c']);
    const command = decode(spawn.mock.calls[0][1].at(-1));
    expect(command).toContain('[ "${20}" = "$start" ]');
    expect(command).toContain('[ "$3" = "$pid" ] && [ "$4" = "$pid" ]');
    expect(command).toContain('kill -0 "-$pid"');
    expect(command).not.toMatch(/getent|--login/);
    expect(spawn.mock.calls[1][1]).toEqual(['/PID', '123', '/T', '/F']);
    children.forEach(p => p.emit('close', 0)); await stopping;
  });
  it('never treats a dead WSL wrapper with no root identity as proof of cleanup', async () => {
    const p = child(); Object.assign(p, { exitCode: 0 });
    await expect(forceNative(p, { host: 'wsl', distro: 'Ubuntu', cwd: '/work' })).rejects.toThrow('identity unavailable');
    expect(spawn).not.toHaveBeenCalled();
  });
});
