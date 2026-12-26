import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

const electron = vi.hoisted(() => ({ windows: [] as any[], focused: null as any }));
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => electron.windows,
    getFocusedWindow: () => electron.focused,
  },
}));

import { handleBridgeV2 } from '../../src/main/v2-bridge';

function windowWith(id: number, surfaces: Record<string, string> = {}) {
  const create = vi.fn(() => ({ surfaceId: 'surf-new', paneId: 'pane-new' }));
  const list = vi.fn(() => []);
  const locate = vi.fn((surfaceId: string) => surfaces[surfaceId] ? { workspaceId: surfaces[surfaceId] } : null);
  const executeJavaScript = vi.fn(async (script: string) => runInNewContext(script, {
    window: { __wmux_locateSurface: locate, __wmux_createSurface: create, __wmux_listPanes: list },
  }));
  return { id, isDestroyed: () => false, webContents: { id, executeJavaScript }, create, list, locate };
}

function request(method: string, params: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    expect(handleBridgeV2(method, params, resolve, (code, message) => resolve({ code, message }))).toBe(true);
  });
}

beforeEach(() => {
  electron.windows = [];
  electron.focused = null;
});

describe('surface.create implicit caller routing', () => {
  it.each([1, 2])('does not dispatch creation for an unknown caller with %i windows', async (count) => {
    electron.windows = Array.from({ length: count }, (_, i) => windowWith(i + 1));
    electron.focused = electron.windows[count - 1];

    expect(await request('surface.create', { type: 'markdown', caller: 'surf-gone' }))
      .toEqual({ code: -32000, message: 'Calling surface not found' });
    for (const win of electron.windows) expect(win.create).not.toHaveBeenCalled();
  });

  it('does not turn a failed caller probe into creation in the focused window', async () => {
    const win = windowWith(1);
    win.webContents.executeJavaScript.mockRejectedValue(new Error('renderer reloading'));
    electron.windows = [win];
    electron.focused = win;

    expect(await request('surface.create', { caller: 'surf-gone', type: 'markdown' }))
      .toEqual({ code: -32000, message: 'Calling surface not found' });
    expect(win.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(win.create).not.toHaveBeenCalled();
  });

  it('routes to the caller window without pinning creation to a possibly stale workspace', async () => {
    const focused = windowWith(1);
    const home = windowWith(2, { 'surf-caller': 'ws-background' });
    electron.windows = [focused, home];
    electron.focused = focused;
    const params = { type: 'markdown', caller: 'surf-caller' };

    expect(await request('surface.create', params)).toHaveProperty('surfaceId', 'surf-new');
    expect(focused.create).not.toHaveBeenCalled();
    expect(home.create).toHaveBeenCalledWith(params);
  });

  it('rejects a malformed caller before looking up a window', async () => {
    const win = windowWith(1);
    electron.windows = [win];
    expect(await request('surface.create', { caller: 123 })).toMatchObject({ code: -32602 });
    expect(win.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('preserves unknown-caller fallback for other caller-scoped RPCs', async () => {
    const win = windowWith(1);
    electron.windows = [win];
    electron.focused = win;

    expect(await request('pane.list', { caller: 'surf-gone' })).toEqual({ panes: [] });
    expect(win.list).toHaveBeenCalledWith(undefined);
  });
});
