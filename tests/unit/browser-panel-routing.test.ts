import { expect, it, vi } from 'vitest';
const env = vi.hoisted(() => ({ run: vi.fn(async () => ({ text: 'panel' })), guest: null as any, owner: null as any }));
vi.mock('electron', () => ({ BrowserWindow: { getFocusedWindow: () => null } }));
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: {
  guestFor: () => env.guest,
  hostForGuest: (guest: object) => guest === env.guest ? env.owner : undefined,
  partitionForGuest: (guest: object) => guest === env.guest ? 'test-partition' : undefined,
} }));
vi.mock('../../src/main/browser-driver', () => ({ runBrowserCommand: env.run }));
import { handleBrowserV2 } from '../../src/main/v2-browser';
const panelId = 'surf-00000000-0000-4000-8000-000000000001';
const globals = {
  __wmux_listBrowsers: () => [
    { surfaceId: panelId, panel: true, workspaceId: 'ws-1', workspaceName: 'one', title: 'panel', url: 'https://example.com' },
    { surfaceId: 'surf-00000000-0000-4000-8000-000000000002', workspaceId: 'ws-1', workspaceName: 'one', title: 'tab', url: 'about:blank' },
  ],
  __wmux_browserWorkspace: (caller: string) => caller === 'terminal' ? { workspaceId: 'ws-1' } : null,
  __wmux_keepBrowserRendering: () => true,
};
const win: any = { isDestroyed: () => false, webContents: { isDestroyed: () => false, executeJavaScript: async (script: string) => Function('window', `return ${script}`)(globals) } };
const request = (method: string, params: any) => new Promise<any>(resolve => handleBrowserV2(method, params, result => resolve({ result }), (code, message) => resolve({ error: { code, message } }), [win]));
it('does not give a panel priority over other tabs for implicit reads', async () => {
  expect((await request('browser.get_text', { caller: 'terminal' })).error.message).toMatch(/More than one/);
  expect((await request('browser.get_text', { panel: true, caller: 'terminal' })).error.message).toMatch(/browser list.*--surface/);
});
it('a panel is an ordinary explicit browser identity for mutations', async () => {
  env.guest = { isDestroyed: () => false };
  env.owner = win.webContents;
  expect((await request('browser.eval', { surfaceId: panelId, js: '1' })).result.surfaceId).toBe(panelId);
  expect((await request('browser.eval', { panel: true, caller: 'terminal', js: '1' })).error.code).toBe(-32602);
  expect((await request('browser.open', { panel: true, url: 'https://example.com' })).error.code).toBe(-32602);
});
