/** Captured launch-context resolution shared by native agents; never run the captured shell. */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { stat } from 'fs/promises';
import { homedir } from 'os';
import { posix, win32 } from 'path';
import { parseShellSpec, resolveShell } from './pty-manager';
import { parseWslUnc } from './git-view';
import { wslExecutable, wslSystemRoot } from './system32';
import { expandPathVars, isWslShell } from '../shared/paths';
import { isWslDistroName } from '../shared/wsl-distro';
import { isNativeGitBashShell } from './git-bash';
import type { NativeLaunchContext, NativeTarget } from '../shared/native-agent';

const exec = promisify(execFile);
// WSL --cd can warn and silently fall back; only a checked in-probe cd proves the target.
const identityCode = `set -eu
unset CDPATH
requested=$(printf '%s' "$1" | base64 -d)
if [ "$2" = windows ]; then
  requested=$(wslpath -a -u "$requested")
else
  case "$requested" in
    '~') requested=$HOME ;;
    '~/'*) requested=$HOME/\${requested#??} ;;
  esac
fi
case "$requested" in /*) ;; *) exit 1 ;; esac
cd -- "$requested"
printf '%s\\n' "$WSL_DISTRO_NAME"
pwd -P`;
// Only fixed code crosses WSL's command-line reparser; positional data is base64.
const identityCommand = `set -f;IFS=;echo ${Buffer.from(identityCode).toString('base64')}|base64 -d|/bin/sh -s -- $1 $2`;
export interface NativeTargetDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home(): string;
  defaultShell(): string;
  directory(path: string): Promise<boolean>;
  probe(args: string[], signal: AbortSignal): Promise<string>;
}
const defaults: NativeTargetDeps = {
  platform: process.platform, env: process.env, home: homedir, defaultShell: () => resolveShell(undefined),
  directory: async path => { try { return (await stat(path)).isDirectory(); } catch { return false; } },
  probe: async (args, signal) => (await exec(wslExecutable(), args, {
    signal, timeout: 5000, maxBuffer: 8192, encoding: 'utf8', windowsHide: true, cwd: wslSystemRoot(),
  })).stdout,
};

/** Pin the actual WSL identity instead of persisting the moving default distro. */
export async function resolveNativeTarget(context: NativeLaunchContext, signal: AbortSignal, deps: NativeTargetDeps = defaults): Promise<NativeTarget> {
  signal.throwIfAborted();
  if (!context || context.host !== 'context' || context.shell !== undefined && typeof context.shell !== 'string'
    || context.cwd !== undefined && typeof context.cwd !== 'string'
    || context.resolvedShell !== undefined && (typeof context.resolvedShell !== 'string' || /[\0\r\n]/.test(context.resolvedShell))
    || context.cwdSource !== undefined && context.cwdSource !== 'settings') throw new Error('Invalid native agent launch context');
  const spec = context.shell?.trim() || deps.defaultShell();
  const { command, args } = parseShellSpec(spec);
  if (/[\0\r\n]/.test(spec) || /[\0\r\n]/.test(context.cwd ?? '')) throw new Error('Invalid native agent launch context');
  if (deps.platform === 'darwin') {
    const executable = posix.basename(command);
    if (!['zsh', 'fish', 'bash', 'sh'].includes(executable)
      || args.some(arg => !/^(?:-[il]+|--login|--interactive)$/.test(arg))) {
      throw new Error('Unsupported native agent macOS shell (SSH, WSL and wrappers are not supported)');
    }
    const cwd = context.cwd;
    if (!cwd || !posix.isAbsolute(cwd) || cwd.startsWith('//')) throw new Error('Native agent requires an absolute macOS cwd');
    if (!await deps.directory(cwd)) throw new Error('Native agent directory does not exist');
    signal.throwIfAborted();
    return { host: 'darwin', cwd };
  }
  if (deps.platform !== 'win32') throw new Error('Unsupported native agent platform');
  const executable = win32.basename(command).toLowerCase().replace(/\.exe$/, '');
  if (isWslShell(command)) {
    let distro: string | undefined;
    let user: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (flag === '-d' || flag === '--distribution') {
        if (distro !== undefined || !isWslDistroName(args[i + 1] ?? '')) throw new Error('Invalid WSL distribution');
        distro = args[++i];
      } else if (flag === '-u' || flag === '--user') {
        if (user !== undefined || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/.test(args[i + 1] ?? '')) throw new Error('Invalid WSL user');
        user = args[++i];
      } else throw new Error('Unsupported native agent WSL shell arguments');
    }
    let cwd = context.cwd ?? '~';
    if (context.cwdSource === 'settings' && !(cwd.startsWith('/') && !cwd.startsWith('//')) && cwd !== '~' && !cwd.startsWith('~/')) {
      cwd = expandPathVars(cwd, deps.env);
    }
    const unc = parseWslUnc(cwd);
    if (unc) {
      if (distro && distro.toLowerCase() !== unc.distro.toLowerCase()) throw new Error('Conflicting WSL distribution');
      distro ??= unc.distro;
      cwd = unc.posix;
    } else if (/^[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(cwd)) throw new Error('Invalid WSL UNC directory');
    if (cwd !== '~' && !cwd.startsWith('~/') && !cwd.startsWith('/')
      && !(win32.isAbsolute(cwd) && win32.parse(cwd).root.length > 1)) throw new Error('Invalid WSL directory');
    const pathKind = cwd.startsWith('/') && !cwd.startsWith('//') || cwd === '~' || cwd.startsWith('~/') ? 'linux' : 'windows';
    const argv = [...(distro ? ['--distribution', distro] : []), ...(user ? ['--user', user] : []),
      '--exec', '/bin/sh', '-c', identityCommand, 'wmux-native-target', Buffer.from(cwd).toString('base64'), pathKind];
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const output = await deps.probe(argv, probeSignal);
    probeSignal.throwIfAborted();
    const lines = output.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    if (lines.length !== 2 || !isWslDistroName(lines[0]) || !lines[1].startsWith('/') || /[\0\r]/.test(output)
      || distro && distro.toLowerCase() !== lines[0].toLowerCase()) throw new Error('Invalid WSL launch identity');
    return { host: 'wsl', distro: lines[0], cwd: lines[1], ...(user ? { user } : {}) };
  }
  if (!isNativeGitBashShell(command, args, deps.env.SystemRoot, context.resolvedShell)) {
    if (!['pwsh', 'powershell', 'cmd'].includes(executable)) throw new Error('Unsupported native agent shell (SSH and wrappers are not supported)');
    const safe = executable === 'cmd' ? /^(?:\/d|\/q|\/a|\/u)$/i : /^-(?:nologo|noprofile|noexit)$/i;
    if (args.some(arg => !safe.test(arg))) throw new Error('Unsupported native agent Windows shell arguments');
  }
  const cwd = context.cwd === undefined ? deps.home() : context.cwdSource === 'settings' ? expandPathVars(context.cwd, deps.env) : context.cwd;
  if (!win32.isAbsolute(cwd) || win32.parse(cwd).root.length <= 1 || parseWslUnc(cwd)
    || /^[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(cwd)) throw new Error('Native agent requires a Windows directory');
  const canonical = win32.normalize(cwd);
  if (!await deps.directory(canonical)) throw new Error('Native agent directory does not exist');
  signal.throwIfAborted();
  return { host: 'windows', cwd: canonical };
}
