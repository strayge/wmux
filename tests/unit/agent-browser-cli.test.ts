import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveAgentBrowserBinary,
  AGENT_BROWSER_NAMES,
  platformBinaryName,
  agentBrowserPath,
  runAgentBrowser,
  unwrapAgentData,
} from '../../src/main/agent-browser-cli';

/** A fake filesystem probe: only the listed absolute paths "exist". */
function existsIn(paths: string[]) {
  return (p: string) => paths.includes(p.replace(/\\/g, '/'));
}

/**
 * Normalise a resolved path for comparison only.
 *
 * `path.join` runs against the HOST OS (these tests run on win32), so any
 * candidate built via `path.join` comes back with backslashes even when it
 * represents a posix location — exactly like `node-runtime.ts`, resolution is
 * only ever exercised for the machine it actually runs on. `existsIn` already
 * normalises on the lookup side; do the same here so the assertion still
 * proves the right directory and the right basename won, without caring which
 * separator style `path.join` happened to emit.
 */
function norm(p: string | null): string | null {
  return p === null ? null : p.replace(/\\/g, '/');
}

describe('platformBinaryName', () => {
  it('names the npm package\'s native win32/x64 binary', () => {
    expect(platformBinaryName('win32', 'x64')).toBe('agent-browser-win32-x64.exe');
  });

  it('names the npm package\'s native darwin/arm64 binary (no extension)', () => {
    expect(platformBinaryName('darwin', 'arm64')).toBe('agent-browser-darwin-arm64');
  });
});

