import { randomUUID } from 'node:crypto';
import { BrowserWindow, WebContentsView, session, type Session, type WebContents } from 'electron';
import { IPC_CHANNELS, type PiPreviewLayout, type PiPreviewRect, type PiPreviewThumbnail } from '../shared/types';

export const MAX_PREVIEW_BYTES = 512 * 1024;
const THUMBNAIL_HEIGHT = 280;
const MAX_PER_HOST = 10;
const MAX_TOTAL = 32;
const SLOT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";

function attribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Only the opaque, script-only srcdoc receives untrusted markup; its parent has no scripts. */
export function previewDocument(html: string): string {
  if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > MAX_PREVIEW_BYTES) throw new Error('pi_preview_too_large');
  const inner = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta http-equiv="x-dns-prefetch-control" content="off">${html}`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; frame-src about:; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><meta http-equiv="x-dns-prefetch-control" content="off"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{position:absolute;border:0;width:100%;height:100%}</style><iframe inert sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${attribute(inner)}"></iframe>`;
}

function rect(value: unknown): value is PiPreviewRect {
  if (!value || typeof value !== 'object') return false;
  const r = value as PiPreviewRect;
  return [r.x, r.y, r.width, r.height].every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 100000)
    && r.width >= 0 && r.height >= 0;
}

export function validPreviewLayout(value: unknown): value is PiPreviewLayout {
  if (!value || typeof value !== 'object') return false;
  const layout = value as PiPreviewLayout;
  return layout.mode === 'hidden' || (layout.mode === 'visible' && rect(layout) && rect(layout.clip)
    && Number.isFinite(layout.paneZoom) && layout.paneZoom >= 0.25 && layout.paneZoom <= 4
    && layout.clip.x >= layout.x && layout.clip.y >= layout.y
    && layout.clip.x + layout.clip.width <= layout.x + layout.width + 0.01
    && layout.clip.y + layout.clip.height <= layout.y + layout.height + 0.01);
}

interface Preview {
  host: WebContents;
  window: BrowserWindow;
  view: WebContentsView;
  profile: Session;
  visible: boolean;
  activated: boolean;
  loading: boolean;
  hiddenAt?: number;
  revision: number;
  zoom?: number;
  frameStyle?: string;
  disposeHost: () => void;
}

/** Previews never enter browser profiles, automation, desktop sessions, or the external-link policy. */
export class PiQuestionPreviews {
  private previews = new Map<string, Preview>();
  private locked = new WeakSet<WebContents>();
  private hiddenSequence = 0;
  private creating?: { profile: Session; guest?: WebContents };

  constructor(private windowForHost = (host: WebContents) => BrowserWindow.fromWebContents(host)) {}

  /** The global creation hook must classify this synchronously, before any navigation policy. */
  isCreating(contents: WebContents): boolean {
    const pending = this.creating;
    if (!pending || contents.session !== pending.profile || (pending.guest && pending.guest !== contents)) return false;
    pending.guest = contents;
    return true;
  }

  private owned(host: WebContents, slot: unknown): Preview | undefined {
    if (typeof slot !== 'string' || !SLOT.test(slot)) return;
    const preview = this.previews.get(slot);
    return preview?.host === host ? preview : undefined;
  }

