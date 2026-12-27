/**
 * Native Pi subprocess primitives, live-tested with Windows Pi 1.6.0 and Linux
 * Pi 1.6.1 (fish login shell); launch-only ask discovery checked with macOS
 * Pi 1.10.0. Pi stays user-installed; no Electron-as-Node.
 *
 * Shutdown MUST abort through RPC and await its response before stdin EOF.
 * Windows RPC `bash` is not the normal agent tool path: EOF alone orphaned its
 * child in live testing. The host owns RPC correlation and consumes stdout /
 * stderr through `close`; this module neither parses RPC nor destroys stdout.
 * Forced root/tree/group cleanup is bounded best effort, not containment of
 * deliberately backgrounded daemons or arbitrary extension-created processes.
 */
import { execFile, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs/promises';
import { promisify } from 'util';
import { isValidPiSessionFile, piSessionsDir } from './pi-resume';
import type { PiNativeTarget } from '../shared/pi-native-state';
import * as path from 'path';
import { posixRemoteCommand } from './ssh-command';
import { wslRemoteCommand } from './ssh-exec';
import { posixShellQuote } from './shell-quote';
import { wslExecutable, wslSystemRoot } from './system32';
import { agentPreferences } from './agent-preferences';
import { piPaneExtensionPath } from './pi-pane-integration';
import { getInstructionsPath } from './agent-instructions';

import {
  type NativeInvocation, type NativeWslTarget, type NativeLinuxRoot,
  nativeEnv as piNativeEnv, bindNativeSurface, wslNativeInvocation,
  NATIVE_LINUX_SCRUB, nativeLinuxCliEnv, nativeLinuxSupervisor, parseNativeLinuxRoot,
  forceDarwinNative, forceWindowsNative, forceWslNative, stopNative,
} from './native-launch';

export type PiNativeInvocation = NativeInvocation;
export type PiNativeWslTarget = NativeWslTarget;
export type PiNativeLinuxRoot = NativeLinuxRoot;
export { piNativeEnv };
export { spawnNative as spawnPiNative } from './native-launch';

/** Existing Pi callers retain provider-specific diagnostics at this compatibility boundary. */
function piLaunchError(error: unknown): never {
  if (error instanceof Error) error.message = error.message.replaceAll('Native agent', 'Native Pi').replaceAll('native agent', 'native Pi');
  throw error;
}

export function forceDarwinPi(child: ChildProcessWithoutNullStreams): Promise<void> {
  return forceDarwinNative(child).catch(piLaunchError);
}

export function forceWindowsPi(child: ChildProcessWithoutNullStreams, timeoutMs = 5000): Promise<void> {
  return forceWindowsNative(child, timeoutMs).catch(piLaunchError);
}

export function forceWslPi(target: PiNativeWslTarget, root: PiNativeLinuxRoot, source: NodeJS.ProcessEnv = process.env, timeoutMs = 5000): Promise<void> {
  return forceWslNative(target, root, source, timeoutMs).catch(piLaunchError);
}

export function stopPiNative(child: ChildProcessWithoutNullStreams, abort: () => Promise<void>, force: () => Promise<void>, timeoutMs = 5000): Promise<void> {
  return stopNative(child, abort, force, timeoutMs).catch(piLaunchError);
}

/** The native tool is bundled, never copied into Pi's auto-discovered directories. */
function nativeAskExtensionPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) return path.join(process.resourcesPath, 'pi-extension', 'wmux-ask.js');
  } catch { /* Not running in Electron. */ }
  return path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js');
}

/** Bind only after ownership checks and discovery. Never put the pipe token in argv. */
export function bindPiSurface(invocation: PiNativeInvocation, id: string, host: PiNativeTarget['host']): PiNativeInvocation {
  try { bindNativeSurface(invocation, id, host, 'pi'); }
  catch (error) { piLaunchError(error); }
  const env = invocation.env;
  const instructions = agentPreferences().piInstructions;
  if (host === 'wsl') {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'WSLENV') ?? 'WSLENV';
    env[key] += ':WMUX_NATIVE_ASK/up:WMUX_NATIVE_SUBAGENTS/u:WMUX_NATIVE_STEER/u';
    if (env.WMUX_NATIVE_BTW) env[key] += ':WMUX_NATIVE_BTW/u:WMUX_BTW_MODEL/u:WMUX_BTW_EFFORT/u';
    env.WMUX_NATIVE_ASK = nativeAskExtensionPath();
    if (instructions) {
      env[key] += ':WMUX_NATIVE_INTEGRATION/up:WMUX_NATIVE_REFERENCE/up';
      Object.assign(env, { WMUX_NATIVE_INTEGRATION: piPaneExtensionPath(), WMUX_NATIVE_REFERENCE: getInstructionsPath() });
    }
  } else {
    if (env.WMUX_NATIVE_BTW) invocation.args.push('--no-session', '--model', env.WMUX_BTW_MODEL!, '--thinking', env.WMUX_BTW_EFFORT!);
    invocation.args.push('--extension', nativeAskExtensionPath());
    if (instructions) {
      Object.assign(env, { WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_STATUS: '0', WMUX_PI_REFERENCE: getInstructionsPath() });
      invocation.args.push('--extension', piPaneExtensionPath());
    }
  }
  return invocation;
}

