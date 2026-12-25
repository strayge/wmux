import { app, BaseWindow, BrowserWindow, WebContentsView, type Rectangle, type Session, type WebContents } from 'electron';
import { BROWSER_SURFACE_ID_RE, IPC_CHANNELS } from '../shared/types';
import type { BrowserViewCommand, BrowserViewEvent, BrowserViewLayout, BrowserViewState } from '../shared/browser-view';
import { popupBridgeSource } from '../shared/popup-bridge';
import { installPageZoom } from './webcontents-zoom';
import { BrowserProfiles, browserProfiles } from './browser-profiles';
import { readGuestHistory, restoreInitialHistory } from './browser-history-restore';

const SLOT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLD_BOUNDS = { x: 0, y: 0, width: 1024, height: 768 };
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const SIMPLE_COMMANDS = new Set(['back', 'forward', 'reload', 'stop', 'cut', 'copy', 'paste', 'selectAll', 'focus', 'blur', 'release']);

interface OwnedView {
  host: WebContents;
  surfaceId: string;
  slot?: string;
  view?: WebContentsView;
  window: BrowserWindow;
  state: BrowserViewState;
  visible: boolean;
  revision: number;
  capturing: boolean;
  crashReloadedAt?: number;
  pageZoom: Map<string, number>;
  setPaneZoom?: (scale: number) => void;
  layout?: Extract<BrowserViewLayout, { mode: 'visible' }>;
  parked?: { window: BaseWindow; restore: () => void };
  paintInterrupted?: boolean;
}

const restoreMessage = 'Restore the hidden or minimized wmux window for clicks and screenshots. It does not need focus.';

/** Windows parking is limited to minimized owners; Cmd+H must not unhide macOS. */
export function canParkBrowser(win: BaseWindow): boolean {
  return process.platform === 'win32' ? !win.isDestroyed() && win.isMinimized() : process.platform === 'darwin' && !app.isHidden();
}

export function isBrowserWindowShown(win: BaseWindow): boolean {
  return !win.isDestroyed() && !win.isMinimized() && win.isVisible() && (process.platform !== 'darwin' || !app.isHidden());
}

export function requireBrowserPaintWindow(win: BaseWindow | undefined): void {
  if (!win || !isBrowserWindowShown(win)) throw new Error(restoreMessage);
}

/** Never let renderer commands or page redirects reach privileged URL schemes. */
function safeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192) return false;
  if (value === 'about:blank') return true;
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}

function validIdentity(surfaceId: unknown, slot?: unknown): boolean {
  return typeof surfaceId === 'string' && BROWSER_SURFACE_ID_RE.test(surfaceId)
    && (slot === undefined || (typeof slot === 'string' && SLOT_RE.test(slot)));
}

function validLayout(value: unknown): value is BrowserViewLayout {
  if (!value || typeof value !== 'object') return false;
  const layout = value as BrowserViewLayout;
  if (layout.mode === 'hidden' || layout.mode === 'freeze') return true;
  return layout.mode === 'visible' && [layout.x, layout.y, layout.width, layout.height].every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 100000)
    && layout.width >= 0 && layout.height >= 0
    && (layout.paneZoom === undefined || (Number.isFinite(layout.paneZoom) && layout.paneZoom >= 0.5 && layout.paneZoom <= 2));
}

function validCommand(value: unknown): value is BrowserViewCommand {
  if (!value || typeof value !== 'object') return false;
  const command = value as BrowserViewCommand;
  if (command.type === 'navigate') return safeUrl(command.url);
  if (command.type === 'inspect') return [command.x, command.y].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100000);
  return SIMPLE_COMMANDS.has(command.type);
}

/** One native guest per logical surface; renderer slots only borrow its display. */
export class BrowserViews {
  private views = new Map<string, OwnedView>();
  private locked = new WeakSet<WebContents>();
  private creating?: { session: Session; guest?: WebContents };

  constructor(
    private profiles: BrowserProfiles = browserProfiles,
    private windowForHost: (host: WebContents) => BrowserWindow | null = (host) => BrowserWindow.fromWebContents(host),
    private createView: (profile: Session) => WebContentsView = (profile) => new WebContentsView({ webPreferences: {
      session: profile,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: false,
      focusOnNavigation: false,
      autoplayPolicy: 'document-user-activation-required',
    } }),
  ) {}

