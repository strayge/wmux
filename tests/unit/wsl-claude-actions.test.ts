import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyWslClaudeHooks, changeWslIntegration, listWslIntegrations, parseWslDistroList, wslHookCommand, type WslBoundary } from '../../src/main/wsl-claude-hooks';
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
  boundary = { allDistros: vi.fn(async () => ['Ubuntu', 'Stopped', 'docker-desktop']), runningDistros: vi.fn(async () => ['Ubuntu']), claudeSettingsPath: vi.fn(async () => ({ file })) };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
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
    expect(vi.mocked(boundary.claudeSettingsPath).mock.calls.every(([distro]) => distro === 'Ubuntu')).toBe(true);
  });
  it('does not resolve or wake a stopped target for removal', async () => {
    await expect(changeWslIntegration('Stopped', 'status', false, undefined, boundary)).rejects.toThrow('not running');
    expect(boundary.claudeSettingsPath).not.toHaveBeenCalled();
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