function checkString(value: string, label: string): void {
  if (!value || value.includes('\0')) throw new Error(`Invalid native Pi ${label}`);
}

function sessionArgs(sessionFile?: string, fork = false): string[] {
  if (sessionFile === undefined) return [];
  checkString(sessionFile, 'session file');
  return [fork ? '--fork' : '--session', sessionFile];
}

/** Resolve only recognized npm shims, following their adjacent-node preference. */
export async function windowsPiInvocation(
  cwd: string,
  sessionFile?: string,
  source: NodeJS.ProcessEnv = process.env,
  fork = false,
): Promise<PiNativeInvocation> {
  if (!path.win32.isAbsolute(cwd)) throw new Error('Native Pi needs an absolute Windows cwd');
  checkString(cwd, 'cwd');
  const env = piNativeEnv(source);
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  const dirs = (key ? env[key] ?? '' : '').split(';').filter(p => path.win32.isAbsolute(p));
  const exists = async (file: string): Promise<boolean> => {
    try { return (await fs.stat(file)).isFile(); } catch { return false; }
  };
  for (const dir of dirs) {
    // An executable/custom wrapper earlier on PATH must not be silently skipped.
    if (await exists(path.win32.join(dir, 'pi.exe'))) throw new Error('Unsupported Pi executable; expected an npm installation');
    const shim = path.win32.join(dir, 'pi.cmd');
    const shellShim = path.win32.join(dir, 'pi');
    const launcher = await exists(shim) ? shim : await exists(shellShim) ? shellShim : undefined;
    if (!launcher) continue;
    const packageRoot = path.win32.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent');
    try {
      const metadata = JSON.parse(await fs.readFile(path.win32.join(packageRoot, 'package.json'), 'utf8'));
      const bin = metadata.bin?.pi;
      if (metadata.name !== '@earendil-works/pi-coding-agent' || typeof bin !== 'string' || path.win32.isAbsolute(bin)) throw new Error('package metadata');
      const entry = path.win32.resolve(packageRoot, bin);
      if (!entry.toLowerCase().startsWith(packageRoot.toLowerCase() + '\\') || !entry.endsWith('.js') || !await exists(entry)) throw new Error('package bin');
      const text = (await fs.readFile(launcher, 'utf8')).replaceAll('\\', '/');
      const npmShim = launcher === shim ? /^@ECHO off[\r\n]/i.test(text) && text.includes('SET dp0=%~dp0') : text.startsWith('#!/bin/sh') && text.includes('basedir=') && text.includes('exec ');
      if (!npmShim || !text.includes(`node_modules/@earendil-works/pi-coding-agent/${bin.replaceAll('\\', '/')}`)) throw new Error('npm shim');
      const nodes = [path.win32.join(dir, 'node.exe'), ...dirs.map(p => path.win32.join(p, 'node.exe'))];
      for (const node of nodes) {
        if (await exists(node)) return { file: node, args: [entry, '--mode', 'rpc', ...sessionArgs(sessionFile, fork)], cwd, env };
      }
      throw new Error('user Node unavailable');
    } catch (error) {
      throw new Error(`Unsupported Pi npm installation: ${(error as Error).message}`, { cause: error });
    }
  }
  throw new Error('User-installed Pi npm launcher not found on PATH');
}