  /** Called synchronously by the app's sole web-contents-created security hook. */
  isCreating(contents: WebContents): boolean {
    const pending = this.creating;
    if (!pending || contents.session !== pending.session || contents.isDestroyed()) return false;
    if (pending.guest && pending.guest !== contents) return false;
    pending.guest = contents;
    return true;
  }

  private forGuest(guest: WebContents): OwnedView | undefined {
    const id = this.profiles.surfaceForGuest(guest);
    const record = id && this.views.get(id);
    return record && record.view?.webContents === guest ? record : undefined;
  }

  /** The desktop remains the security and focus owner even while another window paints. */
  paintWindow(guest: WebContents): BaseWindow | undefined {
    const record = this.forGuest(guest);
    if (!record || this.locked.has(record.host)) return;
    if (record.paintInterrupted) throw new Error('Browser window changed during automation; check the page before retrying.');
    return record.parked?.window ?? record.window;
  }

  /** Called inside the guest's serial queue, once for the whole command, not per CDP packet. */
  beginPaint(guest: WebContents): (() => void) | undefined {
    const record = this.forGuest(guest);
    const view = record?.view;
    if (!record || !view || record.window.isDestroyed() || this.locked.has(record.host)) throw new Error(restoreMessage);
    const owner = record.window;
    if (isBrowserWindowShown(owner)) return;
    if (!canParkBrowser(owner) || record.parked) throw new Error(restoreMessage);
    const bounds = view.getBounds();
    const helper = new BaseWindow({
      show: false, focusable: false, skipTaskbar: true, frame: false, hasShadow: false,
      hiddenInMissionControl: true, enableLargerThanScreen: true,
      x: -bounds.width - 100, y: -bounds.height - 100, width: bounds.width, height: bounds.height,
    });
    const restore = () => {
      if (record.parked?.window !== helper) return;
      record.parked = undefined;
      record.paintInterrupted = true;
      owner.removeListener('show', restore);
      owner.removeListener('restore', restore);
      owner.removeListener('closed', restore);
      try {
        if (!helper.isDestroyed()) helper.contentView.removeChildView(view);
        if (owner.isDestroyed() || guest.isDestroyed() || record.view !== view) return;
        view.setVisible(false);
        owner.contentView.addChildView(view);
        if (record.layout && record.slot && !this.locked.has(record.host)) this.place(record, view, record.layout);
        else view.setBounds(bounds);
      } finally {
        if (!helper.isDestroyed()) helper.destroy();
      }
    };
    const finish = () => {
      restore();
      if (record.view === view) record.paintInterrupted = false;
    };
    record.parked = { window: helper, restore };
    record.visible = false;
    record.revision++;
    try {
      helper.setOpacity(0);
      helper.setIgnoreMouseEvents(true);
      helper.excludedFromShownWindowsMenu = true;
      if (helper.getOpacity() !== 0 || !canParkBrowser(owner)) throw new Error(restoreMessage);
      owner.once('show', restore);
      owner.once('restore', restore);
      owner.once('closed', restore);
      owner.contentView.removeChildView(view);
      helper.contentView.addChildView(view);
      view.setBounds({ ...bounds, x: 0, y: 0 });
      view.setVisible(true);
      helper.showInactive();
      requireBrowserPaintWindow(this.paintWindow(guest));
      return finish;
    } catch (error) {
      finish();
      throw error;
    }
  }

  private hostWindow(host: WebContents): BrowserWindow {
    if (host.isDestroyed()) throw new Error('browser_host_destroyed');
    const window = this.windowForHost(host);
    if (!window || window.isDestroyed() || window.webContents !== host) throw new Error('browser_host_unauthorized');
    return window;
  }

  private owned(host: WebContents, surfaceId: string, slot?: string): OwnedView | undefined {
    if (!validIdentity(surfaceId, slot) || host.isDestroyed()) return undefined;
    const record = this.views.get(surfaceId);
    return record?.host === host && (slot === undefined || record.slot === slot) ? record : undefined;
  }