describe('resolveAgentBrowserBinary', () => {
  it('prefers an explicit configured path over everything else', () => {
    // The decoy is a valid npm-package native binary at the correct npm-global
    // path — i.e. exactly the thing `resolveAgentBrowserBinary` would
    // otherwise happily resolve to. A `.cmd` decoy would prove nothing here,
    // since the `.cmd` exclusion would reject it anyway regardless of ordering.
    const decoy = 'C:/Users/x/AppData/Roaming/npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
    const found = resolveAgentBrowserBinary({
      configured: 'C:/tools/agent-browser.cmd',
      env: { APPDATA: 'C:/Users/x/AppData/Roaming' },
      platform: 'win32',
      arch: 'x64',
      exists: existsIn(['C:/tools/agent-browser.cmd', decoy]),
    });
    expect(norm(found)).toBe('C:/tools/agent-browser.cmd');
  });

  it("finds the npm package's native binary in the npm global root", () => {
    const npmPkgBinary = 'C:/Users/x/AppData/Roaming/npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
    const found = resolveAgentBrowserBinary({
      env: { APPDATA: 'C:/Users/x/AppData/Roaming' },
      platform: 'win32',
      arch: 'x64',
      exists: existsIn([npmPkgBinary]),
    });
    expect(norm(found)).toBe(npmPkgBinary);
  });

  it("finds the npm package's native binary under nvm-windows' %NVM_SYMLINK% prefix", () => {
    // The reported machine: `npm prefix -g` = C:\nvm4w\nodejs, so the native
    // binary lives there while the shim in that dir is only .cmd/.ps1 — which
    // AGENT_BROWSER_NAMES deliberately never considers. Without probing
    // NVM_SYMLINK this whole install reads as "not installed".
    const bin = 'C:/nvm4w/nodejs/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
    const found = resolveAgentBrowserBinary({
      env: { APPDATA: 'C:/Users/x/AppData/Roaming', NVM_SYMLINK: 'C:/nvm4w/nodejs' },
      platform: 'win32',
      arch: 'x64',
      exists: existsIn([bin]),
    });
    expect(norm(found)).toBe(bin);
  });

  it("finds the npm package's native binary under a system Node prefix", () => {
    const bin = 'C:/Program Files/nodejs/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
    const found = resolveAgentBrowserBinary({
      env: { ProgramFiles: 'C:/Program Files' },
      platform: 'win32',
      arch: 'x64',
      exists: existsIn([bin]),
    });
    expect(norm(found)).toBe(bin);
  });

  it("finds the npm package's native binary under a posix prefix's lib/node_modules", () => {
    // The posix entries used to be spelled as the full lib/node_modules path
    // and then had node_modules joined on top, so this branch could never
    // match outside win32.
    const bin = '/usr/local/lib/node_modules/agent-browser/bin/agent-browser-darwin-arm64';
    const found = resolveAgentBrowserBinary({
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      exists: existsIn([bin]),
    });
    expect(norm(found)).toBe(bin);
  });

  it.each([
    '/opt/homebrew/lib/node_modules/agent-browser/bin/agent-browser-darwin-arm64',
    '/opt/homebrew/lib/node_modules/agent-browser/node_modules/@agent-browser/cli-darwin-arm64/bin/agent-browser',
    '/opt/homebrew/bin/agent-browser',
  ])('finds %s without a shell-provided PATH', (binary) => {
    expect(norm(resolveAgentBrowserBinary({ env: {}, platform: 'darwin', arch: 'arm64', exists: existsIn([binary]) }))).toBe(binary);
  });

  it('refuses relative configured paths on Darwin without falling back to Homebrew', () => {
    expect(resolveAgentBrowserBinary({ configured: './agent-browser', env: {}, platform: 'darwin',
      arch: 'arm64', exists: () => true })).toBeNull();
  });

  describe('a custom npm global prefix (#293)', () => {
    const bin = 'D:/npm-global/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
    const base = { platform: 'win32', arch: 'x64', exists: existsIn([bin]) } as const;

    it('reads `prefix=` from the user .npmrc, as `npm config set prefix` writes it', () => {
      const reads: string[] = [];
      const found = resolveAgentBrowserBinary({
        ...base,
        env: { APPDATA: 'C:/Users/x/AppData/Roaming', USERPROFILE: 'C:/Users/x' },
        readFile: (p) => {
          reads.push(p.replace(/\\/g, '/'));
          return p.replace(/\\/g, '/') === 'C:/Users/x/.npmrc'
            ? '; a comment\r\nregistry=https://registry.npmjs.org/\r\nprefix=D:\\npm-global\r\n'
            : null;
        },
      });
      expect(norm(found)).toBe(bin);
      expect(reads).toEqual(['C:/Users/x/.npmrc']);
    });

    it('honours npm_config_userconfig, quotes, ${VAR} and a leading ~', () => {
      const home = 'C:/Users/x';
      const homeBin = 'C:/Users/x/npm-global/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
      const rc = (body: string) => (p: string) => (p.replace(/\\/g, '/') === 'E:/cfg/npmrc' ? body : null);
      const env = { USERPROFILE: home, NPM_CONFIG_USERCONFIG: 'E:/cfg/npmrc', NPMDIR: 'D:/npm-global' };
      expect(norm(resolveAgentBrowserBinary({ ...base, env, readFile: rc('prefix = "${NPMDIR}"') }))).toBe(bin);
      expect(norm(resolveAgentBrowserBinary({
        ...base, env, exists: existsIn([homeBin]), readFile: rc('prefix=~/npm-global'),
      }))).toBe(homeBin);
      // An unset variable is not probed as a literal `${…}` path.
      expect(resolveAgentBrowserBinary({ ...base, env, readFile: rc('prefix=${NOPE}/x') })).toBeNull();
      // A commented-out line is not a prefix.
      expect(resolveAgentBrowserBinary({ ...base, env, readFile: rc(';prefix=D:/npm-global') })).toBeNull();
    });

    it('reads npm_config_prefix from the environment, in any case', () => {
      const found = resolveAgentBrowserBinary({ ...base, env: { NPM_CONFIG_PREFIX: 'D:/npm-global' } });
      expect(norm(found)).toBe(bin);
    });

    it('treats every PATH entry as a candidate prefix — the shim dir IS the prefix on Windows', () => {
      const found = resolveAgentBrowserBinary({ ...base, env: { Path: 'C:/Windows;D:/npm-global' } });
      expect(norm(found)).toBe(bin);
    });

    it('maps a posix PATH entry `{prefix}/bin` to `{prefix}/lib/node_modules`', () => {
      const posixBin = '/home/x/.local/share/npm/lib/node_modules/agent-browser/bin/agent-browser-linux-x64';
      const found = resolveAgentBrowserBinary({
        env: { PATH: '/usr/bin:/home/x/.local/share/npm/bin' },
        platform: 'linux',
        arch: 'x64',
        exists: existsIn([posixBin]),
      });
      expect(norm(found)).toBe(posixBin);
    });
  });

  it('prefers the npm package native binary over a bare shim/binary on PATH', () => {
    const npmPkgBinary = 'C:/Users/x/AppData/Roaming/npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe';
    const onPath = 'C:/somewhere/on/path/agent-browser.exe';
    const found = resolveAgentBrowserBinary({
      env: { APPDATA: 'C:/Users/x/AppData/Roaming', PATH: 'C:/somewhere/on/path' },
      platform: 'win32',
      arch: 'x64',
      exists: existsIn([npmPkgBinary, onPath]),
    });
    expect(norm(found)).toBe(npmPkgBinary);
  });

  it('finds a bare extensionless binary on posix', () => {
    const found = resolveAgentBrowserBinary({
      env: { HOME: '/home/x' },
      platform: 'linux',
      arch: 'x64',
      exists: existsIn(['/usr/local/bin/agent-browser']),
    });
    expect(norm(found)).toBe('/usr/local/bin/agent-browser');
  });

  it('returns null when nothing is installed', () => {
    const found = resolveAgentBrowserBinary({
      env: { APPDATA: 'C:/Users/x/AppData/Roaming' },
      platform: 'win32',
      arch: 'x64',
      exists: () => false,
    });
    expect(found).toBeNull();
  });

  it('ignores a configured path that does not exist', () => {
    const found = resolveAgentBrowserBinary({
      configured: 'C:/gone/agent-browser.cmd',
      env: {},
      platform: 'win32',
      arch: 'x64',
      exists: () => false,
    });
    expect(found).toBeNull();
  });

  it('does not resolve a lone .cmd shim (EINVAL regression guard)', () => {
    // Node throws a synchronous EINVAL spawning a .bat/.cmd without
    // shell: true (CVE-2024-27980) — see AGENT_BROWSER_NAMES's header comment.
    // A .cmd sitting alone (no npm-package native binary present) must never
    // be treated as a resolvable candidate.
    const found = resolveAgentBrowserBinary({
      env: { APPDATA: 'C:/Users/x/AppData/Roaming' },
      platform: 'win32',
      arch: 'x64',
      exists: existsIn(['C:/Users/x/AppData/Roaming/npm/agent-browser.cmd']),
    });
    expect(found).toBeNull();
  });

  it('names only the native .exe on win32 — no .cmd, no extensionless', () => {
    expect(AGENT_BROWSER_NAMES('win32')).toEqual(['agent-browser.exe']);
  });
});

