/**
 * Native Pi subprocess primitives, live-tested with Windows Pi 1.6.0 and Linux
 * Pi 1.6.1 (fish login shell). Pi stays user-installed; no Electron-as-Node.
 *
 * Shutdown MUST abort through RPC and await its response before stdin EOF.
 * Windows RPC `bash` is not the normal agent tool path: EOF alone orphaned its
 * child in live testing. The host owns RPC correlation and consumes stdout /
 * stderr through `close`; this module neither parses RPC nor destroys stdout.
 * Forced root/tree/group cleanup is bounded best effort, not containment of
 * deliberately backgrounded daemons or arbitrary extension-created processes.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs/promises';
import { promisify } from 'util';
import { isValidPiSessionFile } from './pi-resume';
import type { PiNativeTarget } from '../shared/pi-native-state';
import * as path from 'path';
import { isReservedEnvKey } from './surface-env';
import { posixRemoteCommand, loginShellNeutralCommand } from './ssh-command';
import { wslRemoteCommand } from './ssh-exec';
import { posixShellQuote } from './shell-quote';
import { system32, wslExecutable, wslSystemRoot } from './system32';

export interface PiNativeInvocation {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface PiNativeWslTarget {
  distro: string;
  /** Only supplied when the captured shell specification explicitly selects a user. */
  user?: string;
  cwd: string;
}

/** Never let a native child impersonate the parent terminal, including through WSLENV. */
export function piNativeEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (isReservedEnvKey(key) || key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    env[key] = key.toUpperCase() === 'WSLENV'
      ? value?.split(':').filter(entry => !isReservedEnvKey(entry.split('/')[0])).join(':')
      : value;
  }
  return env;
}

function checkString(value: string, label: string): void {
  if (!value || value.includes('\0')) throw new Error(`Invalid native Pi ${label}`);
}

function sessionArgs(sessionFile?: string): string[] {
  if (sessionFile === undefined) return [];
  checkString(sessionFile, 'session file');
  return ['--session', sessionFile];
}

/** Resolve only recognized npm shims, following their adjacent-node preference. */
export async function windowsPiInvocation(
  cwd: string,
  sessionFile?: string,
  source: NodeJS.ProcessEnv = process.env,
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
        if (await exists(node)) return { file: node, args: [entry, '--mode', 'rpc', ...sessionArgs(sessionFile)], cwd, env };
      }
      throw new Error('user Node unavailable');
    } catch (error) {
      throw new Error(`Unsupported Pi npm installation: ${(error as Error).message}`, { cause: error });
    }
  }
  throw new Error('User-installed Pi npm launcher not found on PATH');
}

// Executed by the Linux user's Node, never imported into wmux. Recognize npm's
// symlinked bin and require the package's own declared entry, not a layout guess.
const LINUX_RESOLVE = `const fs=require('fs'),p=require('path');
if(process.platform!=='linux')throw Error('Native WSL Pi requires Linux Node');
const bin=fs.realpathSync(process.argv[1]);let dir=p.dirname(bin),found=false;
while(dir!==p.dirname(dir)){const file=p.join(dir,'package.json');if(fs.existsSync(file)){const m=JSON.parse(fs.readFileSync(file,'utf8'));if(m.name==='@earendil-works/pi-coding-agent'){if(typeof m.bin?.pi!=='string'||p.isAbsolute(m.bin.pi)||fs.realpathSync(p.resolve(dir,m.bin.pi))!==bin||!bin.startsWith(dir+'/')||!bin.endsWith('.js'))throw Error('Unsupported Pi bin');found=true;break;}}dir=p.dirname(dir);}
if(!found||/[\\r\\n]/.test(bin))throw Error('Unsupported Pi launcher');process.stdout.write(bin);`;