  async mountView(host: WebContents, surfaceId: string, slot: string, url: string, history?: unknown): Promise<BrowserViewState> {
    if (!validIdentity(surfaceId, slot) || typeof slot !== 'string' || !safeUrl(url)) throw new Error('browser_view_invalid');
    const window = this.hostWindow(host);
    if (this.locked.has(host)) throw new Error('browser_host_locked');
    let record = this.views.get(surfaceId);
    if (record && record.host !== host) throw new Error('browser_surface_conflict');
    if (!record) {
      this.profiles.prepare(host, surfaceId);
      record = { host, surfaceId, window, slot, visible: false, revision: 0, capturing: false, pageZoom: new Map(),
        state: { guestId: 0, url, title: '', loading: false, canGoBack: false, canGoForward: false, history: null } };
      this.views.set(surfaceId, record);
      const owned = record;
      this.profiles.onRetire(host, surfaceId, () => {
        this.closeView(owned);
        this.views.delete(surfaceId);
      });
    }
    this.conceal(record);
    // No await before binding: an immediate React cleanup must release this slot.
    record.slot = slot;
    if (!record.view) this.openView(record, record.state.history ?? history);
    const state = this.readState(record);
    this.publish(record, { type: 'state', state });
    return state;
  }

  private openView(record: OwnedView, history: unknown): void {
    const profile = this.profiles.sessionFor(record.host, record.surfaceId);
    if (!profile) throw new Error('browser_surface_retired');
    this.creating = { session: profile };
    let view: WebContentsView;
    try { view = this.createView(profile); } finally { this.creating = undefined; }
    record.view = view;
    record.paintInterrupted = false;
    const guest = view.webContents;
    try {
      if (!this.profiles.attach(record.host, guest)) throw new Error('browser_guest_unauthorized');
      record.setPaneZoom = installPageZoom(guest, record.pageZoom);
      // A view first attached while hidden can keep a 0 × 0 viewport on macOS.
      // Size the empty widget while attached, then hide it before any navigation.
      record.window.contentView.addChildView(view);
      view.setBounds(COLD_BOUNDS);
      view.setVisible(false);
      const current = () => record.view === view && !guest.isDestroyed();
      if (process.platform === 'win32') {
        const restoreLayout = () => {
          if (current() && !record.parked && record.layout && record.slot && !this.locked.has(record.host)) this.place(record, view, record.layout);
        };
        record.window.on('restore', restoreLayout);
        guest.once('destroyed', () => record.window.removeListener('restore', restoreLayout));
      }
      const update = () => { if (current()) this.publish(record, { type: 'state', state: this.readState(record) }); };
      guest.on('dom-ready', () => {
        if (!current()) return;
        void guest.executeJavaScript(popupBridgeSource()).catch(() => {});
        update();
      });
      guest.on('did-start-loading', update);
      guest.on('did-stop-loading', update);
      guest.on('did-navigate', update);
      guest.on('did-navigate-in-page', update);
      guest.on('page-title-updated', update);
      guest.on('did-fail-load', update);
      guest.on('did-start-navigation', () => { if (current()) record.revision++; });
      const guardNavigation = (event: { url: string; preventDefault(): void }) => { if (!safeUrl(event.url)) event.preventDefault(); };
      guest.on('will-navigate', guardNavigation);
      guest.on('will-redirect', guardNavigation);
      guest.on('focus', () => {
        if (current() && record.visible && guest.isFocused()) this.publish(record, { type: 'focus' });
      });
      guest.on('before-mouse-event', (_event, input) => {
        if (current() && record.visible && input.type === 'mouseDown' && guest.isFocused()) this.publish(record, { type: 'focus' });
      });
      guest.on('update-target-url', (_event, url) => {
        if (current() && record.visible) this.publish(record, { type: 'hover', url: typeof url === 'string' ? url.slice(0, 8192) : '' });
      });
      guest.on('context-menu', (_event, params) => {
        if (!current() || !record.visible) return;
        this.publish(record, { type: 'context', params: {
          x: Math.max(0, Math.min(100000, Math.round(params.x || 0))),
          y: Math.max(0, Math.min(100000, Math.round(params.y || 0))),
          linkURL: params.linkURL?.slice(0, 8192), srcURL: params.srcURL?.slice(0, 8192),
          mediaType: params.mediaType?.slice(0, 32), selectionText: params.selectionText?.slice(0, 4096),
          isEditable: params.isEditable === true,
          editFlags: { canCut: params.editFlags?.canCut === true, canCopy: params.editFlags?.canCopy === true,
            canPaste: params.editFlags?.canPaste === true, canSelectAll: params.editFlags?.canSelectAll === true },
        } });
      });
      guest.on('render-process-gone', () => {
        if (!current()) return;
        record.revision++;
        record.state = { ...record.state, loading: false };
        this.publish(record, { type: 'state', state: record.state });
        const now = Date.now();
        if (record.crashReloadedAt === undefined || now - record.crashReloadedAt > 30000) {
          record.crashReloadedAt = now;
          guest.reload();
        }
      });
      guest.once('destroyed', () => {
        if (record.view !== view) return;
        record.revision++;
        record.parked?.restore();
        record.view = undefined;
        record.setPaneZoom = undefined;
        record.layout = undefined;
        record.visible = false;
        if (!record.window.isDestroyed()) record.window.contentView.removeChildView(view);
        record.state = { ...record.state, guestId: 0, loading: false };
        this.publish(record, { type: 'state', state: record.state });
      });
      if (!restoreInitialHistory(guest, record.state.url, history)) void guest.loadURL(record.state.url).catch(() => {});
    } catch (error) {
      this.closeView(record);
      throw error;
    }
  }

