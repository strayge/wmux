/**
 * Resolve agent-browser even when Electron's inherited PATH omits npm's bin dir.
 * Prefer the package's native executable: Windows npm shims require a shell,
 * which must never interpret agent-controlled argv. A daemon can inherit the
 * CLI's output pipes, so bound the drain after process exit.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Candidate basenames for a bare shim/binary sitting directly in a search dir
 * (PATH or a well-known install location), most preferred first.
 *
 * Deliberately no `.cmd`. Node refuses to spawn `.bat`/`.cmd` without
 * `shell: true` (the CVE-2024-27980 mitigation) and throws a synchronous
 * EINVAL, and `shell: true` would put agent-controlled URLs and `eval`
 * snippets through cmd.exe's parser — the exact trap `powershell-shim.ts`
 * documents (#154). The npm package ships a real `.exe` internally (see
 * `platformBinaryName` below), which `resolveAgentBrowserBinary` searches for
 * FIRST, so the shim path is never needed for an `npm i -g` install and is
 * deliberately not searched here. `agent-browser` (extensionless) stays for
 * posix, where a cargo or Homebrew install puts a real binary at that name.
 */
export function AGENT_BROWSER_NAMES(platform: string): string[] {
  return platform === 'win32' ? ['agent-browser.exe'] : ['agent-browser'];
}

/**
 * The name of the native binary the npm package ships internally, per
 * platform + arch — e.g. `agent-browser-win32-x64.exe`, `agent-browser-darwin-arm64`.
 *
 * `npm i -g agent-browser` installs a real per-platform executable under its
 * own `node_modules/agent-browser/bin/`, and (per the package's own postinstall
 * comment) patches the global shim to invoke it directly. That native binary is
 * never a `.cmd`/`.bat`, so resolving straight to it sidesteps the EINVAL trap
 * `AGENT_BROWSER_NAMES` documents above with no shell and no new dependency.
 */
export function platformBinaryName(platform: string, arch: string): string {
  return `agent-browser-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`;
}

/** Probe the user's npm prefix before defaults, without invoking npm or a shell. */
function npmGlobalPrefixes(env: NodeJS.ProcessEnv, platform: string, readFile?: (p: string) => string | null): string[] {
  const configured = [envValue(env, 'npm_config_prefix'), npmrcPrefix(env, platform, readFile)];
  const fromPath = pathDirs(env, platform).map((dir) => prefixOfBinDir(dir, platform));
  const dirs: (string | undefined)[] = platform === 'win32'
    ? [
        ...configured,
        env.APPDATA && path.join(env.APPDATA, 'npm'),
        env.NVM_SYMLINK,
        env.ProgramFiles && path.join(env.ProgramFiles, 'nodejs'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'nodejs'),
      ]
    : [
        ...configured,
        '/usr/local',
        '/usr',
        '/opt/homebrew',
        env.HOME && path.join(env.HOME, '.npm-global'),
      ];
  // NVM_SYMLINK often IS `%ProgramFiles%\nodejs`, and a PATH entry often
  // repeats a prefix above; probe each prefix once.
  return [...new Set([...dirs, ...fromPath].filter((d): d is string => typeof d === 'string' && d.length > 0))];
}

/** The npm prefix a PATH entry would be the global bin dir of, if any. */
function prefixOfBinDir(dir: string, platform: string): string | undefined {
  if (platform === 'win32') return dir;
  return path.basename(dir) === 'bin' ? path.dirname(dir) : undefined;
}

/** An env var by name, ignoring case — npm itself reads `npm_config_*` case-insensitively. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  const value = key ? env[key]?.trim() : undefined;
  return value || undefined;
}

/**
 * The `prefix` the user's `.npmrc` sets, or undefined. Where `npm config set
 * prefix` writes it: `npm_config_userconfig` when set, else `~/.npmrc`.
 *
 * npm's ini dialect, the parts a prefix line can use: optional quotes,
 * `${VAR}` expanded from the environment, and a leading `~` for the home dir
 * (npm's path-type config does that). A commented-out line (`;prefix=…`) has
 * a different key and is skipped. A value that still holds an unexpanded
 * `${…}` is dropped rather than probed as a literal path.
 */
function npmrcPrefix(env: NodeJS.ProcessEnv, platform: string, readFile?: (p: string) => string | null): string | undefined {
  if (!readFile) return undefined;
  const home = platform === 'win32' ? envValue(env, 'USERPROFILE') : envValue(env, 'HOME');
  const rcPath = envValue(env, 'npm_config_userconfig') ?? (home && path.join(home, '.npmrc'));
  const text = rcPath ? readFile(rcPath) : null;
  if (!text) return undefined;
  const raw = text.split('\n').map(prefixLineValue).find((v) => v !== undefined);
  return raw === undefined ? undefined : expandNpmrcPath(raw, env, home);
}

