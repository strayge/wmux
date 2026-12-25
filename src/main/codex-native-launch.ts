/**
 * One user-installed Codex app-server stdio child per native surface, checked
 * with Codex 0.180.0 on macOS (Windows/WSL launch paths are unit-tested only).
 * Native binaries (including Homebrew) and verified npm bins are executed directly;
 * terminal restore shims, shell wrappers and Pi extensions are never invoked.
 * Protocol initialization and graceful shutdown belong to codex-native-host.
 */
import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import type { NativeTarget } from '../shared/native-agent';
import {
  type NativeInvocation, nativeEnv, bindNativeSurface, wslNativeInvocation,
  nativeLinuxSupervisor, NATIVE_LINUX_SCRUB, nativeLinuxCliEnv,
} from './native-launch';
import { posixShellQuote } from './shell-quote';

const APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://'];
const PACKAGE = '@openai/codex';

async function fileExists(file: string, executable = false): Promise<boolean> {
  try {
    if (executable) await fs.access(file, 1);
    return (await fs.stat(file)).isFile();
  } catch { return false; }
}

/** A shebang alone never authorizes an arbitrary shell/npm wrapper. */
async function codexNpmEntry(entry: string, paths: typeof path.posix | typeof path.win32): Promise<string> {
  const actual = await fs.realpath(entry);
  let root = paths.dirname(actual);
  while (root !== paths.dirname(root)) {
    let text: string | undefined;
    try { text = await fs.readFile(paths.join(root, 'package.json'), 'utf8'); } catch { /* Not a package directory. */ }
    if (text !== undefined) {
      const metadata = JSON.parse(text);
      if (metadata.name === PACKAGE) {
        const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.codex;
        if (typeof bin !== 'string' || paths.isAbsolute(bin) || !actual.endsWith('.js')
          || !actual.startsWith(root + paths.sep) || await fs.realpath(paths.resolve(root, bin)) !== actual) throw new Error('Unsupported Codex npm bin');
        return actual;
      }
    }
    root = paths.dirname(root);
  }
  throw new Error('Unsupported Codex launcher; expected a native binary or npm installation');
}

/** The CLI shim needs actual user Node, not Electron even when Codex is a native binary. */
async function verifyNode(node: string, platform: 'darwin' | 'win32', cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const result = await promisify(execFile)(node, ['-p', 'JSON.stringify({platform:process.platform,electron:!!process.versions.electron})'], { cwd, env, timeout: 5000, maxBuffer: 8192, encoding: 'utf8' });
  const runtime = JSON.parse(result.stdout);
  if (runtime.platform !== platform || runtime.electron) throw new Error(`Native Codex requires user ${platform === 'darwin' ? 'macOS' : 'Windows'} Node, not Electron`);
}

async function windowsCodexInvocation(cwd: string, source: NodeJS.ProcessEnv): Promise<NativeInvocation> {
  if (!path.win32.isAbsolute(cwd) || path.win32.parse(cwd).root.length <= 1 || /^[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(cwd)) throw new Error('Native Codex needs an absolute Windows cwd');
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Native Codex directory does not exist');
  const env = nativeEnv(source);
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  const dirs = (key ? env[key] ?? '' : '').split(';').filter(dir => path.win32.isAbsolute(dir));
  for (const dir of dirs) {
    const binary = path.win32.join(dir, 'codex.exe');
    const shim = path.win32.join(dir, 'codex.cmd');
    const shellShim = path.win32.join(dir, 'codex');
    let entry: string | undefined;
    const native = await fileExists(binary);
    if (native) entry = binary;
    else {
      const launcher = await fileExists(shim) ? shim : await fileExists(shellShim) ? shellShim : undefined;
      if (!launcher) continue;
      const packageRoot = path.win32.join(dir, 'node_modules', '@openai', 'codex');
      try {
        const metadata = JSON.parse(await fs.readFile(path.win32.join(packageRoot, 'package.json'), 'utf8'));
        const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.codex;
        if (metadata.name !== PACKAGE || typeof bin !== 'string' || path.win32.isAbsolute(bin)) throw new Error('package metadata');
        entry = path.win32.resolve(packageRoot, bin);
        if (!entry.toLowerCase().startsWith(packageRoot.toLowerCase() + '\\') || !entry.endsWith('.js') || !await fileExists(entry)) throw new Error('package bin');
        const text = (await fs.readFile(launcher, 'utf8')).replaceAll('\\', '/');
        const npmShim = launcher === shim ? /^@ECHO off[\r\n]/i.test(text) && text.includes('SET dp0=%~dp0') : text.startsWith('#!/bin/sh') && text.includes('basedir=') && text.includes('exec ');
        if (!npmShim || !text.includes(`node_modules/@openai/codex/${bin.replaceAll('\\', '/')}`)) throw new Error('npm shim');
      } catch (error) {
        throw new Error(`Unsupported Codex npm installation: ${(error as Error).message}`, { cause: error });
      }
    }
    const nodes = [path.win32.join(dir, 'node.exe'), ...dirs.map(dir => path.win32.join(dir, 'node.exe'))];
    for (const node of nodes) {
      if (await fileExists(node)) {
        await verifyNode(node, 'win32', cwd, env);
        return { file: native ? entry : node, args: [...(native ? [] : [entry]), ...APP_SERVER_ARGS], cwd, env, cliNode: node };
      }
    }
    throw new Error('User Windows Node unavailable for the wmux CLI');
  }
  throw new Error('User-installed Codex launcher not found on PATH');
}

async function header(file: string): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(4);
    await handle.read(buffer, 0, 4, 0);
    return buffer;
  } finally { await handle.close(); }
}