// This short-lived Node observes its parent's identity before that same parent
// execs Pi. startTime survives exec and protects group cleanup from PID reuse.
const LINUX_IDENTITY = `const fs=require('fs'),pid=process.ppid,s=fs.readFileSync('/proc/'+pid+'/stat','utf8'),f=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/);process.stderr.write('wmux-pi-native-root:'+JSON.stringify({pid,startTime:f[19]})+'\\n');`;
const LINUX_EXEC = `node=$1; entry=$2; shift 2
"$node" -e ${posixShellQuote(LINUX_IDENTITY)} || exit 74
if [ "$#" -gt 0 ]; then
  [ "$1" = --session ] && [ "$#" -eq 2 ] && [ -f "$2" ] && [ -s "$2" ] || { echo 'Native Pi session missing, empty or not a regular file' >&2; exit 75; }
fi
exec "$node" "$entry" --mode rpc "$@"`;
const LINUX_LAUNCH = `set -eu
cd -- "$1"
shift
# Login profiles may have reintroduced pane identity; scrub again after login.
for key in $(env | cut -d= -f1); do
 case "$key" in [Ww][Mm][Uu][Xx]|[Ww][Mm][Uu][Xx]_*) unset "$key";; esac
done
unset ELECTRON_RUN_AS_NODE
oldIFS=$IFS; IFS=:; clean=
for item in \${WSLENV-}; do
 key=\${item%%/*}
 case "$key" in [Ww][Mm][Uu][Xx]|[Ww][Mm][Uu][Xx]_*) continue;; esac
 clean=\${clean:+$clean:}$item
done
IFS=$oldIFS; export WSLENV=$clean
node=$(command -v node) || { echo 'Linux Node unavailable' >&2; exit 72; }
pi=$(command -v pi) || { echo 'Linux Pi unavailable' >&2; exit 73; }
case "$node:$pi" in *'/mnt/'*|*'.exe'*|*'.cmd'*) echo 'Windows runtime is not native WSL Pi' >&2; exit 73;; esac
entry=$("$node" -e ${posixShellQuote(LINUX_RESOLVE)} "$pi") || exit 73
exec setsid --wait sh -c ${posixShellQuote(LINUX_EXEC)} sh "$node" "$entry" "$@"`;

/** Fixed shell code, encoded data, login PATH, and a final cwd after profiles. */
export function wslPiInvocation(
  target: PiNativeWslTarget,
  sessionFile?: string,
  source: NodeJS.ProcessEnv = process.env,
): PiNativeInvocation {
  checkString(target.distro, 'distro');
  if (target.user !== undefined) checkString(target.user, 'WSL user');
  if (!target.cwd.startsWith('/')) throw new Error('Native Pi needs an absolute Linux cwd');
  checkString(target.cwd, 'cwd');
  const command = loginShellNeutralCommand(posixRemoteCommand(LINUX_LAUNCH, [target.cwd, ...sessionArgs(sessionFile)]));
  const bootstrap = 'set -eu; shell=$(getent passwd "$(id -u)" | cut -d: -f7); test -x "$shell"; exec "$shell" -l -c "$1"';
  return {
    file: wslExecutable(source),
    args: ['-d', target.distro, ...(target.user === undefined ? [] : ['-u', target.user]), '--exec', 'sh', '-c', wslRemoteCommand(posixRemoteCommand(bootstrap, [command]))],
    cwd: wslSystemRoot(source), env: piNativeEnv(source),
  };
}

/** Shape checks are shared with terminal restore, but files are checked on their own host. */
export function validatePiNativeSession(target: PiNativeTarget, file: unknown): asserts file is string {
  if (!isValidPiSessionFile(file) || (target.host === 'wsl') !== file.startsWith('/')) throw new Error('Invalid native Pi session file');
}

/** Read-only bounded persistence proof, using the captured distro and user. */
export async function piNativeSessionExists(target: PiNativeTarget, file: string): Promise<boolean> {
  validatePiNativeSession(target, file);
  if (target.host === 'windows') {
    try { const stat = await fs.stat(file); return stat.isFile() && stat.size > 0; } catch { return false; }
  }
  const command = wslRemoteCommand(posixRemoteCommand('test -f "$1" && test -s "$1"', [file]));
  try {
    await promisify(execFile)(wslExecutable(), ['-d', target.distro, ...(target.user === undefined ? [] : ['-u', target.user]), '--exec', 'sh', '-c', command], { timeout: 5000, maxBuffer: 8192, windowsHide: true, cwd: wslSystemRoot() });
    return true;
  } catch { return false; }
}

