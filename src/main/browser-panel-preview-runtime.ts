/**
 * Electron boundary for local previews. The scheme exists only in an ephemeral
 * session; requests require a current grant AND its synchronously claimed guest.
 * No guest preload or automation bridge is installed.
 */
import { protocol, session, webContents, type WebContents, type WebPreferences } from 'electron';
import { BrowserPanelPreviews } from './browser-panel-preview';
import { BROWSER_PREVIEW_SCHEME, BROWSER_PREVIEW_PARTITION } from '../shared/browser-preview';

export const browserPanelPreviews = new BrowserPanelPreviews();
const documents = new Map<number, number>();
let previewSession: Electron.Session | undefined;

/** Called before app readiness; no default-session handler is ever installed. */
export function registerPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: BROWSER_PREVIEW_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
}

export function installPreviewSession(): void {
  previewSession = session.fromPartition(BROWSER_PREVIEW_PARTITION);
  previewSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  previewSession.setPermissionCheckHandler(() => false);
  previewSession.on('will-download', (event) => event.preventDefault());
  previewSession.webRequest.onBeforeRequest((details, callback) => callback({
    cancel: !['GET', 'HEAD'].includes(details.method)
      || !browserPanelPreviews.allows(details.webContentsId, details.url),
  }));
  previewSession.protocol.handle(BROWSER_PREVIEW_SCHEME, (request) => browserPanelPreviews.resource(request.url, request.method));
}

export function isPreviewGuest(contents: WebContents): boolean {
  return !!previewSession && contents.session === previewSession;
}

/** Loss of a desktop document invalidates queued work as well as live grants. */
export function watchPreviewOwner(contents: WebContents): void {
  documents.set(contents.id, 0);
  const invalidate = () => {
    documents.set(contents.id, (documents.get(contents.id) ?? 0) + 1);
    browserPanelPreviews.invalidateOwner(contents.id);
  };
  // Attempted navigations can be cancelled by the desktop's navigation lock.
  // Only a committed main-frame document change retires its previews.
  contents.on('did-navigate', invalidate);
  contents.on('render-process-gone', invalidate);
  contents.once('destroyed', () => { invalidate(); documents.delete(contents.id); });
}

/** Always called after ordinary hardening, including for ordinary attachments. */
export function parkPreviewAttachment(owner: WebContents, event: { preventDefault(): void },
  prefs: WebPreferences, params: Record<string, string>): boolean {
  const decision = browserPanelPreviews.park(owner.id, params.partition, params.src);
  if (decision === 'ordinary') return false;
  if (decision === 'deny' || owner.getType() !== 'window' || !documents.has(owner.id)) {
    event.preventDefault();
    return true;
  }
  prefs.sandbox = true;
  prefs.nodeIntegrationInSubFrames = false;
  prefs.nodeIntegrationInWorker = false;
  prefs.webviewTag = false;
  prefs.webSecurity = true;
  prefs.allowRunningInsecureContent = false;
  delete prefs.preload;
  return true;
}

/** Runs synchronously in web-contents-created, before the first scheme request. */
export function claimPreviewGuest(guest: WebContents): void {
  const claimed = browserPanelPreviews.claim(guest.id);
  guest.setWindowOpenHandler(() => ({ action: 'deny' }));
  guest.on('will-frame-navigate', (details) => {
    if (!details.isMainFrame || !browserPanelPreviews.allows(guest.id, details.url)) details.preventDefault();
  });
  guest.on('will-redirect', (event, url) => {
    if (!browserPanelPreviews.allows(guest.id, url)) event.preventDefault();
  });
  guest.once('destroyed', () => browserPanelPreviews.release(guest.id));
  if (!claimed) guest.close();
}

export function verifyPreviewHost(guest: WebContents, host: WebContents): void {
  if (!browserPanelPreviews.attached(guest.id, host.id) || guest.hostWebContents !== host) guest.close();
}

/** Capture before asynchronous window lookup so document replacement cancels work. */
export function previewDocumentCheckpoint(): (host: WebContents) => void {
  const epochs = new Map(documents);
  return (host) => {
    if (host.isDestroyed() || !epochs.has(host.id) || epochs.get(host.id) !== documents.get(host.id)) {
      throw new Error('Preview owner document was closed');
    }
  };
}
