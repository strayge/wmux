import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isHidden: vi.fn(() => false) }, BaseWindow: vi.fn(), BrowserWindow: { fromWebContents: vi.fn() }, WebContentsView: vi.fn(), session: {} }));
import { app, BaseWindow, WebContentsView } from 'electron';
import { BrowserProfiles } from '../../src/main/browser-profiles';
import { BrowserViews } from '../../src/main/browser-views';
import { IPC_CHANNELS } from '../../src/shared/types';

const id = 'surf-12345678-1234-4234-8234-123456789abc';
const slot = '12345678-1234-4234-8234-123456789abc';
const nextSlot = '12345678-1234-4234-8234-123456789abd';
const url = 'https://example.com/a';
const visible = { mode: 'visible', x: 10, y: 20, width: 300, height: 200 } as const;
const history = { entries: [{ url, title: 'a' }, { url: 'https://example.com/b', title: 'b' }], index: 0 };

function fixture() {
  const profile = {
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    clearStorageData: vi.fn().mockResolvedValue(undefined), clearCache: vi.fn().mockResolvedValue(undefined),
  };
  const profiles = new BrowserProfiles(() => profile as any);
  const guests: any[] = [];
  const nativeViews: any[] = [];
  const host = Object.assign(new EventEmitter(), {
    isDestroyed: vi.fn(() => false), send: vi.fn(), getZoomFactor: vi.fn(() => 2),
    focus: vi.fn(() => { for (const guest of guests) guest.focused = false; }),
  }) as any;
  const window = Object.assign(new EventEmitter(), {
    webContents: host, isDestroyed: () => false, isMinimized: () => false, isVisible: () => true, getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  }) as any;
  const views = new BrowserViews(profiles, (sender) => sender === host ? window : null);
  let creating: ((guest: any) => void) | undefined;
  vi.mocked(WebContentsView).mockImplementation(function (options: any) {
    let entries: any[] = [];
    let index = 0;
    let currentUrl = '';
    const image: any = { isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toJPEG: vi.fn(() => Buffer.from('snapshot')) };
    image.resize = vi.fn(() => image);
    const guest = Object.assign(new EventEmitter(), {
      id: guests.length + 100, session: options.webPreferences.session,
      focused: false, isFocused: vi.fn(function (this: any) { return this.focused; }), isDestroyed: vi.fn(() => false),
      getURL: () => currentUrl, getTitle: () => 'page', isLoading: () => false,
      getZoomFactor: vi.fn(() => 1), setZoomFactor: vi.fn(),
      loadURL: vi.fn((value: string) => { currentUrl = value; entries = [{ url: value, title: 'page' }]; index = 0; return Promise.resolve(); }),
      executeJavaScript: vi.fn().mockResolvedValue(undefined), capturePage: vi.fn().mockResolvedValue(image),
      closeDevTools: vi.fn(), reload: vi.fn(), stop: vi.fn(), inspectElement: vi.fn(),
      focus: vi.fn(function (this: any) { this.focused = true; }),
      cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn(), close: vi.fn(),
      navigationHistory: {
        getAllEntries: () => entries, getActiveIndex: () => index, canGoBack: () => index > 0, canGoForward: () => index < entries.length - 1,
        goBack: vi.fn(), goForward: vi.fn(),
        restore: vi.fn((h: any) => { entries = h.entries; index = h.index; currentUrl = entries[index].url; return Promise.resolve(); }),
      },
    }) as any;
    guest.close.mockImplementation(() => { guest.isDestroyed.mockReturnValue(true); guest.emit('destroyed'); });
    const setBounds = vi.fn();
    const view = { webContents: guest, setVisible: vi.fn(), setBounds, getBounds: () => setBounds.mock.calls.at(-1)?.[0], image };
    guests.push(guest);
    nativeViews.push(view);
    creating?.(guest);
    return view as any;
  });
  return { views, profiles, profile, host, window, guests, nativeViews, onCreate: (callback: (guest: any) => void) => { creating = callback; } };
}

beforeEach(() => vi.clearAllMocks());

