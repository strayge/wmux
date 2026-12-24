import { EventEmitter, once } from 'events';
import http from 'http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
const owners = vi.hoisted(() => new WeakMap<object, any>());
vi.mock('electron', () => ({ app: { isHidden: () => false } }));
vi.mock('../../src/main/browser-views', async (original) => ({
  ...await original<typeof import('../../src/main/browser-views')>(),
  browserViews: { paintWindow: (guest: object) => owners.get(guest)?.window },
}));
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: {
  hostForGuest: (guest: object) => owners.get(guest),
  partitionForGuest: (guest: object) => owners.has(guest) ? 'test-partition' : undefined,
} }));
import { startBrowserProxy, isAllowedCdpHost, isAllowedCdpOrigin } from '../../src/main/cdp-proxy';

function guest(id = 42) {
  const wc = new EventEmitter() as EventEmitter & Record<string, any>;
  let attached = false;
  const debuggerApi = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(() => { attached = true; }),
    detach: vi.fn(() => { attached = false; debuggerApi.emit('detach', {}, 'detached'); }),
    sendCommand: vi.fn(async () => ({ value: id })),
  });
  Object.assign(wc, {
    id, isDestroyed: () => false, getTitle: () => `page ${id}`,
    getURL: () => `https://page-${id}.test/`, getUserAgent: () => 'test', isDevToolsOpened: () => false,
    debugger: debuggerApi, insertText: vi.fn(async () => {}), sendInputEvent: vi.fn(),
    reload: vi.fn(), reloadIgnoringCache: vi.fn(),
  });
  owners.set(wc, { window: { isDestroyed: () => false, isMinimized: () => false, isVisible: () => true },
    isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async () => 'epoch') });
  return wc;
}
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach(stop => stop()); });
async function start(wc = guest()) {
  const proxy = await startBrowserProxy(wc as unknown as Electron.WebContents);
  stops.push(proxy.stop);
  return { ...proxy, wc };
}
async function connect(endpoint: string, headers?: Record<string, string>) {
  const ws = new WebSocket(endpoint, { headers });
  await once(ws, 'open');
  return ws;
}
async function command(ws: WebSocket, method: string, params = {}, sessionId?: string) {
  const response = new Promise<any>(resolve => {
    const onMessage = (data: WebSocket.RawData) => {
      const msg = JSON.parse(data.toString());
      if (msg.id !== 1) return;
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
  });
  ws.send(JSON.stringify({ id: 1, method, params, sessionId }));
  return response;
}
async function rejected(endpoint: string, headers?: Record<string, string>) {
  const ws = new WebSocket(endpoint, { headers });
  await expect(once(ws, 'open')).rejects.toThrow();
}

describe('guest browser capabilities', () => {
  it('uses unique ephemeral endpoints without public discovery or unauthenticated paths', async () => {
    const a = await start();
    const b = await start(guest(43));
    expect(a.endpoint).not.toBe(b.endpoint);
    expect(a.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9]{64}$/);
    const url = new URL(a.endpoint);
    const status = await new Promise(resolve => http.get(`http://${url.host}/json/version`, res => { res.resume(); resolve(res.statusCode); }));
    expect(status).toBe(404);
    await rejected(a.endpoint.replace(/[^/]+$/, '1'));
    await rejected(a.endpoint + '?token=other');
    await rejected(a.endpoint, { Origin: 'https://evil.test' });
    await rejected(a.endpoint, { Host: 'evil.test' });
    expect(a.wc.debugger.attach).not.toHaveBeenCalled();
  });
  it('translates one target/session and attaches only for page commands', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    const targets = await command(ws, 'Target.getTargets');
    const targetId = targets.result.targetInfos[0].targetId;
    const attach = await command(ws, 'Target.attachToTarget', { targetId, flatten: true });
    const sessionId = attach.result.sessionId;
    expect(p.wc.debugger.attach).not.toHaveBeenCalled();
    expect(await command(ws, 'Runtime.evaluate', { expression: '1' }, sessionId)).toEqual({ id: 1, result: { value: 42 }, sessionId });
    expect(p.wc.debugger.attach).toHaveBeenCalledTimes(1);
    expect((await command(ws, 'Target.activateTarget', { targetId: 'other' })).error).toBeTruthy();
    expect((await command(ws, 'Runtime.evaluate', {}, 'other')).error).toBeTruthy();
    expect(p.wc.debugger.sendCommand).toHaveBeenCalledTimes(1);
    ws.terminate();
  });
  it('routes text/keys/reload to guest methods, never raw focus-routed CDP', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    await command(ws, 'Input.insertText', { text: 'hello' });
    await command(ws, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a' });
    await command(ws, 'Page.reload');
    expect(p.wc.insertText).toHaveBeenCalledWith('hello');
    expect(p.wc.sendInputEvent).toHaveBeenCalledTimes(2);
    expect(p.wc.reload).toHaveBeenCalledOnce();
    for (const method of ['Input.imeSetComposition', 'Input.synthesizeTapGesture', 'Browser.crash', 'Target.attachToBrowserTarget']) {
      expect((await command(ws, method)).error).toBeTruthy();
    }
    expect((await command(ws, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab' })).error).toBeTruthy();
    expect(p.wc.debugger.sendCommand).not.toHaveBeenCalled();
    ws.terminate();
  });
  it('rechecks native window visibility after driver startup without blocking reads', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    const win = { isDestroyed: () => false, isMinimized: () => false, isVisible: () => false };
    owners.get(p.wc).window = win;
    expect((await command(ws, 'Page.captureScreenshot')).error.message).toMatch(/Restore/);
    expect((await command(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })).error.message).toMatch(/Restore/);
    expect(p.wc.debugger.sendCommand).not.toHaveBeenCalled();
    expect((await command(ws, 'Runtime.evaluate', { expression: '1' })).result.value).toBe(42);
    win.isVisible = () => true;
    expect((await command(ws, 'Page.captureScreenshot')).result.value).toBe(42);
    ws.terminate();
  });
  it('cancels a press if the paint window disappears during preflight', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    p.wc.capturePage = async () => ({ isEmpty: () => false });
    p.wc.executeJavaScriptInIsolatedWorld = async () => {
      owners.get(p.wc).window = undefined;
      return true;
    };
    const press = { type: 'mousePressed', button: 'left', x: 2, y: 3 };
    expect((await command(ws, 'Input.dispatchMouseEvent', press)).error.message).toMatch(/Restore/);
    expect(p.wc.debugger.sendCommand).not.toHaveBeenCalled();
    ws.terminate();
  });
  it('requires an exact registered owner and rejects ownership changes during a command', async () => {
    const unowned = guest();
    owners.delete(unowned);
    await expect(startBrowserProxy(unowned as unknown as Electron.WebContents)).rejects.toThrow(/owned guest/);
    const p = await start();
    const ws = await connect(p.endpoint);
    p.wc.debugger.sendCommand.mockImplementationOnce(async () => {
      owners.set(p.wc, { isDestroyed: () => false });
      return {};
    });
    expect((await command(ws, 'Runtime.evaluate')).error.message).toMatch(/revoked/);
    expect((await command(ws, 'Runtime.evaluate')).error.message).toMatch(/revoked/);
    expect(p.wc.debugger.sendCommand).toHaveBeenCalledOnce();
  });
  it('refuses mouse input when a main document changes during cold paint', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    p.wc.capturePage = vi.fn(async () => {
      p.wc.emit('did-navigate');
      return { isEmpty: () => false };
    });
    expect((await command(ws, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })).error.message).toMatch(/document changed/);
    expect(p.wc.debugger.sendCommand).not.toHaveBeenCalled();
  });
  it('rejects startup if the guest is destroyed during listen', async () => {
    const wc = guest();
    const pending = startBrowserProxy(wc as unknown as Electron.WebContents);
    wc.emit('destroyed');
    await expect(pending).rejects.toThrow(/revoked/);
  });
  it('revokes on client disconnect rather than letting an old endpoint reconnect', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    await command(ws, 'Runtime.evaluate');
    const closed = once(ws, 'close');
    ws.close();
    await closed;
    await rejected(p.endpoint);
    expect(p.wc.debugger.detach).toHaveBeenCalledOnce();
  });
  it('refuses another debugger and does not detach it on stop', async () => {
    const wc = guest();
    wc.debugger.attach();
    const p = await start(wc);
    const ws = await connect(p.endpoint);
    expect((await command(ws, 'Runtime.evaluate')).error.message).toMatch(/already in use/);
    p.stop();
    expect(wc.debugger.detach).not.toHaveBeenCalled();
  });
  it('revokes on detach/destruction and never allows two socket owners', async () => {
    const p = await start();
    const ws = await connect(p.endpoint);
    await rejected(p.endpoint);
    await command(ws, 'Runtime.evaluate');
    const closed = once(ws, 'close');
    p.wc.debugger.emit('detach', {}, 'replaced_with_devtools');
    await closed;
    expect(p.wc.debugger.detach).not.toHaveBeenCalled();
    await rejected(p.endpoint);
    const other = await start();
    const otherWs = await connect(other.endpoint);
    const otherClosed = once(otherWs, 'close');
    other.wc.emit('destroyed');
    await otherClosed;
  });
});

describe('request guards', () => {
  it('accepts native loopback authorities but no browser origins or malformed hosts', () => {
    for (const host of ['127.0.0.1:123', 'localhost:123', '[::1]:123', undefined]) expect(isAllowedCdpHost(host)).toBe(true);
    for (const host of ['evil.test', '[::1]evil', 'localhost:abc', '127.0.0.1:123:4']) expect(isAllowedCdpHost(host)).toBe(false);
    expect(isAllowedCdpOrigin(undefined)).toBe(true);
    for (const origin of ['null', 'https://evil.test', 'devtools://devtools']) expect(isAllowedCdpOrigin(origin)).toBe(false);
  });
});
