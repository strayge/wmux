/**
 * Provider-neutral native child ownership. Protocol shutdown belongs to the host;
 * these helpers never parse RPC, close stdout early or execute a captured shell.
 * Forced cleanup is bounded best effort, not containment of escaped daemons.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import type { NativeAgent, NativeTarget } from '../shared/native-agent';
import { isReservedEnvKey } from './surface-env';
import { getCliBinPath, getCliPath } from './cli-paths';
import { getPipePath, readPipeToken } from '../shared/instance';
import { posixRemoteCommand, loginShellNeutralCommand } from './ssh-command';
import { wslRemoteCommand } from './ssh-exec';
import { system32, wslExecutable, wslSystemRoot } from './system32';
import { isWslDistroName } from '../shared/wsl-distro';

const nativeSurfaceKeys: Record<NativeAgent, string> = { pi: 'WMUX_NATIVE_PI', codex: 'WMUX_NATIVE_CODEX' };

export interface NativeInvocation {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Binary providers still need user Node for the authenticated wmux CLI. */
  cliNode?: string;
}
export interface NativeLinuxRoot { pid: number; startTime: string }
export type NativeWslTarget = Omit<Extract<NativeTarget, { host: 'wsl' }>, 'host'>;

/** Never let a native child impersonate the parent terminal, including through WSLENV. */
export function nativeEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (isReservedEnvKey(key) || key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    env[key] = key.toUpperCase() === 'WSLENV'
      ? value?.split(':').filter(entry => !isReservedEnvKey(entry.split('/')[0]) && entry.split('/')[0].toUpperCase() !== 'ELECTRON_RUN_AS_NODE').join(':')
      : value;
  }
  return env;
}

/** Bind fresh instance credentials only after main has established surface ownership. */
export function bindNativeSurface(invocation: NativeInvocation, id: string, host: NativeTarget['host'], provider: NativeAgent): NativeInvocation {
  const env = invocation.env;
  const bin = getCliBinPath();
  const token = readPipeToken();
  if (!token) throw new Error('Native agent needs an authenticated wmux instance');
  const surfaceKey = nativeSurfaceKeys[provider];
  if (host === 'wsl') {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'WSLENV') ?? 'WSLENV';
    env[key] = [env[key], `${surfaceKey}/u:WMUX_NATIVE_PIPE/u:WMUX_NATIVE_TOKEN/u:WMUX_NATIVE_CLI/up:WMUX_NATIVE_BIN/up`].filter(Boolean).join(':');
    Object.assign(env, { [surfaceKey]: id, WMUX_NATIVE_PIPE: getPipePath(), WMUX_NATIVE_TOKEN: token, WMUX_NATIVE_CLI: getCliPath(), WMUX_NATIVE_BIN: bin });
  } else {
    const key = host === 'windows' ? Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
    env[key] = [bin, env[key]].filter(Boolean).join(host === 'windows' ? ';' : ':');
    Object.assign(env, {
      WMUX: '1', [surfaceKey]: id, WMUX_SURFACE_ID: id, WMUX_PIPE: getPipePath(), WMUX_PIPE_TOKEN: token,
      WMUX_NODE: invocation.cliNode ?? invocation.file, WMUX_CLI: getCliPath(), WMUX_CLI_BIN: bin,
    });
  }
  return invocation;
}

/** Login profiles are untrusted identity sources; restore only the launch's private copy. */
export const NATIVE_LINUX_SCRUB = `for key in $(env | cut -d= -f1); do
 case "$key" in [Ww][Mm][Uu][Xx]|[Ww][Mm][Uu][Xx]_*) unset "$key";; esac
done
unset ELECTRON_RUN_AS_NODE
oldIFS=$IFS; IFS=:; clean=
for item in \${WSLENV-}; do
 key=\${item%%/*}
 case "$key" in [Ww][Mm][Uu][Xx]|[Ww][Mm][Uu][Xx]_*|[Ee][Ll][Ee][Cc][Tt][Rr][Oo][Nn]_[Rr][Uu][Nn]_[Aa][Ss]_[Nn][Oo][Dd][Ee]) continue;; esac
 clean=\${clean:+$clean:}$item
done
IFS=$oldIFS; export WSLENV=$clean`;

/** The Linux CLI uses Linux Node and the WSL-translated bundled CLI/bin paths. */
export function nativeLinuxCliEnv(provider: NativeAgent): string {
  const key = nativeSurfaceKeys[provider];
  return `test -n "$token" && test -n "$pipe" && test -n "$cli" && test -n "$bin" || exit 76
  export WMUX=1 WMUX_SURFACE_ID="$surface" ${key}="$surface" WMUX_PIPE="$pipe" WMUX_PIPE_TOKEN="$token"
  export WMUX_CLI="$cli" WMUX_CLI_BIN="$bin" WMUX_NODE="$node" PATH="$bin:$PATH"`;
}

/** Keep the session leader alive until its child exits, retaining group ownership. */
export function nativeLinuxSupervisor(command: string, prefix = 'wmux-native-root:'): string {
  return `identity=$(cat /proc/$$/stat) || exit 74
start=$(set -f; set -- \${identity##*) }; [ "$3" = "$$" ] && [ "$4" = "$$" ] && printf %s "\${20}") || exit 74
printf '${prefix}{"pid":%s,"startTime":"%s"}\\n' "$$" "$start" >&2
trap 'kill -KILL "-$$"' EXIT
${command}`;
}