  private readState(record: OwnedView): BrowserViewState {
    const guest = record.view?.webContents;
    if (!guest || guest.isDestroyed()) return record.state;
    try {
      record.state = { guestId: guest.id, url: guest.getURL() || record.state.url, title: guest.getTitle().slice(0, 200),
        loading: guest.isLoading(), canGoBack: guest.navigationHistory.canGoBack(), canGoForward: guest.navigationHistory.canGoForward(),
        history: readGuestHistory(guest) };
    } catch { /* A crashed process may have no readable navigation history yet. */ }
    return record.state;
  }

  private publish(record: OwnedView, event: BrowserViewEvent): void {
    if (record.slot && !record.host.isDestroyed() && !this.locked.has(record.host)) {
      record.host.send(IPC_CHANNELS.BROWSER_VIEW_EVENT, record.surfaceId, record.slot, event);
    }
  }

  private conceal(record: OwnedView): void {
    record.revision++;
    record.visible = false;
    record.layout = undefined;
    if (record.parked) return;
    const guest = record.view?.webContents;
    const wasFocused = guest && !guest.isDestroyed() && guest.isFocused();
    record.view?.setVisible(false);
    if (wasFocused && !record.host.isDestroyed()) record.host.focus();
  }

  private closeView(record: OwnedView): void {
    const view = record.view;
    if (!view) return;
    this.readState(record);
    this.conceal(record);
    record.parked?.restore();
    record.view = undefined;
    record.setPaneZoom = undefined;
    if (!record.window.isDestroyed()) record.window.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    record.state = { ...record.state, guestId: 0, loading: false };
  }