describe('main-owned browser view lifecycle', () => {
  it('creates a hidden, hardened guest in its profile before initial navigation', async () => {
    const f = fixture();
    f.onCreate((guest) => {
      expect(f.views.isCreating(guest)).toBe(true);
      expect(f.views.isCreating(guest)).toBe(true);
      expect(f.views.isCreating({ session: {}, isDestroyed: () => false } as any)).toBe(false);
      expect(f.views.isCreating({ session: guest.session, isDestroyed: () => false } as any)).toBe(false);
    });
    const state = await f.views.mountView(f.host, id, slot, url);
    const guest = f.guests[0];
    const prefs = vi.mocked(WebContentsView).mock.calls[0][0]!.webPreferences!;
    expect(prefs).toMatchObject({ session: f.profile, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false, contextIsolation: true, webSecurity: true, webviewTag: false,
      backgroundThrottling: false, focusOnNavigation: false, autoplayPolicy: 'document-user-activation-required' });
    expect(prefs).not.toHaveProperty('preload');
    expect(prefs).not.toHaveProperty('partition');
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(false);
    expect(f.nativeViews[0].setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 1024, height: 768 });
    expect(f.window.contentView.addChildView).toHaveBeenCalledBefore(f.nativeViews[0].setBounds);
    expect(f.nativeViews[0].setBounds).toHaveBeenCalledBefore(f.nativeViews[0].setVisible);
    expect(f.nativeViews[0].setVisible).toHaveBeenCalledBefore(guest.loadURL);
    expect(f.profiles.hostForGuest(guest)).toBe(f.host);
    expect(f.views.isCreating(guest)).toBe(false);
    expect(state.guestId).toBe(guest.id);
    expect(f.host.send).toHaveBeenCalledWith(IPC_CHANNELS.BROWSER_VIEW_EVENT, id, slot, { type: 'state', state });
    expect(guest.executeJavaScript).not.toHaveBeenCalled();
    guest.emit('dom-ready');
    expect(guest.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('__wmuxPopupBridge'));
  });

  it('retains the native page across remounts and ignores stale slot work', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url, history);
    await f.views.layoutView(f.host, id, slot, visible);
    const state = await f.views.mountView(f.host, id, nextSlot, 'https://example.com/ignored');
    expect(f.guests).toHaveLength(1);
    expect(state.url).toBe(url);
    expect(f.guests[0].loadURL).not.toHaveBeenCalled();
    expect(f.guests[0].navigationHistory.restore).toHaveBeenCalledOnce();
    await f.views.commandView(f.host, id, slot, { type: 'release' });
    await f.views.layoutView(f.host, id, slot, visible);
    await f.views.commandView(f.host, id, slot, { type: 'navigate', url: 'https://evil.example' });
    await f.views.hibernateView(f.host, id);
    expect(f.guests[0].close).not.toHaveBeenCalled();
    expect(f.guests[0].loadURL).not.toHaveBeenCalled();
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(false);
    await f.views.layoutView(f.host, id, nextSlot, visible);
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(true);
  });

  it('binds synchronously, releases immediately, and hibernates only an unbound guest', async () => {
    const f = fixture();
    const mounting = f.views.mountView(f.host, id, slot, url, history);
    const releasing = f.views.commandView(f.host, id, slot, { type: 'release' });
    await f.views.hibernateView(f.host, id);
    await Promise.all([mounting, releasing]);
    expect(f.guests[0].close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
    expect(f.profile.clearStorageData).not.toHaveBeenCalled();
    await f.views.mountView(f.host, id, nextSlot, 'https://example.com/ignored');
    expect(f.guests).toHaveLength(2);
    expect(f.guests[1].session).toBe(f.guests[0].session);
    expect(f.guests[1].navigationHistory.restore).toHaveBeenCalledWith(history);
    await f.profiles.retire(f.host, id);
    expect(f.guests[1].close).toHaveBeenCalledOnce();
    expect(f.profile.clearStorageData).toHaveBeenCalledOnce();
    expect(f.window.contentView.removeChildView).toHaveBeenCalledTimes(2);
  });

  it('removes hibernated ownership on logical retirement', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.commandView(f.host, id, slot, { type: 'release' });
    await f.views.hibernateView(f.host, id);
    await f.profiles.retire(f.host, id);
    await f.views.mountView(f.host, id, slot, 'https://example.com/fresh');
    expect(f.guests[1].loadURL).toHaveBeenCalledWith('https://example.com/fresh');
  });

  it.each(['destroyed', 'render-process-gone', 'reload'])('closes the native guest on host %s', async (event) => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    if (event === 'reload') f.host.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    else f.host.emit(event);
    expect(f.guests[0].close).toHaveBeenCalledOnce();
    expect(f.profile.clearStorageData).toHaveBeenCalledOnce();
  });

  it('bounds crash recovery and preserves profile identity before the next dom-ready', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    f.guests[0].emit('dom-ready');
    f.guests[0].emit('render-process-gone', {}, { reason: 'crashed' });
    f.guests[0].emit('render-process-gone', {}, { reason: 'crashed' });
    expect(f.guests[0].reload).toHaveBeenCalledOnce();
    expect(f.profiles.hostForGuest(f.guests[0])).toBe(f.host);
    expect(f.profiles.guestFor(f.host, id)).toBeUndefined();
    f.guests[0].emit('dom-ready');
    expect(f.profiles.guestFor(f.host, id)).toBe(f.guests[0]);
  });
});

