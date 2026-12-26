import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { changeIntegration, inspectLocalIntegration } from '../../src/main/agent-integration';
import { configureAgent, confirmIntegration } from '../../src/main/agent-integration-actions';
import { loadSettings, saveSetting } from '../../src/main/settings-store';
import { integrationT } from '../../src/main/agent-integration-i18n';
import { listWslIntegrations } from '../../src/main/wsl-claude-hooks';
import * as claude from '../../src/main/claude-context';

const dialog = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock('electron', () => ({ dialog }));
vi.mock('../../src/main/agent-integration', () => ({ inspectLocalIntegration: vi.fn(), changeIntegration: vi.fn() }));
vi.mock('../../src/main/wsl-claude-hooks', () => ({ listWslIntegrations: vi.fn() }));
vi.mock('../../src/main/settings-store', () => ({ loadSettings: vi.fn(), saveSetting: vi.fn() }));
const owner = () => ({} as BrowserWindow);
const target = { id: 'hermes:dev', name: 'Hermes (dev)', available: true, status: {
  paths: ['dev/plugin.yaml', 'dev/config.yaml'], state: 'absent' as const, revision: 'before', detail: 'Runs hermes plugins enable wmux',
} };
const install = () => confirmIntegration(target.id, 'status', true, owner);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(loadSettings).mockReturnValue({});
  vi.mocked(inspectLocalIntegration).mockImplementation(id => id === target.id ? target : undefined);
  dialog.showMessageBox.mockResolvedValue({ response: 1 });
});