/** Fixed shell code, encoded data, login PATH and a final checked cwd after profiles. */
export function wslNativeInvocation(target: NativeWslTarget, script: string, args: string[] = [], source: NodeJS.ProcessEnv = process.env): NativeInvocation {
  if (!isWslDistroName(target.distro) || target.user !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/.test(target.user)) throw new Error('Invalid native agent WSL identity');
  if (!target.cwd.startsWith('/') || target.cwd.startsWith('//') || /[\0\r\n]/.test(target.cwd)) throw new Error('Native agent needs an absolute Linux cwd');
  const command = loginShellNeutralCommand(posixRemoteCommand(script, [target.cwd, ...args]));
  const bootstrap = 'set -eu; shell=$(getent passwd "$(id -u)" | cut -d: -f7); test -x "$shell"; exec "$shell" -l -c "$1"';
  return {
    file: wslExecutable(source),
    args: ['-d', target.distro, ...(target.user === undefined ? [] : ['-u', target.user]), '--exec', 'sh', '-c', wslRemoteCommand(posixRemoteCommand(bootstrap, [command]))],
    cwd: wslSystemRoot(source), env: nativeEnv(source),
  };
}

const darwinGroups = new WeakMap<ChildProcessWithoutNullStreams, number>();
const closedChildren = new WeakSet<ChildProcessWithoutNullStreams>();

/** All protocol pipes remain owned by the caller until close, not just exit. */
export function spawnNative(invocation: NativeInvocation): ChildProcessWithoutNullStreams {
  const detached = process.platform === 'darwin';
  const child = spawn(invocation.file, invocation.args, { cwd: invocation.cwd, env: invocation.env, windowsHide: true, shell: false, detached, stdio: ['pipe', 'pipe', 'pipe'] });
  if (detached) darwinGroups.set(child, child.pid && child.pid > 1 ? child.pid : 0);
  child.once('close', () => closedChildren.add(child));
  return child;
}

/** A detached group's descendants can outlive its leader; never accept an arbitrary PID. */
export async function forceDarwinNative(child: ChildProcessWithoutNullStreams): Promise<void> {
  const group = darwinGroups.get(child);
  if (group === undefined) throw new Error('Native agent macOS process group is not owned');
  if (group === 0) return;
  try { process.kill(-group, 'SIGKILL'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  darwinGroups.set(child, 0);
}

/** Only consume the launcher's tagged stderr line; stderr is never RPC. */
export function parseNativeLinuxRoot(line: string): NativeLinuxRoot | undefined {
  const prefix = 'wmux-native-root:';
  if (!line.startsWith(prefix)) return undefined;
  const root = JSON.parse(line.slice(prefix.length));
  if (!root || !Number.isSafeInteger(root.pid) || root.pid <= 1 || typeof root.startTime !== 'string' || !/^\d+$/.test(root.startTime)) throw new Error('Invalid native agent Linux identity');
  return { pid: root.pid, startTime: root.startTime };
}

function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native agent shutdown deadline')), ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Never accept an arbitrary Windows PID in place of the owned child handle. */
export async function forceWindowsNative(child: ChildProcessWithoutNullStreams, timeoutMs = 5000): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  await runCleanup(system32('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], undefined, timeoutMs);
}

/** A dead Windows wrapper does not prove that the Linux group has stopped. */
export async function forceWslNative(target: NativeWslTarget, root: NativeLinuxRoot, source: NodeJS.ProcessEnv = process.env, timeoutMs = 5000): Promise<void> {
  parseNativeLinuxRoot('wmux-native-root:' + JSON.stringify(root));
  const script = `set -eu; set -f
pid=$1; start=$2
if [ ! -e "/proc/$pid/stat" ]; then
  if kill -0 "-$pid" 2>/dev/null; then exit 77; fi
  exit 0
fi
identity=$(cat "/proc/$pid/stat")
set -- \${identity##*) }
[ "$3" = "$pid" ] && [ "$4" = "$pid" ] && [ "\${20}" = "$start" ] || exit 78
kill -KILL "-$pid"`;
  const command = wslRemoteCommand(posixRemoteCommand(script, [String(root.pid), root.startTime]));
  await runCleanup(wslExecutable(source), ['-d', target.distro, ...(target.user === undefined ? [] : ['-u', target.user]), '--exec', 'sh', '-c', command], nativeEnv(source), timeoutMs);
}

async function runCleanup(file: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = 5000): Promise<void> {
  const child = spawn(file, args, { env, windowsHide: true, stdio: 'ignore', shell: false });
  await deadline(new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`Native agent cleanup exited ${code}`)));
  }), timeoutMs).catch(error => { child.kill(); throw error; });
}

/** Match the Pi host's bounded cleanup contract, without provider-specific errors. */
export async function forceNative(child: ChildProcessWithoutNullStreams, target: NativeTarget, root?: NativeLinuxRoot): Promise<void> {
  if (target.host === 'darwin') return forceDarwinNative(child);
  if (target.host === 'windows') return forceWindowsNative(child, 1500);
  if (!root) {
    await forceWindowsNative(child, 1500);
    throw new Error('Linux native agent identity unavailable; wrapper exit does not prove cleanup');
  }
  await Promise.all([forceWslNative(target, root, process.env, 1500), forceWindowsNative(child, 1500)]);
}

/**
 * Abort must resolve only on the protocol's successful acknowledgement. A failed
 * abort forces the live tree before EOF can lose ownership. Even graceful close
 * must verify/clean the Linux group: wsl.exe exit alone proves nothing. Cleanup
 * runs once, failures propagate, and stdout stays readable through close.
 */
export async function stopNative(child: ChildProcessWithoutNullStreams, abort: () => Promise<void>, force: () => Promise<void>, timeoutMs = 5000): Promise<void> {
  if (closedChildren.has(child) || child.stdout.destroyed && child.stderr.destroyed && (child.exitCode !== null || child.signalCode !== null)) {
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