  async mount(host: WebContents, slot: unknown, html: unknown, thumbnail?: { width: number }): Promise<PiPreviewThumbnail | void> {
    if (thumbnail !== undefined && (!thumbnail || !Number.isInteger(thumbnail.width)
      || thumbnail.width < 1 || thumbnail.width > 4096)) throw new Error('pi_preview_invalid');
    if (typeof slot !== 'string' || !SLOT.test(slot) || typeof html !== 'string') throw new Error('pi_preview_invalid');
    const document = previewDocument(html);
    const window = this.windowForHost(host);
    if (host.isDestroyed() || !window || window.isDestroyed() || window.webContents !== host) throw new Error('pi_preview_unauthorized');
    if (this.locked.has(host)) throw new Error('pi_preview_locked');
    if (this.previews.has(slot)) throw new Error('pi_preview_conflict');
    const hostFull = [...this.previews.values()].filter(p => p.host === host).length >= MAX_PER_HOST;
    if (hostFull || this.previews.size >= MAX_TOTAL) {
      const oldest = [...this.previews.entries()]
        .filter(([, p]) => (!hostFull || p.host === host) && !p.loading && !p.visible && p.hiddenAt !== undefined)
        .sort((a, b) => a[1].hiddenAt! - b[1].hiddenAt!)[0];
      if (!oldest) throw new Error('pi_preview_limit');
      this.release(oldest[1].host, oldest[0]);
      if (!oldest[1].host.isDestroyed()) oldest[1].host.send(IPC_CHANNELS.PI_PREVIEW_EVICTED, oldest[0]);
    }
    const profile = session.fromPartition(`pi-preview-${randomUUID()}`, { cache: false });
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    profile.setDevicePermissionHandler(() => false);
    profile.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    profile.on('will-download', event => event.preventDefault());
    let bootstrap: string | undefined = `data:text/html;charset=utf-8;base64,${Buffer.from(document, 'utf8').toString('base64')}`;
    profile.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => callback({ cancel:
      !(details.url === bootstrap && details.resourceType === 'mainFrame')
      && !(details.url === 'about:srcdoc' && details.resourceType === 'subFrame')
      && !(details.resourceType === 'image' && details.url.startsWith('data:image/')),
    }));
    // WebRTC's non-HTTP sockets also have no usable route; no real user profile is touched.
    const proxyReady = profile.setProxy({ proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' });
    this.creating = { profile };
    let view: WebContentsView;
    try {
      view = new WebContentsView({ webPreferences: {
        session: profile, sandbox: true, contextIsolation: true, offscreen: !!thumbnail,
        nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
        webSecurity: true, webviewTag: false, devTools: false, disableDialogs: true,
        focusOnNavigation: false, navigateOnDragDrop: false, safeDialogs: true,
        autoplayPolicy: 'document-user-activation-required', spellcheck: false,
      } });
    } catch (error) {
      bootstrap = undefined;
      void proxyReady.catch(() => {});
      profile.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (_details, callback) => callback({ cancel: true }));
      void profile.clearStorageData().catch(() => {});
      throw error;
    } finally { this.creating = undefined; }
    const guest = view.webContents;
    const cleanupHost = () => { if (this.owned(host, slot) === preview) this.release(host, slot); };
    const navigationHost = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument) cleanupHost();
    };
    const preview: Preview = { host, window, view, profile, visible: false, activated: false, loading: true, revision: 0,
      disposeHost: () => {
        bootstrap = undefined;
        host.removeListener('destroyed', cleanupHost);
        host.removeListener('render-process-gone', cleanupHost);
        host.removeListener('did-start-navigation', navigationHost);
        window.removeListener('closed', cleanupHost);
      } };
    this.previews.set(slot, preview);
    host.once('destroyed', cleanupHost);
    host.once('render-process-gone', cleanupHost);
    host.on('did-start-navigation', navigationHost);
    window.once('closed', cleanupHost);
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
    guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    guest.setAudioMuted(true);
    guest.setIgnoreMenuShortcuts(true);
    guest.on('will-navigate', event => event.preventDefault());
    let initialSrcdoc = true;
    guest.on('will-frame-navigate', event => {
      if (initialSrcdoc && !event.isMainFrame && event.url === 'about:srcdoc') { initialSrcdoc = false; return; }
      event.preventDefault();
    });
    guest.on('will-redirect', event => event.preventDefault());
    guest.on('will-attach-webview', event => event.preventDefault());
    guest.on('select-bluetooth-device', (event, _devices, callback) => { event.preventDefault(); callback(''); });
    guest.on('before-mouse-event', (event, mouse) => {
      if (!preview.visible || this.locked.has(host) || !this.foreground(preview)) {
        event.preventDefault();
        return;
      }
      // Only explicitly opened panels are visible. Let Chromium hit-test hover and
      // deliver the original click, but never grant keyboard focus on hover alone.
      if (!preview.activated && mouse.type === 'mouseDown' && mouse.button === 'left') {
        preview.activated = true;
        guest.focus();
      }
    });
    guest.on('focus', () => {
      if ((!preview.activated || !preview.visible || this.locked.has(host))
        && !host.isDestroyed() && this.foreground(preview)) host.focus();
    });
    guest.on('blur', () => { preview.activated = false; });
    guest.on('before-input-event', (event, input) => {
      if (input.key === 'Escape') {
        event.preventDefault();
        if (input.type === 'keyDown' && preview.visible && !this.locked.has(host) && !host.isDestroyed() && this.foreground(preview)) {
          host.focus();
          host.send(IPC_CHANNELS.PI_PREVIEW_ESCAPE, slot);
        }
      } else if (!preview.activated || !preview.visible || this.locked.has(host) || !this.foreground(preview)) event.preventDefault();
    });
    guest.once('destroyed', cleanupHost);
    guest.once('render-process-gone', cleanupHost);
    try {
      view.setVisible(false);
      view.setBackgroundColor('#00000000');
      view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
      window.contentView.addChildView(view);
      await proxyReady;
      if (this.owned(host, slot) !== preview) return;
      await guest.loadURL(bootstrap);
      if (thumbnail) {
        // A native child cannot scroll in sync with the desktop compositor. Only
        // pixels leave this isolated, never-visible guest, not its HTML or events.
        const { width } = thumbnail;
        await guest.executeJavaScript(`Object.assign(document.querySelector('iframe').style,{width:'${width}px',height:'${THUMBNAIL_HEIGHT}px'});
          new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
        // scrollHeight includes the viewport even for short content. Measure the
        // root box in the opaque frame itself, treating its result as untrusted.
        const measured = await guest.mainFrame.frames[0]?.executeJavaScript(`(() => {
          const root = document.documentElement;
          return root.scrollHeight > innerHeight ? root.scrollHeight : root.getBoundingClientRect().bottom;
        })()`);
        const natural = typeof measured === 'number' && Number.isFinite(measured) && measured > 0 ? Math.ceil(measured) : THUMBNAIL_HEIGHT;
        const height = Math.min(THUMBNAIL_HEIGHT, natural);
        const image = await guest.capturePage({ x: 0, y: 0, width, height });
        if (image.isEmpty() || this.owned(host, slot) !== preview || this.locked.has(host)) throw new Error('pi_preview_unavailable');
        return { src: image.toDataURL(), cropped: natural > height };
      }
      preview.loading = false;
    } finally {
      if (preview.loading && this.owned(host, slot) === preview) this.release(host, slot);
    }
  }

  private hide(preview: Preview): void {
    preview.revision++;
    preview.visible = false;
    preview.activated = false;
    preview.hiddenAt ??= ++this.hiddenSequence;
    preview.view.setVisible(false);
    const guest = preview.view.webContents;
    if (!guest.isDestroyed()) {
      if (guest.isFocused() && !preview.host.isDestroyed() && this.foreground(preview)) preview.host.focus();
      void guest.executeJavaScript("document.querySelector('iframe')?.setAttribute('inert','')").catch(() => {});
    }
  }

  private foreground(preview: Preview): boolean {
    const window = preview.window;
    return !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused();
  }

  /** Only admitted desktop user actions may move keyboard focus into a visible guest. */
  async activate(host: WebContents, slot: unknown): Promise<void> {
    const preview = this.owned(host, slot);
    if (!preview || preview.loading || !preview.visible || this.locked.has(host) || !this.foreground(preview)) return;
    const guest = preview.view.webContents;
    if (guest.isDestroyed()) return;
    preview.activated = true;
    guest.focus();
    await guest.executeJavaScript("if(document.hasFocus())document.querySelector('iframe').focus()").catch(() => {});
  }

  async layout(host: WebContents, slot: unknown, layout: unknown): Promise<void> {
    const preview = this.owned(host, slot);
    if (!preview) return;
    if (!validPreviewLayout(layout)) { this.hide(preview); return; }
    if (layout.mode === 'hidden' || this.locked.has(host)) { this.hide(preview); return; }
    if (preview.loading) return;
    const zoom = host.getZoomFactor();
    const size = preview.window.getContentBounds();
    const x = Math.max(0, Math.ceil(layout.clip.x * zoom));
    const y = Math.max(0, Math.ceil(layout.clip.y * zoom));
    const right = Math.min(size.width, Math.floor((layout.clip.x + layout.clip.width) * zoom));
    const bottom = Math.min(size.height, Math.floor((layout.clip.y + layout.clip.height) * zoom));
    if (right <= x || bottom <= y) { this.hide(preview); return; }
    const revision = ++preview.revision;
    preview.hiddenAt = undefined;
    const guest = preview.view.webContents;
    if (guest.isDestroyed()) return;
    // Move the clipped viewport immediately. Hiding and reattaching it on every
    // scroll tick makes it flicker and trail the host by a guest round trip.
    preview.view.setBounds({ x, y, width: right - x, height: bottom - y });
    const guestZoom = zoom * layout.paneZoom;
    if (preview.zoom !== guestZoom) {
      guest.setZoomFactor(guestZoom);
      preview.zoom = guestZoom;
    }
    const style = JSON.stringify({
      left: `${(layout.x - x / zoom) / layout.paneZoom}px`,
      top: `${(layout.y - y / zoom) / layout.paneZoom}px`,
      width: `${layout.width / layout.paneZoom}px`, height: `${layout.height / layout.paneZoom}px`,
    });
    if (preview.visible && preview.frameStyle === style) return;
    preview.frameStyle = undefined;
    try { await guest.executeJavaScript(`Object.assign(document.querySelector('iframe').style,${style});document.querySelector('iframe').inert=false`); }
    catch {
      if (this.owned(host, slot) === preview && revision === preview.revision) this.hide(preview);
      return;
    }
    if (this.owned(host, slot) !== preview || revision !== preview.revision || this.locked.has(host) || guest.isDestroyed()) return;
    preview.frameStyle = style;
    if (preview.visible) return;
    preview.view.setVisible(true);
    preview.visible = true;
  }

  release(host: WebContents, slot: unknown): void {
    const preview = this.owned(host, slot);
    if (!preview) return;
    this.previews.delete(slot as string);
    preview.disposeHost();
    // Electron retains memory sessions. Replace the bootstrap-capturing closure,
    // but keep disposed guests fail-closed while their connections wind down.
    preview.profile.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (_details, callback) => callback({ cancel: true }));
    this.hide(preview);
    if (!preview.window.isDestroyed()) preview.window.contentView.removeChildView(preview.view);
    if (!preview.view.webContents.isDestroyed()) preview.view.webContents.close({ waitForBeforeUnload: false });
    void preview.profile.closeAllConnections().catch(() => {});
    void preview.profile.clearStorageData().catch(() => {});
    void preview.profile.clearCache().catch(() => {});
  }

  setLocked(host: WebContents, locked: boolean): void {
    if (this.locked.has(host) === locked) return;
    if (locked) this.locked.add(host); else this.locked.delete(host);
    for (const preview of this.previews.values()) if (preview.host === host) this.hide(preview);
  }
}

export const piQuestionPreviews = new PiQuestionPreviews();
