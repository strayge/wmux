import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyWslClaudeHooks, changeWslIntegration, listWslIntegrations, parseWslDistroList, wslHookCommand, type WslBoundary } from '../../src/main/wsl-claude-hooks';
import * as integrationFile from '../../src/main/integration-file';
import { loadSettings } from '../../src/main/settings-store';
vi.mock('../../src/main/settings-store', () => {
  const settings: Record<string, unknown> = {};
  return { loadSettings: () => settings, saveSetting: (key: string, value: unknown) => { settings[key] = value; return true; } };
});
let home: string;
let file: string;
let boundary: WslBoundary;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wsl-explicit-'));
  file = path.join(home, 'settings.json');
  fs.writeFileSync(file, '{"model":"mine"}');
  boundary = {
    allDistros: vi.fn(async () => ['Ubuntu', 'Stopped', 'docker-desktop']),
    runningDistros: vi.fn(async () => ['Ubuntu']),
    claudeSettingsPath: vi.fn(async () => ({ file })),
    writeSettings: vi.fn(async (_distro, target, before, text) => {
      if ((fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null) !== before) throw new Error('Settings changed since review');
      fs.writeFileSync(target, text);
    }),
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});
describe('explicit WSL hooks', () => {
  it('decodes UTF16 lists and keeps a no-op guard in hook commands', () => {
    expect(parseWslDistroList(Buffer.from('Ubuntu\r\nDebian\r\n', 'utf16le'))).toEqual(['Ubuntu', 'Debian']);
    expect(wslHookCommand('--event Stop')).toContain('[ ! -f');
  });
  it('inspects only running targets, never writes, and exposes stopped targets as unavailable', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const rows = await listWslIntegrations(boundary);
    expect(rows.map(row => row.id)).toEqual(['wsl:Ubuntu', 'wsl:Stopped']);
    expect(rows[1].available).toBe(false);
    expect(rows[1].status!.state).toBe('unavailable');
    expect(rows[1].status!.detail).toContain('will not wake');
    expect(boundary.claudeSettingsPath).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
  it('can create settings in an existing home without inspecting other running distros', async () => {
    fs.unlinkSync(file);
    boundary.runningDistros = async () => ['Ubuntu', 'Stopped'];
    const [target] = await listWslIntegrations(boundary, 'Ubuntu');
    expect(boundary.claudeSettingsPath).toHaveBeenCalledExactlyOnceWith('Ubuntu');
    expect(target.available).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    await changeWslIntegration('Ubuntu', 'status', true, target.status, boundary);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(applyWslClaudeHooks({}));
  });
  it('changes only the selected running distro and verifies removal', async () => {
    const rows = await listWslIntegrations(boundary);
    await changeWslIntegration('Ubuntu', 'status', true, rows[0].status, boundary);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(applyWslClaudeHooks({ model: 'mine' }));
    await changeWslIntegration('Ubuntu', 'status', false, undefined, boundary);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ model: 'mine' });
    expect(boundary.writeSettings).toHaveBeenCalledTimes(2);
    expect(vi.mocked(boundary.writeSettings).mock.calls.every(([distro, target]) => distro === 'Ubuntu' && target === file)).toBe(true);
    expect(vi.mocked(boundary.claudeSettingsPath).mock.calls.every(([distro]) => distro === 'Ubuntu')).toBe(true);
  });
  it('does not resolve or wake a stopped target for removal', async () => {
    await expect(changeWslIntegration('Stopped', 'status', false, undefined, boundary)).rejects.toThrow('not running');
    expect(boundary.claudeSettingsPath).not.toHaveBeenCalled();
  });
  it('rejects changed contents or a changed target after confirmation without writing', async () => {
    const [target] = await listWslIntegrations(boundary, 'Ubuntu');
    fs.writeFileSync(file, '{"model":"changed"}');
    await expect(changeWslIntegration('Ubuntu', 'status', true, target.status, boundary)).rejects.toThrow('changed since confirmation');
    fs.writeFileSync(file, '{"model":"mine"}');
    const other = path.join(home, 'other.json');
    fs.writeFileSync(other, '{"model":"mine"}');
    boundary.claudeSettingsPath = async () => ({ file: other });
    await expect(changeWslIntegration('Ubuntu', 'status', true, target.status, boundary)).rejects.toThrow('changed since confirmation');
    expect(boundary.writeSettings).not.toHaveBeenCalled();
  });
  it('does not remember an installation if the safe writer refuses it', async () => {
    boundary.writeSettings = vi.fn(async () => { throw new Error('Cannot preserve settings metadata'); });
    await expect(changeWslIntegration('Ubuntu', 'status', true, undefined, boundary)).rejects.toThrow('Cannot preserve');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"model":"mine"}');
    expect((await listWslIntegrations(boundary, 'Ubuntu'))[0].status!.state).toBe('absent');
  });
  it('does not claim ownership of unexpected contents returned by the writer', async () => {
    boundary.writeSettings = vi.fn(async (_distro, target, _before, text) => {
      fs.writeFileSync(target, text.replace('mine', 'concurrent edit'));
    });
    await expect(changeWslIntegration('Ubuntu', 'status', true, undefined, boundary)).rejects.toThrow('changed during verification');
    expect((await listWslIntegrations(boundary, 'Ubuntu'))[0].status!.state).toBe('legacy');
  });
  it.each([true, false])('does not receipt an edit between exact verification and saving ownership (install=%s)', async install => {
    if (!install) await changeWslIntegration('Ubuntu', 'status', true, undefined, boundary);
    const edited = applyWslClaudeHooks({ model: 'mine' });
    edited.hooks.Stop[0].hooks.push({ type: 'command', command: 'my-own-hook' });
    const concurrent = JSON.stringify(edited);
    let written = false;
    boundary.writeSettings = vi.fn(async (_distro, target, _before, text) => {
      fs.writeFileSync(target, text);
      written = true;
    });
    const read = integrationFile.readIntegrationFile;
    vi.spyOn(integrationFile, 'readIntegrationFile').mockImplementation((target, followLinks) => {
      const verified = read(target, followLinks);
      if (target === file && written) {
        written = false;
        fs.writeFileSync(file, concurrent);
      }
      return verified;
    });
    await expect(changeWslIntegration('Ubuntu', 'status', install, undefined, boundary)).rejects.toThrow('Could not verify WSL');
    expect((await listWslIntegrations(boundary, 'Ubuntu'))[0].status!.state).toBe('conflict');
    if (!install) expect((loadSettings().integrationOwnership as Record<string, string>)[`wsl:${file}`]).toBeUndefined();
    await expect(changeWslIntegration('Ubuntu', 'status', false, undefined, boundary)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(concurrent);
    expect(boundary.writeSettings).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('rejects compact settings whose generated output exceeds the shared limit (install=%s)', async install => {
    const settings = { entries: Array(350_000).fill(0) };
    const raw = JSON.stringify(install ? settings : applyWslClaudeHooks(settings));
    fs.writeFileSync(file, raw);
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(integrationFile.MAX_INTEGRATION_FILE_BYTES);
    await expect(changeWslIntegration('Ubuntu', 'status', install, undefined, boundary)).rejects.toThrow('exceed the 2 MiB');
    expect(boundary.writeSettings).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(loadSettings().integrationOwnership ?? {}).not.toHaveProperty([`wsl:${file}`]);
  });
  it('measures generated UTF-8 bytes rather than JavaScript string length', async () => {
    const settings = { note: 'é'.repeat((integrationFile.MAX_INTEGRATION_FILE_BYTES - 1024) / 2) };
    const raw = JSON.stringify(settings);
    const generated = JSON.stringify(applyWslClaudeHooks(settings), null, 2) + '\n';
    fs.writeFileSync(file, raw);
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(integrationFile.MAX_INTEGRATION_FILE_BYTES);
    expect(generated.length).toBeLessThan(integrationFile.MAX_INTEGRATION_FILE_BYTES);
    expect(Buffer.byteLength(generated, 'utf8')).toBeGreaterThan(integrationFile.MAX_INTEGRATION_FILE_BYTES);
    await expect(changeWslIntegration('Ubuntu', 'status', true, undefined, boundary)).rejects.toThrow('exceed the 2 MiB');
    expect(boundary.writeSettings).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });
  it('refuses edited hooks and paths resolving outside a distro', async () => {
    await changeWslIntegration('Ubuntu', 'status', true, undefined, boundary);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsed.hooks.Stop[0].hooks.push({ type: 'command', command: 'my-own-hook' });
    fs.writeFileSync(file, JSON.stringify(parsed));
    await expect(changeWslIntegration('Ubuntu', 'status', false, undefined, boundary)).rejects.toThrow('Changed since wmux installed');
    boundary.claudeSettingsPath = vi.fn(async () => ({ outside: 'C:\\Users\\me\\settings.json' }));
    await expect(changeWslIntegration('Ubuntu', 'status', true, undefined, boundary)).rejects.toThrow('unavailable');
  });
});
