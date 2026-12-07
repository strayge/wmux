import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => ({
  register: vi.fn(), fromPartition: vi.fn(),
  previewSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() }, protocol: { handle: vi.fn() } },
}));
vi.mock('electron', () => ({ protocol: { registerSchemesAsPrivileged: mocks.register },
  session: { fromPartition: mocks.fromPartition }, webContents: { fromId: () => null } }));
import {
  browserPanelPreviews as previews, claimPreviewGuest, installPreviewSession, isPreviewGuest,
  parkPreviewAttachment, registerPreviewScheme, verifyPreviewHost, watchPreviewOwner,
} from '../../src/main/browser-panel-preview-runtime';
import { hardenWebviewPreferences } from '../../src/main/webview-prefs';
import { BROWSER_PREVIEW_PARTITION, BROWSER_PREVIEW_SCHEME } from '../../src/shared/browser-preview';

let root: string;
let host: ReturnType<typeof owner>;
function owner(id = 10) {
  return Object.assign(new EventEmitter(), { id, getType: () => 'window', isDestroyed: () => false });
}
function guest(id = 100) {
  return Object.assign(new EventEmitter(), { id, session: mocks.previewSession, hostWebContents: host,
    setWindowOpenHandler: vi.fn(), close: vi.fn() });
}
async function stage() {
  await previews.change(10, 'ws-a', (check) => previews.open(10, 'ws-a', { dir: root }, check, async () => {}));
  return previews.current(10, 'ws-a')!;
}
function attach(url: string, to = host) {
  const prefs: Record<string, any> = { preload: 'untrusted.js', nodeIntegration: true, contextIsolation: false, sandbox: false };
  const params = { src: url, partition: BROWSER_PREVIEW_PARTITION };
  const event = { preventDefault: vi.fn() };
  hardenWebviewPreferences(prefs, params);
  const preview = parkPreviewAttachment(to as any, event, prefs, params);
  return { preview, prefs, params, event };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.fromPartition.mockReturnValue(mocks.previewSession);
  installPreviewSession();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'wmux-preview-runtime-'));
  await fs.writeFile(path.join(root, 'index.html'), '<p>Local preview</p>');
  host = owner();
  watchPreviewOwner(host as any);
});
afterEach(async () => { host.emit('destroyed'); await fs.rm(root, { recursive: true, force: true }); });

describe('Electron preview boundary', () => {
  it('registers before readiness and installs only an ephemeral partition with denied permissions/downloads', () => {
    registerPreviewScheme();
    expect(mocks.register).toHaveBeenCalledWith([{ scheme: BROWSER_PREVIEW_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    expect(mocks.fromPartition).toHaveBeenCalledWith(BROWSER_PREVIEW_PARTITION);
    expect(BROWSER_PREVIEW_PARTITION.startsWith('persist:')).toBe(false);
    const callback = vi.fn();
    mocks.previewSession.setPermissionRequestHandler.mock.calls[0][0]({}, 'geolocation', callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(mocks.previewSession.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    const preventDefault = vi.fn();
    mocks.previewSession.on.mock.calls.find(([name]) => name === 'will-download')![1]({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });

  it('preserves src, grants only the owning host a sandboxed guest without preload and leaves ordinary prefs/history alone', async () => {
    const descriptor = await stage();
    const attachment = attach(descriptor.url);
    expect(attachment.preview).toBe(true);
    expect(attachment.event.preventDefault).not.toHaveBeenCalled();
    expect(attachment.params.src).toBe(descriptor.url);
    expect(attachment.prefs).toMatchObject({ nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, nodeIntegrationInSubFrames: false, allowRunningInsecureContent: false });
    expect(attachment.prefs.preload).toBeUndefined();
    const wrongHost = attach(descriptor.url, owner(11));
    expect(wrongHost.event.preventDefault).toHaveBeenCalled();
    expect(wrongHost.prefs.preload).toBeUndefined();
    const normal = { src: 'https://example.org' };
    const prefs: Record<string, any> = { preload: 'untrusted.js' };
    hardenWebviewPreferences(prefs, normal);
    expect(parkPreviewAttachment(host as any, { preventDefault: vi.fn() }, prefs, normal)).toBe(false);
    expect(normal.src).toBe('https://example.org');
    expect(prefs.preload).toBeUndefined();
    expect(prefs.autoplayPolicy).toBe('document-user-activation-required');
  });

  it('revokes grants on document replacement, renderer loss and owner destruction', async () => {
    for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) {
      const descriptor = await stage();
      host.emit('will-navigate');
      expect((await previews.resource(descriptor.url, 'GET')).status).toBe(200);
      host.emit(event);
      expect((await previews.resource(descriptor.url, 'GET')).status).toBe(404);
      expect(previews.current(10, 'ws-a')).toBeUndefined();
    }
  });

  it('fails requests closed until synchronous claim, enforces guest/origin and supersedes old bindings', async () => {
    const { url } = await stage();
    const beforeRequest = mocks.previewSession.webRequest.onBeforeRequest.mock.calls[0][0];
    const request = (webContentsId: number | undefined, target = url, method = 'GET') => {
      const callback = vi.fn();
      beforeRequest({ webContentsId, url: target, method }, callback);
      return callback.mock.calls[0][0];
    };
    expect(request(100)).toEqual({ cancel: true });
    attach(url);
    const first = guest();
    expect(isPreviewGuest(first as any)).toBe(true);
    expect(isPreviewGuest({ session: {} } as any)).toBe(false);
    claimPreviewGuest(first as any);
    verifyPreviewHost(first as any, host as any);
    expect(first.close).not.toHaveBeenCalled();
    expect(request(100)).toEqual({ cancel: false });
    expect(request(undefined)).toEqual({ cancel: true });
    expect(request(101)).toEqual({ cancel: true });
    expect(request(100, 'https://example.org')).toEqual({ cancel: true });
    expect(request(100, 'file:///C:/index.html')).toEqual({ cancel: true });
    expect(request(100, url, 'POST')).toEqual({ cancel: true });
    expect(first.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.org' })).toEqual({ action: 'deny' });
    const navigation = { isMainFrame: true, url: 'https://example.org', preventDefault: vi.fn() };
    first.emit('will-frame-navigate', navigation);
    expect(navigation.preventDefault).toHaveBeenCalled();
    attach(url);
    const next = guest(102);
    claimPreviewGuest(next as any);
    first.emit('destroyed');
    expect(request(100)).toEqual({ cancel: true });
    expect(request(102)).toEqual({ cancel: false });
    verifyPreviewHost(next as any, owner(11) as any);
    expect(next.close).toHaveBeenCalled();
    expect(request(102)).toEqual({ cancel: true });
    const unclaimed = guest(103);
    claimPreviewGuest(unclaimed as any);
    expect(unclaimed.close).toHaveBeenCalled();
  });
});