/** All protocol pipes remain owned by the caller until close, not just exit. */
export function spawnPiNative(invocation: PiNativeInvocation): ChildProcessWithoutNullStreams {
  return spawn(invocation.file, invocation.args, { cwd: invocation.cwd, env: invocation.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
}

export interface PiNativeLinuxRoot { pid: number; startTime: string }

/** Only consume the launcher's tagged stderr line; stderr is never RPC. */
export function parsePiNativeLinuxRoot(line: string): PiNativeLinuxRoot | undefined {
  const prefix = 'wmux-pi-native-root:';
  if (!line.startsWith(prefix)) return undefined;
  const root = JSON.parse(line.slice(prefix.length));
  if (!Number.isSafeInteger(root.pid) || root.pid <= 1 || typeof root.startTime !== 'string' || !/^\d+$/.test(root.startTime)) throw new Error('Invalid native Pi Linux identity');
  return { pid: root.pid, startTime: root.startTime };
}

function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native Pi shutdown deadline')), ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Never accept an arbitrary Windows PID in place of the owned child handle. */
export async function forceWindowsPi(child: ChildProcessWithoutNullStreams, timeoutMs = 5000): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  await runCleanup(system32('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], undefined, timeoutMs);
}

/** Independent WSL call: killing the Windows wrapper alone does not stop Linux. */
export async function forceWslPi(target: PiNativeWslTarget, root: PiNativeLinuxRoot, source: NodeJS.ProcessEnv = process.env, timeoutMs = 5000): Promise<void> {
  parsePiNativeLinuxRoot('wmux-pi-native-root:' + JSON.stringify(root));
  const script = `if(process.platform!=='linux')throw Error('Native WSL cleanup requires Linux Node');const fs=require('fs'),pid=+process.argv[1];let s;try{s=fs.readFileSync('/proc/'+pid+'/stat','utf8')}catch(e){if(e.code==='ENOENT')process.exit(0);throw e}const f=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/);if(f[19]!==process.argv[2]||+f[2]!==pid||+f[3]!==pid)throw Error('Linux Pi identity changed');try{process.kill(-pid,'SIGKILL')}catch(e){if(e.code!=='ESRCH')throw e}`;
  // Use the same login environment to find Linux Node, including fish installations.
  const command = loginShellNeutralCommand(posixRemoteCommand('exec node -e "$1" "$2" "$3"', [script, String(root.pid), root.startTime]));
  const bootstrap = 'set -eu; shell=$(getent passwd "$(id -u)" | cut -d: -f7); exec "$shell" -l -c "$1"';
  await runCleanup(wslExecutable(source), ['-d', target.distro, ...(target.user === undefined ? [] : ['-u', target.user]), '--exec', 'sh', '-c', wslRemoteCommand(posixRemoteCommand(bootstrap, [command]))], piNativeEnv(source), timeoutMs);
}

async function runCleanup(file: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = 5000): Promise<void> {
  const child = spawn(file, args, { env, windowsHide: true, stdio: 'ignore', shell: false });
  await deadline(new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`Native Pi cleanup exited ${code}`)));
  }), timeoutMs).catch(error => { child.kill(); throw error; });
}

/**
 * abort must correlate RPC abort and resolve only on its successful response.
 * The host supplies the correct owned Windows tree / captured Linux group force
 * callback. A failed abort forces the live root, rather than requesting EOF and
 * losing its tree. After graceful close, the callback still verifies/cleans the
 * captured Linux root: wrapper exit alone is not proof of Linux exit. Each stop
 * calls cleanup once, and cleanup failures propagate without retrying it.
 * No stdin EOF until abort acknowledgement; no stdout cutoff.
 */
export async function stopPiNative(
  child: ChildProcessWithoutNullStreams,
  abort: () => Promise<void>,
  force: () => Promise<void>,
  timeoutMs = 5000,
): Promise<void> {
  if (child.stdout.destroyed && child.stderr.destroyed && (child.exitCode !== null || child.signalCode !== null)) {
    // A dead wsl.exe can still own a live Linux root; its identity, not this
    // Windows wrapper's exit, decides whether the force callback has work.
    await deadline(force(), timeoutMs);
    return;
  }
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  try {
    await deadline(abort(), timeoutMs);
    child.stdin.end();
    await deadline(closed, timeoutMs);
  } catch {
    await deadline(force(), timeoutMs);
    await deadline(closed, timeoutMs);
    return;
  }
  await deadline(force(), timeoutMs);
}