/** The value of a `prefix = …` ini line, unquoted; undefined for any other line. */
function prefixLineValue(line: string): string | undefined {
  const eq = line.indexOf('=');
  if (eq < 0 || line.slice(0, eq).trim().toLowerCase() !== 'prefix') return undefined;
  const value = line.slice(eq + 1).trim();
  const quoted = value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]);
  return quoted ? value.slice(1, -1) : value;
}

/** `${VAR}` and a leading `~` expanded as npm does; undefined when unusable. */
function expandNpmrcPath(raw: string, env: NodeJS.ProcessEnv, home: string | undefined): string | undefined {
  let value = raw.replace(/\$\{([^{}]*)\}/g, (whole, name: string) => envValue(env, name) ?? whole);
  if (home && (value === '~' || value.startsWith('~/') || value.startsWith('~\\'))) value = home + value.slice(1);
  return value && !value.includes('${') ? value : undefined;
}

/** Prefer package binaries even when postinstall did not replace the npm shim. */
function npmPackageBinaries(prefix: string, platform: string, arch: string): string[] {
  const modules = path.join(prefix, platform === 'win32' ? '' : 'lib', 'node_modules');
  const root = path.join(modules, 'agent-browser');
  const candidates = [path.join(root, 'bin', platformBinaryName(platform, arch))];
  // Current releases put the binary in a nested or hoisted optional dependency.
  const target = platform === 'win32' ? 'win32-x64-msvc' : platform === 'darwin' ? `darwin-${arch}` : null;
  if (target) {
    const relative = path.join('@agent-browser', `cli-${target}`, 'bin', platform === 'win32' ? 'agent-browser.exe' : 'agent-browser');
    candidates.push(path.join(root, 'node_modules', relative), path.join(modules, relative));
  }
  return candidates;
}

/**
 * The PATH entries of `env`, under whichever casing this platform used.
 *
 * Mirrors `node-runtime.ts`'s `pathDirs()`: Windows env vars are
 * case-insensitive, but a plain JS object is not, so `env.PATH` alone misses a
 * `Path` (the actual Windows spelling) or a `path`.
 */
function pathDirs(env: NodeJS.ProcessEnv, platform: string): string[] {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  const raw = key ? env[key] : undefined;
  if (!raw) return [];
  const delimiter = platform === 'win32' ? ';' : ':';
  return raw.split(delimiter).filter(Boolean);
}

/** Directories to search, most preferred first. */
function searchDirs(env: NodeJS.ProcessEnv, platform: string): string[] {
  const dirs: (string | undefined)[] = platform === 'win32'
    ? [
        env.APPDATA && path.join(env.APPDATA, 'npm'),
        env.ProgramFiles && path.join(env.ProgramFiles, 'nodejs'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'nodejs'),
        env.USERPROFILE && path.join(env.USERPROFILE, '.cargo', 'bin'),
        env.USERPROFILE && path.join(env.USERPROFILE, 'scoop', 'shims'),
      ]
    : [
        '/usr/local/bin',
        '/opt/homebrew/bin',
        '/usr/bin',
        env.HOME && path.join(env.HOME, '.cargo', 'bin'),
        env.HOME && path.join(env.HOME, '.local', 'bin'),
      ];
  return [...dirs, ...pathDirs(env, platform)].filter((d): d is string => typeof d === 'string' && d.length > 0);
}

export interface ResolveOptions {
  /** An explicit path from wmux settings. Wins outright — but only if it exists. */
  configured?: string;
  env: NodeJS.ProcessEnv;
  platform: string;
  /** Needed to name the npm package's internal native binary (see `platformBinaryName`). */
  arch: string;
  exists: (p: string) => boolean;
  /** Reads the user `.npmrc` for a custom global prefix (#293). Omitted: the npmrc is not consulted. */
  readFile?: (p: string) => string | null;
}

/**
 * Absolute path to the binary, or null when it is not installed.
 *
 * A configured path that does not exist returns null rather than falling back:
 * the user asked for a specific binary, and silently running a different one is
 * the wrong kind of helpful.
 *
 * Search order: configured path, then the npm package's own native binary,
 * then a bare shim/binary on PATH or in a well-known install dir. The npm
 * package binary is checked before the generic search because it is never a
 * `.cmd`/`.bat` shim (see `AGENT_BROWSER_NAMES`'s header comment) — an
 * `npm i -g agent-browser` install should never fall through to a form that
 * throws EINVAL when actually spawned.
 */