it.each([
  'C:/npm/node_modules/agent-browser/node_modules/@agent-browser/cli-win32-x64-msvc/bin/agent-browser.exe',
  'C:/npm/node_modules/@agent-browser/cli-win32-x64-msvc/bin/agent-browser.exe',
])('finds current Windows npm installs without a .cmd shim: %s', file => {
  const binary = resolveAgentBrowserBinary({ platform: 'win32', arch: 'x64', env: { Path: 'C:/npm' }, exists: existsIn([file]) });
  expect(norm(binary)).toBe(file);
});

describe.skipIf(process.platform === 'win32')('configured native executable permissions', () => {
  it('requires an executable regular file without launching it or falling back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-ab-perms-'));
    const file = path.join(dir, 'agent-browser');
    try {
      fs.writeFileSync(file, 'fixture', { mode: 0o600 });
      expect(agentBrowserPath(file)).toBeNull();
      fs.chmodSync(file, 0o700);
      expect(agentBrowserPath(file)).toBe(file);
      expect(agentBrowserPath(dir)).toBeNull();
      expect(agentBrowserPath(path.join(dir, 'missing'))).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runAgentBrowser', () => {
  // Real spawns rather than a mocked `child_process`, so these pin actual
  // child_process semantics rather than assumptions about them.
  it('a non-zero exit is ok:false, spawnFailed:false, with stderr populated', async () => {
    const result = await runAgentBrowser(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(1)']);
    expect(result.ok).toBe(false);
    expect(result.spawnFailed).toBe(false);
    expect(result.stderr).toContain('boom');
  });

  it('a binary path that does not exist is ok:false, spawnFailed:true', async () => {
    const result = await runAgentBrowser('C:/definitely/does/not/exist/agent-browser-win32-x64.exe', ['--version']);
    expect(result.ok).toBe(false);
    expect(result.spawnFailed).toBe(true);
  });

  it('a zero exit is ok:true with stdout captured', async () => {
    const result = await runAgentBrowser(process.execPath, ['-e', 'process.stdout.write("hello")']);
    expect(result.ok).toBe(true);
    expect(result.spawnFailed).toBe(false);
    expect(result.stdout).toBe('hello');
  });

  it('parses JSON stdout into data, and leaves data null when it is not JSON', async () => {
    const json = await runAgentBrowser(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({a:1}))']);
    expect(json.data).toEqual({ a: 1 });
    const text = await runAgentBrowser(process.execPath, ['-e', 'process.stdout.write("not json")']);
    expect(text.data).toBeNull();
  });

  /**
   * THE reason this uses `spawn` and resolves on `'exit'` rather than
   * `execFile`. Measured against agent-browser 0.35.0, the first `open` of a
   * session (which starts the daemon):
   *
   *     execFile → callback never fired; still hanging when killed at 3 min
   *     spawn    → 'exit' at 787 ms, code 0, full stdout captured
   *
   * `execFile` completes on stdio CLOSE, and the daemon inherits the stdout
   * pipe and holds it open for its whole life. The command succeeds, the
   * callback never runs, and the verb is reported as a failure after burning
   * its entire timeout.
   *
   * This reproduces the shape without agent-browser: a child that leaves a
   * grandchild holding stdout, then exits. The pipe stays open; the run must
   * still resolve promptly, ok:true, with the parent's output intact.
   */
  it('resolves on exit even when a grandchild keeps the stdout pipe open', async () => {
    const script = [
      'const { spawn } = require("child_process");',
      // A grandchild that inherits stdout and outlives us.
      'spawn(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();',
      'process.stdout.write("parent done");',
      'process.exit(0);',
    ].join('\n');

    const started = Date.now();
    const result = await runAgentBrowser(process.execPath, ['-e', script], 8000);
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(true);
    expect(result.spawnFailed).toBe(false);
    expect(result.stdout).toContain('parent done');
    // The old execFile implementation sat here for the full 8s timeout and
    // then reported ok:false.
    expect(elapsed).toBeLessThan(4000);
  });

  it('kills and reports a child that outlives its timeout, rather than hanging', async () => {
    const started = Date.now();
    const result = await runAgentBrowser(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], 700);
    expect(result.ok).toBe(false);
    expect(result.spawnFailed).toBe(false); // it ran; it just took too long
    expect(result.timedOut).toBe(true);
    expect(result.stderr).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('can replace inherited configuration and pin an isolated working directory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-ab-env-'));
    process.env.WMUX_DRIVER_ENV_SENTINEL = 'must-not-inherit';
    try {
      const result = await runAgentBrowser(process.execPath,
        ['-e', 'process.stdout.write(JSON.stringify({ value: process.env.ONLY_EXPLICIT, leaked: process.env.WMUX_DRIVER_ENV_SENTINEL, cwd: process.cwd() }))'],
        10000, { ONLY_EXPLICIT: 'yes' }, { replaceEnv: true, cwd: dir });
      expect(result.data).toEqual({ value: 'yes', cwd: fs.realpathSync(dir) });
    } finally {
      delete process.env.WMUX_DRIVER_ENV_SENTINEL;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges explicit env overrides when replacement is not requested', async () => {
    const result = await runAgentBrowser(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify({ value: process.env.WMUX_TEST_VALUE, hasPath: !!(process.env.PATH || process.env.Path) }))'],
      10000,
      { WMUX_TEST_VALUE: 'override' },
    );
    expect(result.data).toEqual({ value: 'override', hasPath: true });
  });

  it('decodes UTF-8 bytes split across stdout and stderr chunks independently', async () => {
    const script = [
      'const out = Buffer.from(JSON.stringify({ text: "😀 café" }));',
      'const err = Buffer.from("错误 😀");',
      'process.stdout.write(out.subarray(0, 11));',
      'process.stderr.write(err.subarray(0, 1));',
      'setTimeout(() => {',
      '  process.stdout.write(out.subarray(11, 12));',
      '  process.stderr.write(err.subarray(1, 2));',
      '  setTimeout(() => { process.stdout.end(out.subarray(12)); process.stderr.end(err.subarray(2)); }, 40);',
      '}, 40);',
    ].join('\n');
    const result = await runAgentBrowser(process.execPath, ['-e', script]);
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe(JSON.stringify({ text: '😀 café' }));
    expect(result.data).toEqual({ text: '😀 café' });
    expect(result.stderr).toBe('错误 😀');
  });
});

describe('unwrapAgentData', () => {
  // Verbatim shapes from agent-browser 0.35.0.
  it('strips the --json envelope', () => {
    const enveloped = { success: true, data: { url: 'https://example.com/' }, error: null };
    expect(unwrapAgentData({ data: enveloped })).toEqual({ url: 'https://example.com/' });
  });

  it('strips the envelope of a failure too, exposing its null payload', () => {
    expect(unwrapAgentData({ data: { success: false, data: null, error: 'Unknown ref: e1' } })).toBeNull();
  });

  it('leaves a bare payload alone', () => {
    expect(unwrapAgentData({ data: { url: 'https://example.com/' } })).toEqual({ url: 'https://example.com/' });
  });

  it('leaves non-JSON stdout (data === null) alone', () => {
    expect(unwrapAgentData({ data: null })).toBeNull();
  });
});
