// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn() }, WebContentsView: vi.fn(), session: { fromPartition: vi.fn() } }));
import { WebContentsView, session } from 'electron';
import { MAX_PREVIEW_BYTES, PiQuestionPreviews, previewDocument, validPreviewLayout } from '../../src/main/pi-question-previews';
import { IPC_CHANNELS } from '../../src/shared/types';
import { measurePiPreviewSlot, subscribeBrowserLayout } from '../../src/renderer/components/Browser/use-browser-view-layout';
import { PiQuestionPreview } from '../../src/renderer/components/PiNative/PiQuestionPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const slot = '12345678-1234-4234-8234-123456789abc';
const layout = { mode: 'visible', x: 10, y: 20, width: 300, height: 200, paneZoom: 1,
  clip: { x: 10, y: 50, width: 300, height: 150 } } as const;

function fixture() {
  const profiles: any[] = [];
  const guests: any[] = [];
  const views: any[] = [];
  const host = Object.assign(new EventEmitter(), { isDestroyed: () => false, focus: vi.fn(), send: vi.fn(), getZoomFactor: () => 2 }) as any;
  const window = Object.assign(new EventEmitter(), { webContents: host, isDestroyed: () => false,
    isVisible: vi.fn(() => true), isMinimized: vi.fn(() => false), isFocused: vi.fn(() => true),
    getContentBounds: () => ({ width: 800, height: 600 }), contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } }) as any;
  const windows = new Map<any, any>([[host, window]]);
  const previews = new PiQuestionPreviews(sender => windows.get(sender) ?? null);
  vi.mocked(session.fromPartition).mockImplementation(() => {
    const profile = Object.assign(new EventEmitter(), {
      setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() }, setProxy: vi.fn().mockResolvedValue(undefined),
      closeAllConnections: vi.fn().mockResolvedValue(undefined), clearStorageData: vi.fn().mockResolvedValue(undefined), clearCache: vi.fn().mockResolvedValue(undefined),
    });
    profiles.push(profile);
    return profile as any;
  });
  vi.mocked(WebContentsView).mockImplementation(function (options: any) {
    const guest = Object.assign(new EventEmitter(), {
      session: options.webPreferences.session, isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => false),
      mainFrame: { frames: [{ executeJavaScript: vi.fn() }] },
      capturePage: vi.fn().mockResolvedValue({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,abc' }),
      loadURL: vi.fn().mockResolvedValue(undefined), executeJavaScript: vi.fn().mockResolvedValue(undefined), close: vi.fn(), focus: vi.fn(),
      setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(), setAudioMuted: vi.fn(), setIgnoreMenuShortcuts: vi.fn(), setZoomFactor: vi.fn(),
    });
    guest.close.mockImplementation(() => { guest.isDestroyed.mockReturnValue(true); guest.emit('destroyed'); });
    const view = { webContents: guest, setVisible: vi.fn(), setBounds: vi.fn(), setBackgroundColor: vi.fn() };
    guests.push(guest);
    views.push(view);
    expect(previews.isCreating(guest as any)).toBe(true);
    expect(previews.isCreating({ session: guest.session } as any)).toBe(false);
    return view as any;
  });
  return { previews, profiles, guests, views, host, window, windows };
}

beforeEach(() => { vi.clearAllMocks(); document.body.innerHTML = ''; });