describe('view authorization, presentation and event isolation', () => {
  it('validates identities, ownership, URLs, layouts and commands', async () => {
    const f = fixture();
    await expect(f.views.mountView({ isDestroyed: () => false } as any, id, slot, url)).rejects.toThrow('unauthorized');
    for (const bad of ['file:///secret', 'javascript:alert(1)', 'data:text/html,x', 'about:config']) {
      await expect(f.views.mountView(f.host, id, slot, bad)).rejects.toThrow('invalid');
    }
    await expect(f.views.mountView(f.host, id, 'bad-slot', url)).rejects.toThrow('invalid');
    await f.views.mountView(f.host, id, slot, 'about:blank');
    const other = { isDestroyed: () => false } as any;
    await f.views.commandView(other, id, slot, { type: 'reload' });
    await f.views.commandView(f.host, id, undefined as any, { type: 'reload' });
    await f.views.commandView(f.host, id, slot, { type: 'navigate', url: 'file:///secret' });
    await f.views.commandView(f.host, id, slot, { type: 'inspect', x: NaN, y: 0 });
    await f.views.layoutView(f.host, id, undefined as any, visible);
    await f.views.layoutView(f.host, id, slot, { ...visible, width: Infinity });
    expect(f.guests[0].reload).not.toHaveBeenCalled();
    expect(f.guests[0].inspectElement).not.toHaveBeenCalled();
    expect(f.guests[0].loadURL).toHaveBeenCalledOnce();
    expect(f.nativeViews[0].setVisible).not.toHaveBeenCalledWith(true);
    for (const event of ['will-navigate', 'will-redirect']) {
      const denied = { url: 'file:///secret', preventDefault: vi.fn() };
      f.guests[0].emit(event, denied);
      expect(denied.preventDefault).toHaveBeenCalledOnce();
      const allowed = { url, preventDefault: vi.fn() };
      f.guests[0].emit(event, allowed);
      expect(allowed.preventDefault).not.toHaveBeenCalled();
    }
  });

  it('applies pane zoom only once across resizes', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, { ...visible, paneZoom: 1.5 });
    expect(f.guests[0].setZoomFactor).toHaveBeenCalledWith(1.5);
    await f.views.layoutView(f.host, id, slot, { ...visible, width: 280, paneZoom: 1.5 });
    expect(f.guests[0].setZoomFactor).toHaveBeenCalledOnce();
  });

  it('converts CSS pixels to host DIP and clips to the window content bounds', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, visible);
    expect(f.nativeViews[0].setBounds).toHaveBeenLastCalledWith({ x: 20, y: 40, width: 600, height: 400 });
    await f.views.layoutView(f.host, id, slot, { ...visible, x: -10, y: 290, width: 500, height: 100 });
    expect(f.nativeViews[0].setBounds).toHaveBeenLastCalledWith({ x: 0, y: 580, width: 800, height: 20 });
    await f.views.layoutView(f.host, id, slot, { ...visible, width: 0 });
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(false);
  });

  it('suppresses synthetic focus and only publishes real, visible native focus', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, visible);
    f.host.send.mockClear();
    f.guests[0].emit('focus');
    f.guests[0].emit('before-mouse-event', {}, { type: 'mouseDown' });
    expect(f.host.send).not.toHaveBeenCalled();
    f.guests[0].focused = true;
    f.guests[0].emit('focus');
    expect(f.host.send).toHaveBeenCalledWith(IPC_CHANNELS.BROWSER_VIEW_EVENT, id, slot, { type: 'focus' });
    await f.views.layoutView(f.host, id, slot, { mode: 'hidden' });
    expect(f.host.focus).toHaveBeenCalledOnce();
    f.host.send.mockClear();
    f.guests[0].emit('focus');
    expect(f.host.send).not.toHaveBeenCalled();
  });

  it('publishes bounded context and hover data, not native objects or page-controlled extras', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, visible);
    f.guests[0].emit('context-menu', {}, { x: 2, y: 3, linkURL: url, selectionText: 'x'.repeat(10000),
      isEditable: true, editFlags: { canCopy: true, secret: 'no' }, frame: { secret: true } });
    const event = f.host.send.mock.calls.at(-1)![3];
    expect(event.params.selectionText).toHaveLength(4096);
    expect(event.params).not.toHaveProperty('frame');
    expect(event.params.editFlags).not.toHaveProperty('secret');
    f.guests[0].emit('update-target-url', {}, 'u'.repeat(10000));
    expect(f.host.send.mock.calls.at(-1)![3].url).toHaveLength(8192);
  });

  it('hides and returns focus immediately on lock, closes devtools, and rejects guest work', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, visible);
    f.views.setLocked(f.host, false);
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(true);
    f.guests[0].focused = true;
    f.views.setLocked(f.host, true);
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(false);
    expect(f.host.focus).toHaveBeenCalledOnce();
    expect(f.guests[0].closeDevTools).toHaveBeenCalledOnce();
    await expect(f.views.mountView(f.host, id, nextSlot, url)).rejects.toThrow('locked');
    await f.views.layoutView(f.host, id, slot, visible);
    await f.views.commandView(f.host, id, slot, { type: 'reload' });
    expect(f.guests[0].reload).not.toHaveBeenCalled();
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(false);
    f.host.send.mockClear();
    f.guests[0].emit('dom-ready');
    expect(f.host.send).not.toHaveBeenCalled();
    await f.views.commandView(f.host, id, slot, { type: 'release' });
    await f.views.hibernateView(f.host, id);
    expect(f.guests[0].close).toHaveBeenCalledOnce();
  });
});