export function resolveAgentBrowserBinary(opts: ResolveOptions): string | null {
  const { configured, env, platform, arch, exists, readFile } = opts;
  if (configured) return (platform === 'win32' || path.posix.isAbsolute(configured)) && exists(configured) ? configured : null;

  for (const prefix of npmGlobalPrefixes(env, platform, readFile)) {
    for (const candidate of npmPackageBinaries(prefix, platform, arch)) {
      if (exists(candidate)) return candidate;
    }
  }

  for (const dir of searchDirs(env, platform)) {
    for (const name of AGENT_BROWSER_NAMES(platform)) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** Real-filesystem read for the npmrc; a missing or unreadable file is no prefix. */
function readTextFile(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** Real-filesystem probe used by every caller except tests. */
function statExists(p: string, platform: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Each driver discovers the executable once. A new session sees installs and moves immediately. */
export function agentBrowserPath(configured?: string): string | null {
  return resolveAgentBrowserBinary({
    configured, env: process.env, platform: process.platform, arch: process.arch,
    exists: p => statExists(p, process.platform), readFile: readTextFile,
  });
}

export interface RunResult {
  /** True only when the process ran to completion with exit code 0. */
  ok: boolean;
  /** A spawn failure is distinct from a CLI error returned by a running process. */
  spawnFailed: boolean;
  /** Killing the CLI does not cancel work already accepted by its daemon. */
  timedOut?: boolean;
  /** Parsed JSON when the CLI emitted it, else null. Callers must narrow before use. */
  data: unknown;
  /** Raw stdout, kept for verbs whose payload is not JSON. */
  stdout: string;
  stderr: string;
}

/** Hard cap on captured output, mirroring the `maxBuffer` execFile used to apply. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * How long to keep reading stdout after the child has already exited.
 *
 * See `runAgentBrowser`: we resolve on `'exit'` rather than `'close'`, and
 * `'exit'` makes no promise that everything the child wrote has been delivered
 * to us yet. In practice it has — but a truncated snapshot would be a silent,
 * data-dependent corruption, so we give the pipe a moment to drain. If the
 * stream closes on its own first (nothing is holding it open) we finish
 * immediately and pay nothing, so this is only ever spent on the daemon-
 * spawning commands that cannot close their pipe at all.
 */
const STDIO_DRAIN_MS = 50;

/**
 * Keep argv out of the shell and finish on process exit with a short stdio drain.
 * A daemon may inherit the pipes, so waiting indefinitely for close would hang.
 * The driver supplies an isolated environment and working directory via options.
 */
export function runAgentBrowser(
  binary: string,
  argv: string[],
  timeoutMs = 60_000,
  env?: NodeJS.ProcessEnv,
  options: { replaceEnv?: boolean; cwd?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let drainTimer: NodeJS.Timeout | undefined;

    const child = spawn(binary, argv, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: options.replaceEnv ? (env ?? {}) : env ? { ...process.env, ...env } : process.env,
      cwd: options.cwd,
    });

    const finish = (result: Omit<RunResult, 'data'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      let data: unknown = null;
      try { data = JSON.parse(result.stdout); } catch { /* not every verb emits JSON */ }
      resolve({ ...result, data });
    };

    const timer = setTimeout(() => {
      child.kill();
      finish({
        ok: false,
        spawnFailed: false,
        timedOut: true,
        stdout,
        stderr: stderr || `agent-browser timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    // Decode incrementally: a UTF-8 code point can span pipe chunks.
    child.stdout?.setEncoding('utf8').on('data', (s: string) => { if (stdout.length < MAX_OUTPUT_BYTES) stdout += s; });
    child.stderr?.setEncoding('utf8').on('data', (s: string) => { if (stderr.length < MAX_OUTPUT_BYTES) stderr += s; });

    // A spawn-level failure (ENOENT on a stale path, EACCES, the .cmd EINVAL
    // trap this file exists to avoid) arrives here and nowhere else.
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, spawnFailed: true, stdout, stderr: stderr || err.message });
    });

    child.on('exit', (code) => {
      const done = (): void => finish({ ok: code === 0, spawnFailed: false, stdout, stderr });
      // If nothing is holding the pipe open, 'close' lands right behind 'exit'
      // and we finish with no delay at all.
      child.once('close', done);
      drainTimer = setTimeout(done, STDIO_DRAIN_MS);
    });
  });
}

/** Accept both the native --json envelope and bare payloads. */
export function unwrapAgentData(res: Pick<RunResult, 'data'>): unknown {
  const d = res.data;
  if (d && typeof d === 'object' && 'success' in d && 'data' in d) {
    return (d as { data: unknown }).data;
  }
  return d;
}