describe('explicit integration consent', () => {
  it('prevents a second window from racing a profile change; failure releases the gate', async () => {
    let reject!: (e: Error) => void;
    vi.mocked(changeIntegration).mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
    const first = install();
    await vi.waitFor(() => expect(changeIntegration).toHaveBeenCalledOnce());
    await expect(confirmIntegration(target.id, 'status', false, owner)).rejects.toThrow('in progress');
    await expect(configureAgent('automaticStatus', false, owner)).rejects.toThrow('in progress');
    reject(new Error('CLI failed'));
    await expect(first).rejects.toThrow('CLI failed');
    await expect(install()).resolves.toBe(true);
    expect(changeIntegration).toHaveBeenCalledTimes(2);
  });
  it('allows cleanup when Hermes failed to enable the installed plugin', async () => {
    const status = { ...target.status, state: 'pending' as const };
    vi.mocked(inspectLocalIntegration).mockReturnValue({ ...target, status });
    await expect(install()).rejects.toThrow('unavailable');
    await confirmIntegration(target.id, 'status', false, owner);
    expect(changeIntegration).toHaveBeenCalledExactlyOnceWith(target.id, 'status', false, status);
  });
  it('defaults to cancel, discloses paths and passes only the exact reviewed snapshot', async () => {
    dialog.showMessageBox.mockResolvedValueOnce({ response: 0 });
    expect(await install()).toBe(false);
    expect(changeIntegration).not.toHaveBeenCalled();
    const options = dialog.showMessageBox.mock.calls[0][1];
    expect(options).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['Cancel', 'Install'], message: 'Install Hermes (dev) status integration?' });
    for (const text of [...target.status.paths, target.status.detail]) expect(options.detail).toContain(text);
    await install();
    expect(changeIntegration).toHaveBeenCalledExactlyOnceWith(target.id, 'status', true, target.status);
  });
  it.each([
    [true, 'status', 'settings.agents.confirm.installStatus'],
    [true, 'instructions', 'settings.agents.confirm.installInstructions'],
    [false, 'status', 'settings.agents.confirm.removeStatus'],
    [false, 'instructions', 'settings.agents.confirm.removeInstructions'],
  ] as const)('uses trusted localized text for install=%s, feature=%s while preserving live names and paths', async (adding, feature, messageKey) => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'fr' });
    const t = integrationT();
    const entry = { ...target.status, state: adding ? 'absent' as const : 'installed' as const, paths: ['dev/$&-日本語/config.yaml'] };
    const name = 'Hermes ($&-日本語)';
    vi.mocked(inspectLocalIntegration).mockReturnValue({ ...target, name, [feature]: entry });
    await confirmIntegration(target.id, feature, adding, owner);
    expect(dialog.showMessageBox.mock.calls[0][1]).toEqual({
      type: 'question', buttons: [t('settings.agents.confirm.cancel'), t(adding ? 'settings.agents.confirm.install' : 'settings.agents.confirm.remove')],
      defaultId: 0, cancelId: 0, noLink: true,
      message: t(messageKey).replace('{agent}', () => name),
      detail: [t(adding ? 'settings.agents.confirm.installScope' : 'settings.agents.confirm.removeScope'), entry.detail, entry.paths[0], t('settings.agents.restart')].join('\n\n'),
    });
    expect(changeIntegration).toHaveBeenCalledExactlyOnceWith(target.id, feature, adding, entry);
  });
  it('discloses the exact Claude privacy warning only when installing Claude status hooks', async () => {
    vi.mocked(saveSetting).mockReturnValue(true);
    await configureAgent('claudeStatus', false, owner);
    const privacy = 'Claude hooks can send prompt and notification text, file paths and task descriptions to wmux.';
    for (const [feature, adding] of [['status', true], ['instructions', true], ['status', false]] as const) {
      const entry = { paths: ['claude/settings.json'], state: adding ? 'absent' as const : 'installed' as const };
      vi.mocked(inspectLocalIntegration).mockReturnValue({ id: 'claude', name: 'Claude Code', available: true, [feature]: entry });
      await confirmIntegration('claude', feature, adding, owner);
      const options = dialog.showMessageBox.mock.calls.at(-1)![1];
      expect(options.detail.includes(privacy)).toBe(feature === 'status' && adding);
      expect(options.detail).toContain(entry.paths[0]);
    }
  });
  it('does not let Windows hooks block enabling scoped status in WSL', async () => {
    vi.spyOn(claude, 'claudePluginIssue').mockReturnValue('Existing persistent hooks');
    const platform = vi.spyOn(process, 'platform', 'get');
    vi.mocked(saveSetting).mockReturnValue(true);
    try {
      platform.mockReturnValue('darwin');
      await expect(configureAgent('claudeStatus', true, owner)).rejects.toThrow('Existing persistent hooks');
      platform.mockReturnValue('win32');
      await configureAgent('claudeStatus', true, owner);
      expect(saveSetting).toHaveBeenCalledOnce();
      expect(changeIntegration).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
  it('resolves WSL paths in main and includes the same Claude privacy disclosure', async () => {
    const id = 'wsl:Ubuntu';
    const status = { paths: ['/home/user/.claude/settings.json'], state: 'absent' as const, detail: 'Live WSL detail' };
    vi.mocked(listWslIntegrations).mockResolvedValue([{ id, name: 'Claude Code (Ubuntu)', available: true, status }]);
    await confirmIntegration(id, 'status', true, owner);
    expect(listWslIntegrations).toHaveBeenCalledExactlyOnceWith(undefined, 'Ubuntu');
    const options = dialog.showMessageBox.mock.calls[0][1];
    expect(options.detail).toContain(integrationT()('settings.agents.confirm.claudePrivacy'));
    expect(options.detail).toContain(status.paths[0]);
    expect(options.detail).toContain(status.detail);
    expect(changeIntegration).toHaveBeenCalledExactlyOnceWith(id, 'status', true, status);
  });
  it('localizes overlapping changes and preference failures without authorizing edits', async () => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'fr' });
    const t = integrationT();
    vi.mocked(saveSetting).mockReturnValue(true);
    await configureAgent('claudeStatus', true, owner);
    vi.mocked(inspectLocalIntegration).mockReturnValue({ id: 'claude', name: 'Claude Code', available: true, status: target.status });
    await expect(confirmIntegration('claude', 'status', true, owner)).rejects.toThrow(t('settings.agents.error.localActive'));
    await expect(configureAgent('constructor' as never, true, owner)).rejects.toThrow(t('settings.agents.error.invalidPreference'));
    vi.mocked(saveSetting).mockReturnValue(false);
    await expect(configureAgent('automaticStatus', false, owner)).rejects.toThrow(t('settings.agents.error.savePreferences'));
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(changeIntegration).not.toHaveBeenCalled();
  });
  it('rechecks the owner after confirmation and rejects forged or unsupported changes', async () => {
    const window = vi.fn(owner).mockImplementationOnce(owner).mockImplementationOnce(() => { throw Error('locked'); });
    await expect(confirmIntegration(target.id, 'status', true, window)).rejects.toThrow('locked');
    await expect(confirmIntegration('../user', 'status', true, owner)).rejects.toThrow();
    await expect(confirmIntegration(target.id, 'instructions', true, owner)).rejects.toThrow();
    await expect(configureAgent('constructor' as never, true, owner)).rejects.toThrow();
    expect(changeIntegration).not.toHaveBeenCalled();
    expect(saveSetting).not.toHaveBeenCalled();
  });
  it('keeps Native Pi instructions independent of legacy integration files', async () => {
    vi.mocked(inspectLocalIntegration).mockReturnValue({ id: 'pi', name: 'Pi', available: true, localIssue: 'Review existing integration.', status: { paths: ['pi.js'], state: 'legacy' } });
    vi.mocked(saveSetting).mockReturnValue(true);
    await expect(configureAgent('piInstructions', true, owner)).resolves.toMatchObject({ piInstructions: true });
    expect(inspectLocalIntegration).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(changeIntegration).not.toHaveBeenCalled();
    await expect(configureAgent('piStatus' as never, true, owner)).rejects.toThrow('Invalid');
    vi.mocked(saveSetting).mockReturnValue(false);
    await expect(configureAgent('automaticStatus', false, owner)).rejects.toThrow('save');
  });
  it.each(['status', 'instructions'] as const)('confirms Pi %s install and removal while Native Pi instructions are on', async feature => {
    vi.mocked(saveSetting).mockReturnValue(true);
    await configureAgent('piInstructions', true, owner);
    for (const adding of [true, false]) {
      const entry = { paths: [`pi/${feature}`], state: adding ? 'absent' as const : 'installed' as const };
      vi.mocked(inspectLocalIntegration).mockReturnValue({ id: 'pi', name: 'Pi', available: true, [feature]: entry });
      await expect(confirmIntegration('pi', feature, adding, owner)).resolves.toBe(true);
      expect(dialog.showMessageBox.mock.calls.at(-1)![1]).toMatchObject({ defaultId: 0, cancelId: 0 });
      expect(dialog.showMessageBox.mock.calls.at(-1)![1].detail).toContain(entry.paths[0]);
      expect(changeIntegration).toHaveBeenLastCalledWith('pi', feature, adding, entry);
    }
  });
  it.each(['status', 'instructions'] as const)('preserves Pi %s conflicts without confirmation or writes', async feature => {
    vi.mocked(inspectLocalIntegration).mockReturnValue({ id: 'pi', name: 'Pi', available: true, [feature]: { paths: [`pi/${feature}`], state: 'conflict' } });
    await expect(confirmIntegration('pi', feature, true, owner)).rejects.toThrow();
    await expect(confirmIntegration('pi', feature, false, owner)).rejects.toThrow();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(changeIntegration).not.toHaveBeenCalled();
  });
});