/** Resolve npm's actual bin and a user Node without running a shell or Electron. */
export async function darwinPiInvocation(
  cwd: string,
  sessionFile?: string,
  source: NodeJS.ProcessEnv = process.env,
  fork = false,
): Promise<PiNativeInvocation> {
  checkString(cwd, 'cwd');
  if (!path.posix.isAbsolute(cwd) || cwd.startsWith('//')) throw new Error('Native Pi needs an absolute macOS cwd');
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Native Pi directory does not exist');
  if (sessionFile !== undefined && !await piNativeSessionExists({ host: 'darwin', cwd }, sessionFile)) throw new Error('Native Pi session missing, empty or not a regular file');
  const env = piNativeEnv(source);
  const dirs = [...new Set([...(env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'])]
    .filter(dir => path.posix.isAbsolute(dir));
  env.PATH = dirs.join(':');
  const executable = async (file: string): Promise<boolean> => {
    try { await fs.access(file, 1); return (await fs.stat(file)).isFile(); } catch { return false; }
  };
  let entry: string | undefined;
  for (const dir of dirs) {
    const launcher = path.posix.join(dir, 'pi');
    if (!await executable(launcher)) continue;
    entry = await fs.realpath(launcher);
    let root = path.posix.dirname(entry);
    let found = false;
    while (root !== path.posix.dirname(root)) {
      let text: string | undefined;
      try { text = await fs.readFile(path.posix.join(root, 'package.json'), 'utf8'); } catch { /* Not a package directory. */ }
      if (text !== undefined) {
        const metadata = JSON.parse(text);
        if (metadata.name === '@earendil-works/pi-coding-agent') {
          const bin = metadata.bin?.pi;
          if (typeof bin !== 'string' || path.posix.isAbsolute(bin)
            || !entry.startsWith(root + '/') || !entry.endsWith('.js')
            || await fs.realpath(path.posix.resolve(root, bin)) !== entry) throw new Error('Unsupported Pi npm bin');
          found = true;
          break;
        }
      }
      root = path.posix.dirname(root);
    }
    if (!found) throw new Error('Unsupported Pi npm installation');
    break;
  }
  if (!entry) throw new Error('User-installed Pi npm launcher not found on PATH');
  for (const dir of dirs) {
    const candidate = path.posix.join(dir, 'node');
    if (!await executable(candidate)) continue;
    const node = await fs.realpath(candidate);
    const result = await promisify(execFile)(node, ['-p', 'JSON.stringify({platform:process.platform,electron:!!process.versions.electron})'],
      { cwd, env, timeout: 5000, maxBuffer: 8192, encoding: 'utf8' });
    const runtime = JSON.parse(result.stdout);
    if (runtime.platform !== 'darwin' || runtime.electron) throw new Error('Native Pi requires user macOS Node, not Electron');
    return { file: node, args: [entry, '--mode', 'rpc', ...sessionArgs(sessionFile, fork)], cwd, env };
  }
  throw new Error('User macOS Node unavailable');
}

// Executed by the Linux user's Node, never imported into wmux. Recognize npm's
// symlinked bin and require the package's own declared entry, not a layout guess.
const LINUX_RESOLVE = `const fs=require('fs'),p=require('path');
if(process.platform!=='linux')throw Error('Native WSL Pi requires Linux Node');
const bin=fs.realpathSync(process.argv[1]);let dir=p.dirname(bin),found=false;
while(dir!==p.dirname(dir)){const file=p.join(dir,'package.json');if(fs.existsSync(file)){const m=JSON.parse(fs.readFileSync(file,'utf8'));if(m.name==='@earendil-works/pi-coding-agent'){if(typeof m.bin?.pi!=='string'||p.isAbsolute(m.bin.pi)||fs.realpathSync(p.resolve(dir,m.bin.pi))!==bin||!bin.startsWith(dir+'/')||!bin.endsWith('.js'))throw Error('Unsupported Pi bin');found=true;break;}}dir=p.dirname(dir);}
if(!found||/[\\r\\n]/.test(bin))throw Error('Unsupported Pi launcher');process.stdout.write(bin);`;

// Capture ownership before cwd/discovery failures so cleanup can prove a Retry safe.
const LINUX_EXEC = nativeLinuxSupervisor(`set -eu
unset CDPATH
cd -- "$1"
shift
surface=\${WMUX_NATIVE_PI-}; pipe=\${WMUX_NATIVE_PIPE-}; token=\${WMUX_NATIVE_TOKEN-}
cli=\${WMUX_NATIVE_CLI-}; bin=\${WMUX_NATIVE_BIN-}; ask=\${WMUX_NATIVE_ASK-}
integration=\${WMUX_NATIVE_INTEGRATION-}; reference=\${WMUX_NATIVE_REFERENCE-}
subagents=\${WMUX_NATIVE_SUBAGENTS-}; steer=\${WMUX_NATIVE_STEER-}
btw=\${WMUX_NATIVE_BTW-}; model=\${WMUX_BTW_MODEL-}; effort=\${WMUX_BTW_EFFORT-}
# Login profiles may have reintroduced pane identity; scrub again after login.
${NATIVE_LINUX_SCRUB}
node=$(command -v node) || { echo 'Linux Node unavailable' >&2; exit 72; }
pi=$(command -v pi) || { echo 'Linux Pi unavailable' >&2; exit 73; }
case "$node:$pi" in *'/mnt/'*|*'.exe'*|*'.cmd'*) echo 'Windows runtime is not native WSL Pi' >&2; exit 73;; esac
entry=$("$node" -e ${posixShellQuote(LINUX_RESOLVE)} "$pi") || exit 73
if [ -n "$surface" ]; then
  case "$ask" in /*) ;; *) echo 'Native Pi ask extension needs an absolute Linux path' >&2; exit 76;; esac
  ${nativeLinuxCliEnv('pi')}
  export WMUX_NATIVE_SUBAGENTS="$subagents" WMUX_NATIVE_STEER="$steer"
  if [ -n "$integration" ]; then
    case "$integration:$reference" in /*:/*) ;; *) exit 76;; esac
    export WMUX_PI_INSTRUCTIONS=1 WMUX_PI_STATUS=0 WMUX_PI_REFERENCE="$reference"
  fi
fi
if [ "$#" -gt 0 ]; then
  { [ "$1" = --session ] || [ "$1" = --fork ]; } && [ "$#" -eq 2 ] && [ -f "$2" ] && [ -s "$2" ] || { echo 'Native Pi session missing, empty or not a regular file' >&2; exit 75; }
fi
if [ -n "$btw" ]; then
  test -n "$surface" && test "$#" -eq 0 && test -n "$model" && test -n "$effort" || exit 76
  export WMUX_NATIVE_BTW="$btw"
  set -- --no-session --model "$model" --thinking "$effort"
fi
if [ -n "$ask" ]; then set -- --extension "$ask" "$@"; fi
if [ -n "$integration" ]; then set -- --extension "$integration" "$@"; fi
"$node" "$entry" --mode rpc "$@"`, 'wmux-pi-native-root:');
const LINUX_LAUNCH = `exec setsid --wait sh -c ${posixShellQuote(LINUX_EXEC)} sh "$@"`;

/** Fixed shell code, encoded data, login PATH, and a final cwd after profiles. */
export function wslPiInvocation(
  target: PiNativeWslTarget,
  sessionFile?: string,
  source: NodeJS.ProcessEnv = process.env,
  fork = false,
): PiNativeInvocation {
  checkString(target.distro, 'distro');
  if (target.user !== undefined) checkString(target.user, 'WSL user');
  if (!target.cwd.startsWith('/')) throw new Error('Native Pi needs an absolute Linux cwd');
  checkString(target.cwd, 'cwd');
  try { return wslNativeInvocation(target, LINUX_LAUNCH, sessionArgs(sessionFile, fork), source); }
  catch (error) { return piLaunchError(error); }
}

/** Shape checks are shared with terminal restore, but files are checked on their own host. */
export function validatePiNativeSession(target: PiNativeTarget, file: unknown): asserts file is string {
  if (!isValidPiSessionFile(file, piSessionsDir(undefined, 'win32'), 'win32')
    || (target.host !== 'windows') !== file.startsWith('/')) throw new Error('Invalid native Pi session file');
}

/** Read-only bounded persistence proof, using the captured distro and user. */
export async function piNativeSessionExists(target: PiNativeTarget, file: string): Promise<boolean> {
  validatePiNativeSession(target, file);
  if (target.host === 'darwin') return isValidPiSessionFile(file, piSessionsDir(undefined, 'darwin'), 'darwin');
  if (target.host === 'windows') {
    try { const stat = await fs.stat(file); return stat.isFile() && stat.size > 0; } catch { return false; }
  }
  const command = wslRemoteCommand(posixRemoteCommand('test -f "$1" && test -s "$1"', [file]));
  try {
    await promisify(execFile)(wslExecutable(), ['-d', target.distro, ...(target.user === undefined ? [] : ['-u', target.user]), '--exec', 'sh', '-c', command], { timeout: 5000, maxBuffer: 8192, windowsHide: true, cwd: wslSystemRoot() });
    return true;
  } catch { return false; }
}

/** Preserve Pi's tagged stderr identity without mixing it with provider wire messages. */
export function parsePiNativeLinuxRoot(line: string): PiNativeLinuxRoot | undefined {
  const prefix = 'wmux-pi-native-root:';
  if (!line.startsWith(prefix)) return undefined;
  try { return parseNativeLinuxRoot('wmux-native-root:' + line.slice(prefix.length)); }
  catch (error) { return piLaunchError(error); }
}