describe.each(['darwin', 'win32'] as const)('temporary %s paint windows', (platform) => {
  function helper() {
    let destroyed = false;
    return {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => destroyed, isMinimized: () => false, isVisible: () => true,
      setOpacity: vi.fn(), getOpacity: () => 0, setIgnoreMouseEvents: vi.fn(), showInactive: vi.fn(),
      destroy: vi.fn(() => { destroyed = true; }),
    };
  }
  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    vi.mocked(app.isHidden).mockReturnValue(false);
    vi.mocked(BaseWindow).mockImplementation(function () { return helper() as any; });
  });
  afterEach(() => vi.restoreAllMocks());

  async function minimized() {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, visible);
    f.window.isMinimized = () => true;
    if (platform === 'win32') f.window.getContentBounds = () => f.window.isMinimized()
      ? { x: -32000, y: -32000, width: 0, height: 0 } : { x: 0, y: 0, width: 800, height: 600 };
    return { ...f, guest: f.guests[0], view: f.nativeViews[0] };
  }

  it('moves the exact page without giving it focus and restores the latest layout', async () => {
    const f = await minimized();
    const bounds = f.view.getBounds();
    f.guest.emit('dom-ready');
    const finish = f.views.beginPaint(f.guest)!;
    const win = f.views.paintWindow(f.guest)!;
    expect(BaseWindow).toHaveBeenCalledWith(expect.objectContaining({ show: false, focusable: false, hiddenInMissionControl: true }));
    expect(win.setOpacity).toHaveBeenCalledWith(0);
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    expect(win.setOpacity).toHaveBeenCalledBefore(win.showInactive as any);
    expect(win.contentView.addChildView).toHaveBeenCalledWith(f.view);
    expect(f.view.getBounds()).toEqual({ ...bounds, x: 0, y: 0 });
    await f.views.commandView(f.host, id, slot, { type: 'focus' });
    expect(f.guest.focus).not.toHaveBeenCalled();
    await f.views.layoutView(f.host, id, slot, { ...visible, width: 120 });
    expect(f.view.getBounds().width).toBe(bounds.width);
    finish();
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(f.window.contentView.addChildView).toHaveBeenLastCalledWith(f.view);
    if (platform === 'win32') {
      expect(f.view.getBounds()).toEqual({ ...bounds, x: 0, y: 0 });
      f.window.isMinimized = () => false;
      f.window.emit('restore');
    }
    expect(f.view.getBounds()).toEqual({ ...bounds, width: 240 });
    expect(f.views.paintWindow(f.guest)).toBe(f.window);
    expect(f.profiles.guestFor(f.host, id)).toBe(f.guest);
    expect(f.window.listenerCount('restore')).toBe(platform === 'win32' ? 1 : 0);
    f.guest.close();
    expect(f.window.listenerCount('restore')).toBe(0);
  });

  it.runIf(platform === 'win32')('retains placement across repeated minimized commands without revealing a later locked slot', async () => {
    const f = await minimized();
    for (let cycle = 0; cycle < 2; cycle++) {
      f.window.isMinimized = () => true;
      await f.views.layoutView(f.host, id, slot, { ...visible, width: 100 });
      expect(f.view.setVisible).toHaveBeenLastCalledWith(false);
      f.window.isMinimized = () => false;
      f.window.emit('restore');
      expect(f.view.getBounds().width).toBe(200);
      f.window.isMinimized = () => true;
      const finish = f.views.beginPaint(f.guest)!;
      await f.views.layoutView(f.host, id, slot, { ...visible, width: 120 + cycle });
      finish();
      expect(f.view.setVisible).toHaveBeenLastCalledWith(false);
      f.window.isMinimized = () => false;
      f.window.emit('restore');
      expect(f.view.getBounds().width).toBe((120 + cycle) * 2);
      expect(f.view.setVisible).toHaveBeenLastCalledWith(true);
      expect(f.window.listenerCount('restore')).toBe(1);
    }
    f.window.isMinimized = () => true;
    const finish = f.views.beginPaint(f.guest)!;
    finish();
    f.views.setLocked(f.host, true);
    f.window.isMinimized = () => false;
    f.window.emit('restore');
    expect(f.view.setVisible).toHaveBeenLastCalledWith(false);
  });

  it.each(['restore', 'show', 'closed', 'lock', 'retire', 'destroy'])('releases the helper on %s even before command completion', async event => {
    const f = await minimized();
    const finish = f.views.beginPaint(f.guest)!;
    const win = f.views.paintWindow(f.guest)!;
    await f.views.layoutView(f.host, id, slot, { mode: 'hidden' });
    if (event === 'lock') f.views.setLocked(f.host, true);
    else if (event === 'retire') await f.profiles.retire(f.host, id);
    else if (event === 'destroy') f.guest.close();
    else {
      f.window.isDestroyed = () => event === 'closed';
      if (event === 'restore' || event === 'show') f.window.isMinimized = () => false;
      f.window.emit(event);
      expect(() => f.views.paintWindow(f.guest)).toThrow(/changed/);
    }
    expect(win.isDestroyed()).toBe(true);
    finish();
    expect(win.destroy).toHaveBeenCalledOnce();
    if (event === 'restore' || event === 'show' || event === 'lock') expect(f.view.setVisible).toHaveBeenLastCalledWith(false);
  });

  it('never shows a helper for Cmd+H, hidden Windows, unsupported platforms, or a visible owner', async () => {
    const f = await minimized();
    if (platform === 'darwin') {
      vi.mocked(app.isHidden).mockReturnValue(true);
      expect(() => f.views.beginPaint(f.guest)).toThrow(/Restore/);
      vi.mocked(app.isHidden).mockReturnValue(false);
    } else {
      f.window.isMinimized = () => false;
      f.window.isVisible = () => false;
      expect(() => f.views.beginPaint(f.guest)).toThrow(/Restore/);
      f.window.isMinimized = () => true;
    }
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    expect(() => f.views.beginPaint(f.guest)).toThrow(/Restore/);
    f.window.isMinimized = () => false;
    f.window.isVisible = () => true;
    expect(f.views.beginPaint(f.guest)).toBeUndefined();
    expect(BaseWindow).not.toHaveBeenCalled();
  });

  it('puts the view back and destroys a failed helper without dispatching', async () => {
    const f = await minimized();
    const win = helper();
    win.showInactive.mockImplementation(() => { throw new Error('unavailable'); });
    vi.mocked(BaseWindow).mockImplementationOnce(function () { return win as any; });
    expect(() => f.views.beginPaint(f.guest)).toThrow('unavailable');
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(f.views.paintWindow(f.guest)).toBe(f.window);
    expect(f.view.setVisible).toHaveBeenLastCalledWith(platform !== 'win32');
  });
});

