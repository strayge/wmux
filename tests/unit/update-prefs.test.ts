import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeUpdatePrefs, UPDATE_PREFS_KEY } from '../../src/shared/update-prefs';

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  send: vi.fn(),
  request: vi.fn(),
  dialog: vi.fn().mockResolvedValue({ response: 1 }),
  updater: {
    on: vi.fn(),
    checkForUpdates: vi.fn().mockResolvedValue(undefined),
    downloadUpdate: vi.fn().mockResolvedValue(undefined),
    quitAndInstall: vi.fn(),
    autoDownload: true,
    autoInstallOnAppQuit: true,
  },
}));
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => '' },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mocks.send } }] },
  net: { request: mocks.request },
  dialog: { showMessageBox: mocks.dialog },
}));
vi.mock('electron-updater', () => ({ autoUpdater: mocks.updater }));
vi.mock('../../src/main/settings-store', () => ({ loadSettings: () => mocks.settings }));

const PERIOD = 6 * 60 * 60 * 1000;
const release = { tag_name: 'v9.0.0', html_url: 'https://github.com/amirlehmam/wmux/releases/tag/v9.0.0', published_at: '2020-01-01T00:00:00Z' };

function pendingRelease() {
  const request = new EventEmitter() as EventEmitter & { setHeader: () => void; end: () => void };
  request.setHeader = () => {};
  request.end = () => {};
  mocks.request.mockReturnValue(request);
  return () => {
    const response = new EventEmitter() as EventEmitter & { statusCode: number };
    response.statusCode = 200;
    request.emit('response', response);
    response.emit('data', Buffer.from(JSON.stringify(release)));
    response.emit('end');
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.settings = {};
  mocks.updater.checkForUpdates.mockResolvedValue(undefined);
  delete process.env.WMUX_DISABLE_UPDATER;
});
afterEach(() => { vi.useRealTimers(); });

function handler(name: string): (...args: any[]) => any {
  return mocks.updater.on.mock.calls.find(([event]) => event === name)![1];
}

describe('automatic update preference', () => {
  it('defaults legacy/malformed settings to on, with only explicit false opting out', () => {
    for (const value of [undefined, null, {}, { autoCheck: null }, { autoCheck: 0 }]) {
      expect(normalizeUpdatePrefs(value)).toEqual({ autoCheck: true });
    }
    expect(normalizeUpdatePrefs({ autoCheck: false })).toEqual({ autoCheck: false });
  });

  it.each([true, false])('hydrates notify-only timers at startup: %s', async (enabled) => {
    mocks.settings = { [UPDATE_PREFS_KEY]: { autoCheck: enabled } };
    pendingRelease();
    const checker = await import('../../src/main/update-checker');
    checker.initUpdateChecker();
    expect(vi.getTimerCount()).toBe(enabled ? 2 : 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.request).toHaveBeenCalledTimes(enabled ? 1 : 0);
  });

  it('cancels notify timers and discards an in-flight reply, then resumes once', async () => {
    const finish = pendingRelease();
    const checker = await import('../../src/main/update-checker');
    checker.initUpdateChecker();
    await vi.advanceTimersByTimeAsync(5000);
    checker.setUpdateCheckerEnabled(false);
    checker.setUpdateCheckerEnabled(true);
    checker.setUpdateCheckerEnabled(true);
    finish();
    await Promise.resolve();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(2);
    checker.setUpdateCheckerEnabled(false);
    await vi.advanceTimersByTimeAsync(PERIOD);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('hydrates NSIS timers while retaining manual handlers: %s', async (enabled) => {
    mocks.settings = { [UPDATE_PREFS_KEY]: { autoCheck: enabled } };
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    expect(mocks.updater.on).toHaveBeenCalled();
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(vi.getTimerCount()).toBe(enabled ? 1 : 0);
  });

  it('cancels NSIS timers and resumes without duplicate checks', async () => {
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    await Promise.resolve();
    await Promise.resolve();
    updater.setAutoUpdaterEnabled(false);
    await vi.advanceTimersByTimeAsync(PERIOD);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    updater.setAutoUpdaterEnabled(true);
    updater.setAutoUpdaterEnabled(true);
    expect(vi.getTimerCount()).toBe(1);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PERIOD);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('rechecks once after a stale pending NSIS check settles following re-enable', async () => {
    let finish!: () => void;
    mocks.updater.checkForUpdates.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    updater.setAutoUpdaterEnabled(false);
    updater.setAutoUpdaterEnabled(true);
    updater.setAutoUpdaterEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('does not immediately retry a same-generation NSIS check failure', async () => {
    mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(['off', 'manual'])('does not restart a stale NSIS check when %s owns the outcome', async (owner) => {
    let finish!: () => void;
    mocks.updater.checkForUpdates.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    updater.setAutoUpdaterEnabled(false);
    if (owner === 'manual') {
      updater.setAutoUpdaterEnabled(true);
      mocks.updater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '9.0.0' } });
      await expect(updater.requestUpdateNow()).resolves.toEqual({ handled: true });
      expect(updater.getUpdateState().phase).toBe('downloading');
    }
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(owner === 'manual' ? 2 : 1);
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(owner === 'manual' ? 1 : 0);
  });

  it('does not download after an opt-out during release-age lookup, even after re-enable', async () => {
    const finish = pendingRelease();
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    const handling = handler('update-available')({ version: '9.0.0' });
    updater.setAutoUpdaterEnabled(false);
    updater.setAutoUpdaterEnabled(true);
    finish();
    await handling;
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('does not prompt for an automatic download completed after opt-out', async () => {
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    updater.setAutoUpdaterEnabled(false);
    await handler('update-downloaded')({ version: '9.0.0' });
    expect(mocks.dialog).not.toHaveBeenCalled();
    expect(updater.getUpdateState().phase).toBe('ready');
  });

  it('still downloads and confirms a manual install while automatic checks are off', async () => {
    mocks.settings = { [UPDATE_PREFS_KEY]: { autoCheck: false } };
    mocks.updater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '9.0.0' } });
    const updater = await import('../../src/main/updater');
    updater.initAutoUpdater();
    await expect(updater.requestUpdateNow()).resolves.toEqual({ handled: true });
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
    updater.setAutoUpdaterEnabled(false);
    await handler('update-downloaded')({ version: '9.0.0' });
    expect(mocks.dialog).toHaveBeenCalledOnce();
  });

  it('preserves the environment kill switch for both schedulers', async () => {
    process.env.WMUX_DISABLE_UPDATER = '1';
    const updater = await import('../../src/main/updater');
    const checker = await import('../../src/main/update-checker');
    updater.initAutoUpdater();
    checker.initUpdateChecker();
    updater.setAutoUpdaterEnabled(true);
    checker.setUpdateCheckerEnabled(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  });
});
