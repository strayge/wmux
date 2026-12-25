import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const env = vi.hoisted(() => ({ windows: [] as any[], focused: null as any, guests: new Map<string, any>(), owners: new WeakMap<object, any>(), run: vi.fn(async () => ({ tree: 'page', refCount: 0 })) }));
vi.mock('electron', () => ({ app: { isHidden: vi.fn(() => false) }, BrowserWindow: { getFocusedWindow: () => env.focused } }));
import { app } from 'electron';
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: {
  guestFor: (host: any, id: string) => { const guest = env.guests.get(id); return guest && env.owners.get(guest) === host ? guest : undefined; },
  hostForGuest: (guest: object) => [...env.guests.values()].includes(guest) ? env.owners.get(guest) : undefined,
  partitionForGuest: (guest: object) => [...env.guests.values()].includes(guest) ? 'test-partition' : undefined,
} }));
vi.mock('../../src/main/browser-driver', () => ({ runBrowserCommand: env.run }));
import { handleBrowserV2, redactBrowserUrl } from '../../src/main/v2-browser';
const id = (n: number) => `surf-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function host(n: number, panel = false) {
  const row = { surfaceId: id(n), title: `Custom ${n}`, url: 'https://user:pass@example.com/path?token=secret#hash', workspaceId: `ws-${n}`, workspaceName: `Workspace ${n}`, panel };
  const rows = [row];
  const globals = {
    __wmux_listBrowsers: vi.fn(() => rows),
    __wmux_browserWorkspace: vi.fn((caller?: string, ws?: string) => ws === row.workspaceId || caller === `caller-${n}` || (!caller && !ws) ? { workspaceId: row.workspaceId } : null),
    __wmux_keepBrowserRendering: vi.fn(() => true),
    __wmux_openBrowser: vi.fn(() => ({ surfaceId: id(n + 10), workspaceId: row.workspaceId })),
  };
  const win: any = { isDestroyed: () => false, isMinimized: () => false, isVisible: () => true, webContents: { isDestroyed: () => false, executeJavaScript: vi.fn(async (script: string) => Function('window', `return ${script}`)(globals)) } };
  const guest = { isDestroyed: () => false };
  env.owners.set(guest, win.webContents);
  env.windows.push(win); env.guests.set(row.surfaceId, guest);
  return { win, globals, row, rows, guest };
}
function request(method: string, params: any = {}, windows = env.windows): Promise<any> {
  return new Promise(resolve => handleBrowserV2(method, params, result => resolve({ result }), (code, message) => resolve({ error: { code, message } }), windows));
}
beforeEach(() => { vi.clearAllMocks(); vi.mocked(app.isHidden).mockReturnValue(false); env.windows = []; env.focused = null; env.guests.clear(); });
afterEach(() => vi.restoreAllMocks());

it('lists logical tabs across desktop windows without waking sleeping guests', async () => {
  const first = host(1); const second = host(2, true);
  env.guests.clear();
  const reply = await request('browser.list');
  expect(reply.result.browsers).toEqual([first.row, second.row].map(row => ({ ...row, url: 'https://example.com/path' })));
  expect(first.globals.__wmux_keepBrowserRendering).not.toHaveBeenCalled();
  expect(second.globals.__wmux_keepBrowserRendering).not.toHaveBeenCalled();
  expect(env.run).not.toHaveBeenCalled();
});
it('redacts malformed and non-web URLs without returning embedded content', () => {
  expect(redactBrowserUrl('garbage?secret')).toBe('');
  expect(redactBrowserUrl('data:text/plain,secret')).toBe('data:');
  expect(redactBrowserUrl('file:///tmp/test?q=x#token')).toBe('file:///tmp/test');
});
it('routes explicit identity across windows without replacing caller context', async () => {
  host(1); const target = host(2);
  const reply = await request('browser.eval', { surfaceId: id(2), caller: 'caller-1', js: '1+1' });
  expect(reply.result.surfaceId).toBe(id(2));
  expect(env.run).toHaveBeenCalledWith(target.guest, 'browser.eval', expect.objectContaining({ caller: 'caller-1' }), expect.any(Number));
});
it('infers only a sole browser in the caller workspace and never another workspace', async () => {
  const first = host(1); const second = host(2);
  expect((await request('browser.snapshot', { caller: 'caller-2' })).result.surfaceId).toBe(id(2));
  second.rows.push({ ...second.row, surfaceId: id(3) });
  expect((await request('browser.snapshot', { caller: 'caller-2' })).error.message).toMatch(/More than one/);
  expect((await request('browser.snapshot', { caller: 'gone' })).error.message).toMatch(/live caller/);
  expect((await request('browser.snapshot')).error.message).toMatch(/live caller/);
  first.rows.length = 0;
  expect((await request('browser.snapshot', { caller: 'caller-1' })).error.message).toMatch(/No open browser/);
});
it('rejects every implicit mutation including eval before touching a guest', async () => {
  host(1);
  for (const verb of ['click', 'type', 'fill', 'eval', 'navigate', 'back', 'forward', 'reload']) {
    const reply = await request(`browser.${verb}`, { caller: 'caller-1', url: 'https://example.com' });
    expect(reply.error.code).toBe(-32602);
  }
  expect(env.run).not.toHaveBeenCalled();
});
it('rejects closed and duplicate identities rather than guessing', async () => {
  const first = host(1); const other = host(2); other.rows.push(first.row);
  expect((await request('browser.snapshot', { surfaceId: id(1) })).error.message).toMatch(/Duplicate/);
  expect((await request('browser.snapshot', { surfaceId: id(99) })).error.message).toMatch(/Unknown/);
  expect(env.run).not.toHaveBeenCalled();
});
it.each([['win32', 'hidden'], ['darwin', 'hidden'], ['darwin', 'minimized'], ['linux', 'minimized']])('refuses paint-dependent commands for %s %s but still allows snapshots', async (platform, state) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  const { win } = host(1);
  vi.mocked(app.isHidden).mockReturnValue(true);
  win.isVisible = () => state !== 'hidden';
  win.isMinimized = () => state === 'minimized';
  const params = { surfaceId: id(1) };
  for (const method of ['browser.click', 'browser.screenshot']) {
    expect((await request(method, params)).error.message).toMatch(/Restore.*does not need focus/);
  }
  expect(env.run).not.toHaveBeenCalled();
  expect((await request('browser.snapshot', params)).result.surfaceId).toBe(id(1));
});
it.each(['win32', 'darwin'])('routes minimized %s clicks and screenshots to the serialized paint lease', async platform => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  const { win, guest } = host(1);
  win.isVisible = () => false;
  win.isMinimized = () => true;
  for (const method of ['browser.click', 'browser.screenshot']) {
    expect((await request(method, { surfaceId: id(1) })).result.surfaceId).toBe(id(1));
    expect(env.run).toHaveBeenLastCalledWith(guest, method, expect.objectContaining({ surfaceId: id(1) }), expect.any(Number));
  }
});
it('wakes a sleeping logical tab before resolving its guest', async () => {
  const target = host(1); env.guests.clear();
  target.globals.__wmux_keepBrowserRendering.mockImplementation(() => { env.guests.set(id(1), target.guest); return true; });
  expect((await request('browser.screenshot', { surfaceId: id(1) })).result.surfaceId).toBe(id(1));
  expect(target.globals.__wmux_keepBrowserRendering).toHaveBeenCalledWith(id(1), expect.any(Number));
});
it('does not execute against a stale logical tab or guest from another host', async () => {
  const target = host(1);
  target.globals.__wmux_keepBrowserRendering.mockImplementation(() => { target.rows.length = 0; return true; });
  expect((await request('browser.snapshot', { surfaceId: id(1) })).error.message).toMatch(/closed/);
  expect(env.run).not.toHaveBeenCalled();
});
it('refuses a guest replaced while logical readiness is checked', async () => {
  const target = host(1);
  target.globals.__wmux_listBrowsers.mockImplementationOnce(() => target.rows).mockImplementationOnce(() => {
    const replacement = { isDestroyed: () => false };
    env.owners.set(replacement, target.win.webContents);
    env.guests.set(id(1), replacement);
    return target.rows;
  });
  expect((await request('browser.snapshot', { surfaceId: id(1) })).error.message).toMatch(/changed during readiness/);
  expect(env.run).not.toHaveBeenCalled();
});
it('does not acknowledge a command after its exact guest ownership is revoked', async () => {
  host(1);
  env.run.mockImplementationOnce(async () => { env.guests.clear(); return { tree: 'page', refCount: 0 }; });
  expect((await request('browser.snapshot', { surfaceId: id(1) })).error.message).toMatch(/no longer live/);
  expect(env.run).toHaveBeenCalledOnce();
});
it('open always creates fresh tabs without invoking the browser driver', async () => {
  const target = host(1);
  for (let i = 0; i < 2; i++) expect((await request('browser.open', { caller: 'caller-1', url: 'https://example.com' })).result.surfaceId).toBe(id(11));
  expect(target.globals.__wmux_openBrowser).toHaveBeenCalledTimes(2);
  expect(env.run).not.toHaveBeenCalled();
  expect((await request('browser.open', { caller: 'gone', url: 'https://example.com' })).error).toBeDefined();
});
it('only executes globals in explicitly supplied desktop windows', async () => {
  const target = host(1);
  const reply = await new Promise<any>(resolve => handleBrowserV2('browser.list', {}, result => resolve(result), () => resolve(null)));
  expect(reply).toEqual({ browsers: [] });
  expect(target.win.webContents.executeJavaScript).not.toHaveBeenCalled();
});
it('batch requires one explicit identity and does not permit nested retargeting', async () => {
  host(1);
  expect((await request('browser.batch', { commands: [] })).error.code).toBe(-32602);
  expect((await request('browser.batch', { surfaceId: id(1), commands: [{ method: 'browser.eval', params: { js: '1', surfaceId: id(2) } }] })).error.code).toBe(-32602);
  const reply = await request('browser.batch', { surfaceId: id(1), commands: [{ method: 'browser.eval', params: { js: '1' } }] });
  expect(reply.result.surfaceId).toBe(id(1));
  expect(reply.result.results[0].result.surfaceId).toBe(id(1));
});