describe('concealed bounded freeze captures', () => {
  it('hides before awaiting capture and explicitly keeps the page hidden', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    await f.views.layoutView(f.host, id, slot, visible);
    const result = await f.views.layoutView(f.host, id, slot, { mode: 'freeze' });
    expect(f.nativeViews[0].setVisible).toHaveBeenLastCalledWith(false);
    expect(f.guests[0].capturePage).toHaveBeenCalledWith(undefined, { stayHidden: true });
    expect(f.nativeViews[0].setVisible.mock.invocationCallOrder.at(-1)).toBeLessThan(f.guests[0].capturePage.mock.invocationCallOrder[0]);
    expect(result).toBe(`data:image/jpeg;base64,${Buffer.from('snapshot').toString('base64')}`);
  });

  it.each(['remount', 'visible', 'release', 'lock', 'navigate'])('drops a capture made stale by %s', async (change) => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    let finish!: (image: any) => void;
    f.guests[0].capturePage.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const pending = f.views.layoutView(f.host, id, slot, { mode: 'freeze' });
    if (change === 'remount') await f.views.mountView(f.host, id, nextSlot, url);
    if (change === 'visible') await f.views.layoutView(f.host, id, slot, visible);
    if (change === 'release') await f.views.commandView(f.host, id, slot, { type: 'release' });
    if (change === 'lock') f.views.setLocked(f.host, true);
    if (change === 'navigate') f.guests[0].emit('did-start-navigation', { isMainFrame: true });
    finish(f.nativeViews[0].image);
    expect(await pending).toBeNull();
  });

  it('leaves a neutral frame on timeout without blocking later overlays', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    f.guests[0].capturePage.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const pending = f.views.layoutView(f.host, id, slot, { mode: 'freeze' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBeNull();
      expect(await f.views.layoutView(f.host, id, slot, { mode: 'freeze' })).toMatch(/^data:image/);
    } finally { vi.useRealTimers(); }
  });

  it('returns a neutral result on failures and bounds screenshot dimensions and bytes', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    f.guests[0].capturePage.mockRejectedValueOnce(new Error('capture failed'));
    expect(await f.views.layoutView(f.host, id, slot, { mode: 'freeze' })).toBeNull();
    const image = f.nativeViews[0].image;
    image.getSize = () => ({ width: 3200, height: 2000 });
    await f.views.layoutView(f.host, id, slot, { mode: 'freeze' });
    expect(image.resize).toHaveBeenCalledWith({ width: 1600, height: 1000 });
    image.toJPEG.mockReturnValue(Buffer.alloc(2 * 1024 * 1024 + 1));
    expect(await f.views.layoutView(f.host, id, slot, { mode: 'freeze' })).toBeNull();
  });

  it('does not queue concurrent captures for the same guest', async () => {
    const f = fixture();
    await f.views.mountView(f.host, id, slot, url);
    let finish!: (image: any) => void;
    f.guests[0].capturePage.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const pending = f.views.layoutView(f.host, id, slot, { mode: 'freeze' });
    expect(await f.views.layoutView(f.host, id, slot, { mode: 'freeze' })).toBeNull();
    expect(f.guests[0].capturePage).toHaveBeenCalledOnce();
    finish(f.nativeViews[0].image);
    expect(await pending).toBeNull();
  });
});