describe('isolated Native Pi previews', () => {
  it('bounds UTF-8 data and keeps markup inside an escaped opaque script-only iframe', () => {
    const html = '<script>window.answer=42</script></iframe><img src="https://example.com">';
    const document = previewDocument(html);
    expect(document).not.toContain(html);
    expect(document).toContain('sandbox="allow-scripts"');
    expect(document).not.toContain('allow-same-origin');
    expect(document).toContain('<iframe inert');
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<iframe'));
    expect(document).toContain("script-src 'unsafe-inline'");
    expect(document).toContain("form-action 'none'");
    expect(document).toContain('&lt;script&gt;window.answer=42&lt;/script&gt;');
    expect(() => previewDocument('x'.repeat(MAX_PREVIEW_BYTES))).not.toThrow();
    expect(() => previewDocument('é'.repeat(MAX_PREVIEW_BYTES / 2 + 1))).toThrow('pi_preview_too_large');
  });

  it('uses a fresh memory session without preload, Node, browser automation, or ambient permissions', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, '<script>1</script>');
    const profile = f.profiles[0];
    const guest = f.guests[0];
    expect(session.fromPartition).toHaveBeenCalledWith(expect.stringMatching(/^pi-preview-/), { cache: false });
    expect(vi.mocked(session.fromPartition).mock.calls[0][0]).not.toMatch(/^persist:/);
    const preferences = vi.mocked(WebContentsView).mock.calls[0][0]!.webPreferences!;
    expect(preferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true,
      devTools: false, disableDialogs: true, focusOnNavigation: false, navigateOnDragDrop: false });
    expect(preferences).not.toHaveProperty('preload');
    expect(profile.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    const permission = vi.fn();
    profile.setPermissionRequestHandler.mock.calls[0][0](guest, 'camera', permission);
    expect(permission).toHaveBeenCalledWith(false);
    expect(profile.setDevicePermissionHandler.mock.calls[0][0]()).toBe(false);
    const download = { preventDefault: vi.fn() };
    profile.emit('will-download', download);
    expect(download.preventDefault).toHaveBeenCalledOnce();
    expect(guest.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.com' })).toEqual({ action: 'deny' });
    expect(f.views[0].setBackgroundColor).toHaveBeenCalledWith('#00000000');
    expect(f.views[0].setBackgroundColor).toHaveBeenCalledBefore(guest.loadURL);
    expect(guest.loadURL.mock.calls[0][0]).toMatch(/^data:text\/html/);
    expect(f.views[0].setVisible).toHaveBeenLastCalledWith(false);
    expect(f.previews.isCreating(guest)).toBe(false);
    const block = profile.webRequest.onBeforeRequest.mock.calls[0][1];
    for (const url of ['https://example.com', 'http://127.0.0.1:80', 'file:///etc/passwd', 'wss://example.com', 'custom:hello']) {
      const callback = vi.fn();
      block({ url, resourceType: 'subFrame' }, callback);
      expect(callback).toHaveBeenCalledWith({ cancel: true });
    }
    const bootstrap = vi.fn();
    block({ url: guest.loadURL.mock.calls[0][0], resourceType: 'mainFrame' }, bootstrap);
    expect(bootstrap).toHaveBeenCalledWith({ cancel: false });
    expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
    expect(profile.setProxy).toHaveBeenCalledWith({ proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' });
  });

  it.each([[96.2, 97, false], [280, 280, false], [491, 280, true], [NaN, 280, false]])('bounds a %s px thumbnail without showing the guest', async (measured, height, cropped) => {
    const f = fixture();
    await expect(f.previews.mount(f.host, slot, 'preview', { width: 99999 })).rejects.toThrow('pi_preview_invalid');
    const capture = f.previews.mount(f.host, slot, 'preview', { width: 430 });
    f.guests[0].mainFrame.frames[0].executeJavaScript.mockResolvedValue(measured);
    await expect(capture).resolves.toEqual({ src: 'data:image/png;base64,abc', cropped });
    expect(vi.mocked(WebContentsView).mock.calls[0][0]!.webPreferences).toMatchObject({ offscreen: true, sandbox: true });
    expect(f.guests[0].capturePage).toHaveBeenCalledWith({ x: 0, y: 0, width: 430, height });
    expect(f.views[0].setVisible).not.toHaveBeenCalledWith(true);
    expect(f.guests[0].close).toHaveBeenCalledOnce();
  });

  it('denies navigation, redirects, popups and webview attachment without opening external links', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    for (const name of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
      const event = { preventDefault: vi.fn() };
      f.guests[0].emit(name, event, 'https://example.com');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }
    const initial = { url: 'about:srcdoc', isMainFrame: false, preventDefault: vi.fn() };
    f.guests[0].emit('will-frame-navigate', initial);
    expect(initial.preventDefault).not.toHaveBeenCalled();
    f.guests[0].emit('will-frame-navigate', initial);
    expect(initial.preventDefault).toHaveBeenCalledOnce();
    const source = readFileSync('src/main/index.ts', 'utf8');
    const hook = source.slice(source.indexOf("app.on('web-contents-created'"), source.indexOf('// Lifecycle truth'));
    const preview = hook.indexOf('piQuestionPreviews.isCreating(contents)');
    const browser = hook.indexOf('browserViews.isCreating(contents)');
    expect(preview).toBeGreaterThanOrEqual(0);
    expect(preview).toBeLessThan(browser);
    expect(hook.slice(preview, browser)).toMatch(/contents\.on\('will-navigate', event => event\.preventDefault\(\)\);\s+return;/);
  });

  it('clips the native viewport, compensates iframe offset and zoom, and preserves hidden state', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    await f.previews.layout(f.host, slot, layout);
    expect(f.views[0].setBounds).toHaveBeenLastCalledWith({ x: 20, y: 100, width: 600, height: 300 });
    expect(f.guests[0].executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('"top":"-30px"'));
    expect(f.guests[0].setZoomFactor).toHaveBeenCalledWith(2);
    expect(f.views[0].setVisible).toHaveBeenLastCalledWith(true);
    await f.previews.layout(f.host, slot, { mode: 'hidden' });
    expect(f.views[0].setVisible).toHaveBeenLastCalledWith(false);
    expect(f.guests[0].close).not.toHaveBeenCalled();
    await f.previews.layout(f.host, slot, { ...layout, paneZoom: 2 });
    expect(f.guests[0].setZoomFactor).toHaveBeenLastCalledWith(4);
    expect(f.guests[0].executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('"top":"-15px"'));
    expect(f.guests[0].loadURL).toHaveBeenCalledOnce();
    expect(validPreviewLayout({ ...layout, x: NaN })).toBe(false);
    expect(validPreviewLayout({ ...layout, clip: { ...layout.clip, x: -1 } })).toBe(false);
  });

  it('moves visible previews without toggling visibility or waiting for the guest to adjust clipping', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    await f.previews.layout(f.host, slot, layout);
    const view = f.views[0];
    view.setVisible.mockClear();
    await f.previews.layout(f.host, slot, { ...layout, y: 30, clip: { ...layout.clip, y: 60 } });
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 20, y: 120, width: 600, height: 300 });
    expect(f.guests[0].executeJavaScript).toHaveBeenCalledOnce();
    expect(f.guests[0].setZoomFactor).toHaveBeenCalledOnce();
    const moving = f.previews.layout(f.host, slot, { ...layout, clip: { ...layout.clip, height: 130, y: 70 } });
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 20, y: 140, width: 600, height: 260 });
    await moving;
    expect(view.setVisible).not.toHaveBeenCalled();
  });

  it('admits hover and the first click without giving the guest keyboard access on hover', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    const guest = f.guests[0];
    await f.previews.layout(f.host, slot, layout);
    guest.emit('focus');
    expect(f.host.focus).toHaveBeenCalledOnce();
    expect(guest.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('.inert=false'));
    const pointer = { preventDefault: vi.fn() };
    const typing = { preventDefault: vi.fn() };
    guest.emit('before-mouse-event', pointer, { type: 'mouseMove' });
    guest.emit('before-input-event', typing, { type: 'keyDown', key: 'a' });
    expect(typing.preventDefault).toHaveBeenCalledOnce();
    expect(guest.focus).not.toHaveBeenCalled();
    guest.emit('before-mouse-event', pointer, { type: 'mouseDown', button: 'left' });
    guest.emit('before-mouse-event', pointer, { type: 'mouseUp', button: 'left' });
    expect(pointer.preventDefault).not.toHaveBeenCalled();
    expect(guest.focus).toHaveBeenCalledOnce();
    guest.emit('focus');
    expect(f.host.focus).toHaveBeenCalledOnce();
    guest.emit('before-input-event', typing, { type: 'keyDown', key: 'a' });
    expect(typing.preventDefault).toHaveBeenCalledOnce();
    guest.emit('blur');
    guest.emit('before-input-event', typing, { type: 'keyDown', key: 'a' });
    expect(typing.preventDefault).toHaveBeenCalledTimes(2);
    guest.emit('before-mouse-event', pointer, { type: 'mouseDown', button: 'left' });
    expect(pointer.preventDefault).not.toHaveBeenCalled();
    expect(guest.focus).toHaveBeenCalledTimes(2);
    const escape = { preventDefault: vi.fn() };
    guest.emit('before-input-event', escape, { type: 'keyDown', key: 'Escape' });
    expect(escape.preventDefault).toHaveBeenCalledOnce();
    expect(f.host.send).toHaveBeenCalledWith(IPC_CHANNELS.PI_PREVIEW_ESCAPE, slot);
    await f.previews.layout(f.host, slot, { mode: 'hidden' });
    guest.emit('before-mouse-event', pointer, { type: 'mouseDown', button: 'left' });
    expect(pointer.preventDefault).toHaveBeenCalledOnce();
    expect(guest.focus).toHaveBeenCalledTimes(2);
    guest.emit('before-input-event', escape, { type: 'keyDown', key: 'Escape' });
    expect(f.host.send).toHaveBeenCalledOnce();
  });

  it('cannot reveal a stale async placement after lock or release', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    let finish!: () => void;
    f.guests[0].executeJavaScript.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const placing = f.previews.layout(f.host, slot, layout);
    f.previews.setLocked(f.host, true);
    finish();
    await placing;
    expect(f.views[0].setVisible).toHaveBeenLastCalledWith(false);
    await expect(f.previews.mount(f.host, '12345678-1234-4234-8234-123456789abd', 'test')).rejects.toThrow('pi_preview_locked');
    f.previews.setLocked(f.host, false);
    await f.previews.layout(f.host, slot, layout);
    f.previews.release({} as any, slot);
    expect(f.guests[0].close).not.toHaveBeenCalled();
    f.previews.release(f.host, slot);
    expect(f.guests[0].close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
    expect(f.profiles[0].clearStorageData).toHaveBeenCalledOnce();
    expect(f.profiles[0].clearCache).toHaveBeenCalledOnce();
    expect(f.profiles[0].closeAllConnections).toHaveBeenCalledOnce();
    expect(f.host.listenerCount('did-start-navigation')).toBe(0);
  });

  it.each(['destroyed', 'render-process-gone', 'reload'])('cleans up on host %s', async event => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    if (event === 'reload') f.host.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    else f.host.emit(event);
    expect(f.guests[0].close).toHaveBeenCalledOnce();
    expect(f.window.contentView.removeChildView).toHaveBeenCalledOnce();
  });

  it('does not hide on repeated unlocked state and admits keyboard activation only in the foreground', async () => {
    const f = fixture();
    await f.previews.mount(f.host, slot, 'preview');
    await f.previews.layout(f.host, slot, layout);
    const calls = f.views[0].setVisible.mock.calls.length;
    f.previews.setLocked(f.host, false);
    f.previews.setLocked(f.host, false);
    expect(f.views[0].setVisible).toHaveBeenCalledTimes(calls);
    f.window.isFocused.mockReturnValue(false);
    f.guests[0].isFocused.mockReturnValue(true);
    await f.previews.activate(f.host, slot);
    f.guests[0].emit('focus');
    expect(f.guests[0].focus).not.toHaveBeenCalled();
    expect(f.host.focus).not.toHaveBeenCalled();
    f.window.isFocused.mockReturnValue(true);
    await f.previews.activate(f.host, slot);
    expect(f.guests[0].focus).toHaveBeenCalledOnce();
    f.previews.setLocked(f.host, true);
    const lockedCalls = f.views[0].setVisible.mock.calls.length;
    f.previews.setLocked(f.host, true);
    await f.previews.activate(f.host, slot);
    expect(f.views[0].setVisible).toHaveBeenCalledTimes(lockedCalls);
    expect(f.guests[0].focus).toHaveBeenCalledOnce();
  });

  it('evicts the oldest explicitly hidden guest, not a visible guest, at the ten-guest budget', async () => {
    const f = fixture();
    const ids = Array.from({ length: 10 }, (_, i) => `${slot.slice(0, -1)}${i}`);
    for (const id of ids) {
      await f.previews.mount(f.host, id, 'preview');
      await f.previews.layout(f.host, id, layout);
    }
    await f.previews.layout(f.host, ids[1], { mode: 'hidden' });
    await f.previews.layout(f.host, ids[0], { mode: 'hidden' });
    await f.previews.mount(f.host, slot, 'new panel');
    expect(f.guests[1].close).toHaveBeenCalledOnce();
    expect(f.guests[0].close).not.toHaveBeenCalled();
    expect(f.guests[2].close).not.toHaveBeenCalled();
    expect(f.host.send).toHaveBeenCalledWith(IPC_CHANNELS.PI_PREVIEW_EVICTED, ids[1]);
    const disposedPolicy = f.profiles[1].webRequest.onBeforeRequest.mock.calls.at(-1)[1];
    const callback = vi.fn();
    disposedPolicy({ url: f.guests[1].loadURL.mock.calls[0][0], resourceType: 'mainFrame' }, callback);
    expect(callback).toHaveBeenCalledWith({ cancel: true });
    const retiredPolicy = f.profiles[1].webRequest.onBeforeRequest.mock.calls[0][1];
    callback.mockClear();
    retiredPolicy({ url: f.guests[1].loadURL.mock.calls[0][0], resourceType: 'mainFrame' }, callback);
    expect(callback).toHaveBeenCalledWith({ cancel: true });
  });

  it('keeps the global budget at 32 and may evict a hidden guest from another window', async () => {
    const f = fixture();
    const hosts = [f.host];
    for (let i = 0; i < 3; i++) {
      const host = Object.assign(new EventEmitter(), { isDestroyed: () => false, focus: vi.fn(), send: vi.fn(), getZoomFactor: () => 1 }) as any;
      const window = Object.assign(new EventEmitter(), { webContents: host, isDestroyed: () => false,
        isVisible: () => true, isMinimized: () => false, isFocused: () => true,
        getContentBounds: () => ({ width: 800, height: 600 }), contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } });
      f.windows.set(host, window);
      hosts.push(host);
    }
    const ids = Array.from({ length: 33 }, (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`);
    for (let i = 0; i < 32; i++) await f.previews.mount(hosts[Math.floor(i / 10)], ids[i], 'preview');
    await expect(f.previews.mount(hosts[3], ids[32], 'new')).rejects.toThrow('pi_preview_limit');
    await f.previews.layout(hosts[0], ids[0], { mode: 'hidden' });
    await f.previews.mount(hosts[3], ids[32], 'new');
    expect(f.guests[0].close).toHaveBeenCalledOnce();
    expect(f.host.send).toHaveBeenCalledWith(IPC_CHANNELS.PI_PREVIEW_EVICTED, ids[0]);
  });

  it('never evicts a still-loading hidden guest', async () => {
    const f = fixture();
    for (let i = 0; i < 9; i++) {
      const id = `${slot.slice(0, -1)}${i}`;
      await f.previews.mount(f.host, id, 'preview');
      await f.previews.layout(f.host, id, layout);
    }
    const loadingId = `${slot.slice(0, -1)}9`;
    const loading = f.previews.mount(f.host, loadingId, 'loading');
    let finish!: () => void;
    f.guests[9].loadURL.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await Promise.resolve();
    await f.previews.layout(f.host, loadingId, { mode: 'hidden' });
    await expect(f.previews.mount(f.host, slot, 'new')).rejects.toThrow('pi_preview_limit');
    expect(f.guests[9].close).not.toHaveBeenCalled();
    finish();
    await loading;
    await f.previews.mount(f.host, slot, 'new');
    expect(f.guests[9].close).toHaveBeenCalledOnce();
  });

  it('does not let a failed retired bootstrap close a replacement with the same slot', async () => {
    const f = fixture();
    const old = f.previews.mount(f.host, slot, 'old');
    let reject!: (error: Error) => void;
    f.guests[0].loadURL.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no; }));
    await Promise.resolve();
    f.previews.release(f.host, slot);
    await f.previews.mount(f.host, slot, 'new');
    reject(new Error('retired load'));
    await expect(old).rejects.toThrow('retired load');
    expect(f.guests[1].close).not.toHaveBeenCalled();
    await f.previews.layout(f.host, slot, layout);
    expect(f.views[1].setVisible).toHaveBeenLastCalledWith(true);
  });

  it('bounds guest counts and rejects foreign hosts, malformed slots and oversized HTML before creating guests', async () => {
    const f = fixture();
    await expect(f.previews.mount({ isDestroyed: () => false } as any, slot, 'test')).rejects.toThrow('pi_preview_unauthorized');
    await expect(f.previews.mount(f.host, 'invalid', 'test')).rejects.toThrow('pi_preview_invalid');
    await expect(f.previews.mount(f.host, slot, 'x'.repeat(MAX_PREVIEW_BYTES + 1))).rejects.toThrow('pi_preview_too_large');
    expect(WebContentsView).not.toHaveBeenCalled();
    for (let i = 0; i < 10; i++) await f.previews.mount(f.host, `${slot.slice(0, -1)}${i}`, 'test');
    await expect(f.previews.mount(f.host, slot, 'test')).rejects.toThrow('pi_preview_limit');
  });
});

function box(element: HTMLElement, x: number, y: number, width: number, height: number) {
  element.getBoundingClientRect = () => ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height }) as DOMRect;
}

describe('preview placement in the question tray and portal', () => {
  it('ignores zero-box display:contents wrappers even when they declare overflow clipping', () => {
    const contents = document.createElement('div');
    const preview = document.createElement('div');
    contents.style.display = 'contents';
    contents.style.overflow = 'hidden';
    contents.append(preview);
    document.body.append(contents);
    box(contents, 0, 0, 0, 0);
    box(preview, 10, 20, 300, 200);
    expect(measurePiPreviewSlot(preview).mode).toBe('visible');
  });

  it('does not observe ordinary document class/style mutations globally', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeBrowserLayout(listener);
    const terminal = document.createElement('div');
    document.body.append(terminal);
    await Promise.resolve();
    listener.mockClear();
    terminal.className = 'terminal-active';
    terminal.style.color = 'red';
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
  it('clips a scrollable tray without changing the full document viewport', () => {
    const tray = document.createElement('div');
    const preview = document.createElement('div');
    tray.style.overflowY = 'auto';
    tray.append(preview);
    document.body.append(tray);
    box(tray, 10, 50, 300, 150);
    box(preview, 10, 20, 300, 200);
    Object.defineProperties(tray, { clientHeight: { value: 150 }, clientWidth: { value: 300 } });
    expect(measurePiPreviewSlot(preview)).toEqual(layout);
    tray.setAttribute('inert', '');
    expect(measurePiPreviewSlot(preview)).toEqual({ mode: 'hidden' });
    tray.removeAttribute('inert');
    tray.setAttribute('data-hidden-layer', '');
    expect(measurePiPreviewSlot(preview)).toEqual({ mode: 'hidden' });
  });

  it('admits only its own panel cover, hides overlapping inline slots and admits unobscured slots', () => {
    const panel = document.createElement('div');
    panel.className = 'pi-questions__panel';
    panel.setAttribute('data-browser-cover', '');
    const preview = document.createElement('div');
    const inline = document.createElement('div');
    panel.append(preview);
    document.body.append(panel, inline);
    box(panel, 400, 0, 300, 500);
    box(preview, 410, 20, 280, 200);
    box(inline, 450, 20, 200, 200);
    expect(measurePiPreviewSlot(preview).mode).toBe('visible');
    expect(measurePiPreviewSlot(inline).mode).toBe('hidden');
    box(inline, 0, 20, 300, 200);
    expect(measurePiPreviewSlot(inline).mode).toBe('visible');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    box(dialog, 400, 0, 200, 200);
    expect(measurePiPreviewSlot(preview).mode).toBe('hidden');
    dialog.remove();
    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.append(nativeDialog);
    box(nativeDialog, 0, 0, 100, 100);
    expect(measurePiPreviewSlot(preview).mode).toBe('hidden');
    nativeDialog.remove();
    document.body.setAttribute('data-browser-locked', '');
    expect(measurePiPreviewSlot(preview).mode).toBe('hidden');
    document.body.removeAttribute('data-browser-locked');
  });
});

describe('preview renderer lifecycle', () => {
  it('mounts on first reveal, retains hidden state, and remounts an eviction only on a subsequent reveal', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 10, y: 20, width: 300, height: 200, left: 10, top: 20, right: 310, bottom: 220,
    } as DOMRect);
    let evict!: (id: string) => void;
    const api = {
      mount: vi.fn().mockResolvedValue(undefined), layout: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined), activate: vi.fn().mockResolvedValue(undefined),
      onEscape: () => () => {}, onEvicted: (callback: (id: string) => void) => { evict = callback; return () => {}; },
    };
    vi.stubGlobal('wmux', { piQuestionPreview: api });
    const render = async (visible: boolean) => {
      await act(async () => { root.render(createElement(PiQuestionPreview, { html: '<script>42</script>', title: 'Preview', visible, onEscape: () => {} })); });
    };
    try {
      await render(false);
      expect(api.mount).not.toHaveBeenCalled();
      await render(true);
      expect(api.mount).toHaveBeenCalledOnce();
      const slot = api.mount.mock.calls[0][0];
      const region = host.querySelector<HTMLElement>('[role="region"]')!;
      expect(region.tabIndex).toBe(0);
      // jsdom cannot synthesize trusted keyboard input; exercise the installed handler.
      const props = (region as any)[Object.keys(region).find(key => key.startsWith('__reactProps$'))!];
      const key = { target: region, currentTarget: region, nativeEvent: { isTrusted: true }, repeat: false,
        key: 'Enter', preventDefault: vi.fn(), stopPropagation: vi.fn() };
      props.onKeyDown(key);
      props.onKeyDown({ ...key, key: ' ' });
      expect(api.activate).toHaveBeenCalledTimes(2);
      props.onKeyDown({ ...key, nativeEvent: { isTrusted: false } });
      host.setAttribute('data-browser-locked', '');
      props.onKeyDown(key);
      expect(api.activate).toHaveBeenCalledTimes(2);
      host.removeAttribute('data-browser-locked');
      await render(false);
      expect(api.release).not.toHaveBeenCalled();
      expect(api.layout).toHaveBeenLastCalledWith(slot, { mode: 'hidden' });
      await act(async () => evict(slot));
      expect(api.mount).toHaveBeenCalledOnce();
      await render(true);
      expect(api.mount).toHaveBeenCalledTimes(2);
      await render(false);
      await render(true);
      expect(api.mount).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      measure.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(api.release).toHaveBeenCalledOnce();
  });
});