async function darwinCodexInvocation(cwd: string, source: NodeJS.ProcessEnv): Promise<NativeInvocation> {
  if (!path.posix.isAbsolute(cwd) || cwd.startsWith('//')) throw new Error('Native Codex needs an absolute macOS cwd');
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Native Codex directory does not exist');
  const env = nativeEnv(source);
  const dirs = [...new Set([...(env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'])].filter(dir => path.posix.isAbsolute(dir));
  env.PATH = dirs.join(':');
  for (const dir of dirs) {
    const launcher = path.posix.join(dir, 'codex');
    if (!await fileExists(launcher, true)) continue;
    const actual = await fs.realpath(launcher);
    const magic = (await header(actual)).toString('hex');
    const native = ['cffaedfe', 'feedfacf', 'cefaedfe', 'feedface', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic);
    const entry = native ? actual : await codexNpmEntry(actual, path.posix);
    for (const dir of dirs) {
      const candidate = path.posix.join(dir, 'node');
      if (!await fileExists(candidate, true)) continue;
      const node = await fs.realpath(candidate);
      await verifyNode(node, 'darwin', cwd, env);
      return { file: native ? entry : node, args: [...(native ? [] : [entry]), ...APP_SERVER_ARGS], cwd, env, cliNode: node };
    }
    throw new Error('User macOS Node unavailable for the wmux CLI');
  }
  throw new Error('User-installed Codex launcher not found on PATH');
}

// Linux Node validates the user's installed binary/npm bin, not a layout guess.
const LINUX_RESOLVE = `const fs=require('fs'),p=require('path');
if(process.platform!=='linux'||process.versions.electron)throw Error('Native WSL Codex requires Linux Node');
const bin=fs.realpathSync(process.argv[1]);
if(!p.isAbsolute(bin)||/[\\r\\n]/.test(bin)||bin.startsWith('/mnt/')||/\\.(exe|cmd)$/i.test(bin))throw Error('Codex is not native Linux');
const fd=fs.openSync(bin,'r'),magic=Buffer.alloc(4);try{fs.readSync(fd,magic,0,4,0);}finally{fs.closeSync(fd);}
if(magic.toString('hex')==='7f454c46'){process.stdout.write('native:'+bin);process.exit(0);}
let dir=p.dirname(bin),found=false;
while(dir!==p.dirname(dir)){const file=p.join(dir,'package.json');if(fs.existsSync(file)){const m=JSON.parse(fs.readFileSync(file,'utf8'));if(m.name==='@openai/codex'){const entry=typeof m.bin==='string'?m.bin:m.bin?.codex;if(typeof entry!=='string'||p.isAbsolute(entry)||fs.realpathSync(p.resolve(dir,entry))!==bin||!bin.startsWith(dir+'/')||!bin.endsWith('.js'))throw Error('Unsupported Codex bin');found=true;break;}}dir=p.dirname(dir);}
if(!found)throw Error('Unsupported Codex launcher');process.stdout.write('node:'+bin);`;
// Capture the group before discovery: a missing CLI or folder must still be safely retryable.
const LINUX_EXEC = nativeLinuxSupervisor(`set -eu
unset CDPATH
cd -- "$1"
shift
surface=\${WMUX_NATIVE_CODEX-}; pipe=\${WMUX_NATIVE_PIPE-}; token=\${WMUX_NATIVE_TOKEN-}
cli=\${WMUX_NATIVE_CLI-}; bin=\${WMUX_NATIVE_BIN-}
${NATIVE_LINUX_SCRUB}
node=$(command -v node) || { echo 'Linux Node unavailable for the wmux CLI' >&2; exit 72; }
codex=$(command -v codex) || { echo 'Linux Codex unavailable' >&2; exit 73; }
case "$node:$codex" in *'/mnt/'*|*'.exe'*|*'.cmd'*) echo 'Windows runtime is not native WSL Codex' >&2; exit 73;; esac
resolved=$("$node" -e ${posixShellQuote(LINUX_RESOLVE)} "$codex") || exit 73
kind=\${resolved%%:*}; entry=\${resolved#*:}
if [ -n "$surface" ]; then
  ${nativeLinuxCliEnv('codex')}
fi
if [ "$kind" = native ]; then "$entry" app-server --listen stdio://; else "$node" "$entry" app-server --listen stdio://; fi`);
const LINUX_LAUNCH = `exec setsid --wait sh -c ${posixShellQuote(LINUX_EXEC)} sh "$@"`;

/** Explicit hosts never fall back to another runtime or reinterpret a cwd. */
export async function codexInvocation(target: NativeTarget): Promise<NativeInvocation> {
  if (!target || typeof target.cwd !== 'string' || !target.cwd || /[\0\r\n]/.test(target.cwd)) throw new Error('Invalid native Codex target');
  if (target.host === 'darwin' && process.platform === 'darwin') return darwinCodexInvocation(target.cwd, process.env);
  if (target.host === 'windows' && process.platform === 'win32') return windowsCodexInvocation(target.cwd, process.env);
  if (target.host === 'wsl' && process.platform === 'win32') return wslNativeInvocation(target, LINUX_LAUNCH);
  throw new Error('Native Codex target does not match this host');
}

/** Native Codex gets CLI capability only, never Pi extensions or terminal restore args. */
export function bindCodexSurface(invocation: NativeInvocation, id: string, host: NativeTarget['host']): NativeInvocation {
  if (host !== 'wsl' && !invocation.cliNode) throw new Error('Native Codex needs user Node for the wmux CLI');
  return bindNativeSurface(invocation, id, host, 'codex');
}