  async layoutView(host: WebContents, surfaceId: string, slot: string, layout: BrowserViewLayout): Promise<string | null> {
    if (typeof slot !== 'string' || !validLayout(layout)) return null;
    const record = this.owned(host, surfaceId, slot);
    if (!record) return null;
    if (layout.mode === 'hidden' || this.locked.has(host)) { this.conceal(record); return null; }
    const view = record.view;
    if (!view || view.webContents.isDestroyed()) return null;
    if (layout.mode === 'visible') {
      // Retain the latest slot placement, but keep the viewport stable between
      // resolving an element and sending its press and release.
      record.layout = layout;
      if (!record.parked) this.place(record, view, layout);
      return null;
    }
    this.conceal(record);
    if (record.parked || record.capturing || record.window.isMinimized() || !record.window.isVisible()) return null;
    record.capturing = true;
    const revision = record.revision;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const image = await Promise.race([
        view.webContents.capturePage(undefined, { stayHidden: true }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1000); }),
      ]);
      if (record.revision !== revision || record.slot !== slot || record.view !== view || this.locked.has(host) || host.isDestroyed()) return null;
      if (!image || image.isEmpty()) return null;
      const size = image.getSize();
      const scale = Math.min(1, 1600 / size.width, 1000 / size.height);
      const thumbnail = scale < 1 ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) }) : image;
      const jpeg = thumbnail.toJPEG(75);
      return jpeg.length <= MAX_CAPTURE_BYTES ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : null;
    } catch { return null; } finally { clearTimeout(timer); record.capturing = false; }
  }

  private place(record: OwnedView, view: WebContentsView, layout: Extract<BrowserViewLayout, { mode: 'visible' }>): void {
    // Minimized Windows content bounds are 0 × 0. Keep the layout and viewport
    // until the owner's restore event can place it against real content bounds.
    if (process.platform === 'win32' && record.window.isMinimized()) {
      record.revision++;
      record.visible = false;
      view.setVisible(false);
      return;
    }
    const bounds = this.bounds(record, layout);
    if (bounds.width === 0 || bounds.height === 0) { this.conceal(record); return; }
    record.revision++;
    record.setPaneZoom?.(layout.paneZoom ?? 1);
    view.setBounds(bounds);
    view.setVisible(true);
    record.visible = true;
  }

  private bounds(record: OwnedView, layout: Extract<BrowserViewLayout, { mode: 'visible' }>): Rectangle {
    const zoom = record.host.getZoomFactor();
    const size = record.window.getContentBounds();
    const x = Math.max(0, Math.min(size.width, Math.round(layout.x * zoom)));
    const y = Math.max(0, Math.min(size.height, Math.round(layout.y * zoom)));
    const right = Math.max(x, Math.min(size.width, Math.round((layout.x + layout.width) * zoom)));
    const bottom = Math.max(y, Math.min(size.height, Math.round((layout.y + layout.height) * zoom)));
    return { x, y, width: right - x, height: bottom - y };
  }

  async commandView(host: WebContents, surfaceId: string, slot: string, command: BrowserViewCommand): Promise<void> {
    if (typeof slot !== 'string' || !validCommand(command)) return;
    const record = this.owned(host, surfaceId, slot);
    if (!record) return;
    if (command.type === 'release') {
      this.conceal(record);
      record.slot = undefined;
      return;
    }
    if (this.locked.has(host)) return;
    if (!record.view && command.type === 'reload') this.openView(record, record.state.history);
    const guest = record.view?.webContents;
    if (!guest || guest.isDestroyed()) return;
    switch (command.type) {
      case 'navigate':
        record.revision++;
        void guest.loadURL(command.url).catch(() => {});
        if (record.visible) guest.focus();
        break;
      case 'back': if (guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack(); break;
      case 'forward': if (guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward(); break;
      case 'reload': guest.reload(); break;
      case 'stop': guest.stop(); break;
      case 'focus': if (record.visible) guest.focus(); break;
      case 'blur': if (guest.isFocused()) host.focus(); break;
      case 'inspect': if (record.visible) guest.inspectElement(Math.round(command.x), Math.round(command.y)); break;
      default: guest[command.type]();
    }
  }

  async hibernateView(host: WebContents, surfaceId: string): Promise<void> {
    const record = this.owned(host, surfaceId);
    if (record && !record.slot) this.closeView(record);
  }

  setLocked(host: WebContents, locked: boolean): void {
    if (this.locked.has(host) === locked) return;
    if (locked) this.locked.add(host); else this.locked.delete(host);
    for (const record of this.views.values()) {
      if (record.host !== host) continue;
      this.conceal(record);
      if (locked) record.parked?.restore();
      if (locked && !record.view?.webContents.isDestroyed()) record.view?.webContents.closeDevTools();
      if (!locked) this.publish(record, { type: 'state', state: this.readState(record) });
    }
  }
}

export const browserViews = new BrowserViews();
