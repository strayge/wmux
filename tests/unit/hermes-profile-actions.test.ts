import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { defaultHermesHome, ensureHermesPlugin, getHermesHome, getHermesPluginDir, HERMES_ROUTING_ENV, hermesProfiles, parseHermesListOutput, removeHermesPlugin, type HermesRunner } from '../../src/main/hermes-context';
import { loadSettings, saveSetting } from '../../src/main/settings-store';
vi.mock('../../src/main/settings-store', () => {
  const settings: Record<string, unknown> = {};
  return { loadSettings: () => settings, saveSetting: (key: string, value: unknown) => { settings[key] = value; return true; } };
});
let home: string;
let root: string;
let calls: Array<{ profile: string; args: string[] }>;
let run: HermesRunner;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-hermes-target-'));
  root = path.join(home, '.hermes');
  vi.stubEnv('HOME', home);
  vi.stubEnv('HERMES_HOME', root);
  for (const key of Object.keys(loadSettings())) delete loadSettings()[key];
  calls = [];
  run = async (_root, profile, args) => { calls.push({ profile, args }); return { code: 0, stdout: args[0] === 'config' && args[1] === 'get' ? '["WMUX", "MY_VARIABLE"]' : '' }; };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});
const opts = () => ({ home, env: { HERMES_HOME: root }, srcDir: path.join(__dirname, '../../resources/hermes-plugin'), run, profile: 'work' });
const profile = () => path.join(root, 'profiles/work');
function config(dir: string, text = '') { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'config.yaml'), text); }
describe('selected Hermes profiles', () => {
  it('does not expose a named default or linked aliases as extra targets', async () => {
    config(root); config(path.join(root, 'profiles/default')); config(profile());
    fs.symlinkSync(root, path.join(root, 'profiles/root-alias'), 'dir');
    fs.symlinkSync(profile(), path.join(root, 'profiles/work-alias'), 'dir');
    expect(hermesProfiles(root).map(row => row.name)).toEqual(['default', 'work']);
    await ensureHermesPlugin({ ...opts(), profile: 'root-alias' });
    expect(calls).toEqual([]);
    await ensureHermesPlugin({ ...opts(), profile: 'default' });
    expect(calls.every(call => call.profile === 'default')).toBe(true);
    expect(fs.existsSync(getHermesPluginDir(path.join(root, 'profiles/default')))).toBe(false);
  });
  it('retains removable files on failed enable and retries admission of unchanged files', async () => {
    config(profile(), 'plugins:\n  enabled: [wmux]\n');
    let fail = true;
    const runner: HermesRunner = async (dir, name, args) => args[0] === 'plugins' && fail
      ? { code: 1, stdout: '' } : run(dir, name, args);
    await expect(ensureHermesPlugin({ ...opts(), run: runner })).rejects.toThrow('enable failed');
    expect(fs.existsSync(path.join(getHermesPluginDir(profile()), '__init__.py'))).toBe(true);
    fail = false;
    await ensureHermesPlugin({ ...opts(), run: runner });
    expect(calls.some(call => call.args[0] === 'plugins')).toBe(true);
    await removeHermesPlugin(opts());
    expect(fs.existsSync(getHermesPluginDir(profile()))).toBe(false);
  });
  it('removes only receipt-backed routing before files and retains files on CLI failure', async () => {
    config(profile(), 'plugins:\n  enabled: [wmux]\n  disabled: [wmux]\ncustom: keep\n');
    await ensureHermesPlugin(opts());
    saveSetting('hermesIntegrationRouting', { [`${root}:work`]: ['WMUX_SURFACE_ID'] });
    const file = path.join(getHermesPluginDir(profile()), '__init__.py');
    const runner: HermesRunner = async (_dir, name, args) => {
      expect(name).toBe('work');
      expect(fs.existsSync(file)).toBe(true);
      if (args[1] === 'get') return { code: 0, stdout: '["WMUX", "WMUX_SURFACE_ID", "MY_VARIABLE"]' };
      expect(JSON.parse(args[3])).toEqual(['WMUX', 'MY_VARIABLE']);
      return { code: 1, stdout: '' };
    };
    await expect(removeHermesPlugin({ ...opts(), run: runner })).rejects.toThrow('retained');
    expect(fs.existsSync(file)).toBe(true);
    await removeHermesPlugin({ ...opts(), run: async (_dir, _name, args) => {
      expect(fs.existsSync(file)).toBe(true);
      return { code: 0, stdout: args[1] === 'get' ? '["WMUX", "WMUX_SURFACE_ID", "MY_VARIABLE"]' : '' };
    } });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(path.join(profile(), 'config.yaml'), 'utf8')).toContain('disabled: [wmux]\ncustom: keep');
    expect(loadSettings().hermesIntegrationRouting).toEqual({});
  });
  it('can remove a failed pending install without touching unreceipted routing or user files', async () => {
    config(profile(), `terminal:\n  client_env_passthrough: [${HERMES_ROUTING_ENV.join(', ')}]\n`);
    await expect(ensureHermesPlugin({ ...opts(), run: async () => null })).rejects.toThrow('CLI unavailable');
    const dir = getHermesPluginDir(profile());
    fs.writeFileSync(path.join(dir, 'user-notes.txt'), 'keep');
    await removeHermesPlugin(opts());
    expect(calls).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['user-notes.txt']);
    expect(fs.readFileSync(path.join(profile(), 'config.yaml'), 'utf8')).toContain(HERMES_ROUTING_ENV.join(', '));
  });
  it('records only newly added names and uses the selected profile in real CLI argv', async () => {
    config(profile());
    await ensureHermesPlugin(opts());
    expect(loadSettings().hermesIntegrationRouting).toEqual({ [`${root}:work`]: HERMES_ROUTING_ENV.filter(name => name !== 'WMUX') });
    if (process.platform === 'win32') return; // The fake CLI below is a POSIX shell script.
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'hermes'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$HERMES_HOME/cli-args"\nprintf "[]\\n"\n', { mode: 0o755 });
    await ensureHermesPlugin({ ...opts(), run: undefined });
    const args = fs.readFileSync(path.join(root, 'cli-args'), 'utf8');
    expect(args).toContain('-p\nwork\nconfig\nget\nterminal.client_env_passthrough\n');
    expect(args).toContain('-p\nwork\nplugins\nenable\nwmux\n--no-allow-tool-override\n');
  });
  it('resolves absolute overrides and enumerates profiles without creating homes', () => {
    expect(defaultHermesHome({}, home, 'linux')).toBe(root);
    expect(getHermesHome({ HERMES_HOME: 'relative' }, home)).toBe(defaultHermesHome({}, home));
    expect(hermesProfiles(root).map(row => row.name)).toEqual(['default']);
    expect(fs.existsSync(root)).toBe(false);
    expect(parseHermesListOutput('- WMUX\n- OTHER\n')).toEqual(['WMUX', 'OTHER']);
  });
  it('does nothing without an explicit profile or an existing home', async () => {
    await ensureHermesPlugin(opts());
    expect(fs.existsSync(root)).toBe(false);
    config(root);
    const { profile: _profile, ...withoutProfile } = opts();
    await ensureHermesPlugin(withoutProfile);
    await removeHermesPlugin(withoutProfile);
    expect(calls).toEqual([]);
    expect(fs.existsSync(getHermesPluginDir(root))).toBe(false);
  });
  it('installs only the chosen profile and calls only that profile CLI', async () => {
    config(root); config(profile()); config(path.join(root, 'profiles/other'));
    await ensureHermesPlugin(opts());
    expect(fs.existsSync(path.join(getHermesPluginDir(profile()), '__init__.py'))).toBe(true);
    expect(fs.existsSync(getHermesPluginDir(root))).toBe(false);
    expect(fs.existsSync(getHermesPluginDir(path.join(root, 'profiles/other')))).toBe(false);
    expect(calls.every(call => call.profile === 'work')).toBe(true);
    expect(calls.some(call => call.args[0] === 'plugins' && call.args[1] === 'enable')).toBe(true);
  });
  it('leaves unmanaged same-name plugins alone', async () => {
    config(profile());
    const dir = getHermesPluginDir(profile()); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '__init__.py'), '# mine');
    await ensureHermesPlugin(opts());
    await removeHermesPlugin(opts());
    expect(fs.readFileSync(path.join(dir, '__init__.py'), 'utf8')).toBe('# mine');
    expect(calls).toEqual([]);
  });
  it('respects disabled plugins and leaves unrelated profiles unchanged on removal', async () => {
    config(profile(), 'plugins:\n  disabled: [wmux]\n');
    config(root, 'terminal:\n  client_env_passthrough: [WMUX]\n');
    await ensureHermesPlugin(opts());
    expect(calls).toEqual([]);
    await removeHermesPlugin(opts());
    expect(fs.readFileSync(path.join(root, 'config.yaml'), 'utf8')).toContain('[WMUX]');
    expect(fs.existsSync(path.join(getHermesPluginDir(profile()), '__init__.py'))).toBe(false);
  });
});
