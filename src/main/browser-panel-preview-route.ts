import { BrowserWindow, type WebContents } from 'electron';
import { targetForCaller } from './v2-bridge';
import { browserPanelPreviews, previewDocumentCheckpoint } from './browser-panel-preview-runtime';
import { validatePreviewSource } from './browser-panel-preview';
import type { BrowserPreviewDescriptor, BrowserPreviewIdentity, BrowserPreviewSource } from '../shared/browser-preview';

/** A stalled renderer must not apply a queued panel mutation after its RPC expired. */
function callRenderer(host: WebContents, expression: string, deadline: number): Promise<any> {
  return host.executeJavaScript(`Date.now() < ${deadline} ? ${expression} : { error: 'Browser panel readiness timed out after 5s' }`);
}

/** Renderer inspection preserves upstream caller, closed-panel and docked-panel rules. */
async function inspect(host: WebContents, workspaceId: string | undefined, reveal: boolean, deadline: number, caller?: string): Promise<string> {
  const result = await callRenderer(host,
    `window.__wmux_browserPanelTarget?.(${JSON.stringify(workspaceId)}, ${reveal}, ${JSON.stringify(caller)})`, deadline,
  );
  if (typeof result?.surfaceId !== 'string' || !result.surfaceId.startsWith('browser-') || result.error) {
    throw new Error(result?.error ?? 'Browser panel target unavailable');
  }
  return result.surfaceId.slice('browser-'.length);
}

/** Once applied in time, an acknowledgement is governed only by owner lifecycle. */
async function publishPreview(host: WebContents, workspaceId: string, descriptor: BrowserPreviewDescriptor | undefined,
  check: () => void, deadline: number, caller?: string): Promise<void> {
  check();
  if (Date.now() >= deadline) throw new Error('Browser panel readiness timed out after 5s');
  const applied = await callRenderer(host, `window.__wmux_browserPanelPreview?.(${JSON.stringify(workspaceId)}, ${JSON.stringify(descriptor)}, ${JSON.stringify(caller)})`, deadline);
  check();
  if (!applied?.ok) throw new Error(applied?.error ?? 'Could not display preview');
}

async function changePreview(host: WebContents, workspaceId: string, source: BrowserPreviewSource | undefined,
  checkDocument: (host: WebContents) => void, checkpoint: number, deadline: number, caller?: string, expected?: BrowserPreviewIdentity): Promise<BrowserPreviewIdentity> {
  return browserPanelPreviews.change(host.id, workspaceId, async (assertCurrent) => {
    const check = () => { assertCurrent(); checkDocument(host); };
    check();
    await inspect(host, workspaceId, false, deadline, caller);
    check();
    if (expected) {
      const current = browserPanelPreviews.current(host.id, workspaceId);
      if (current?.id !== expected.id || current.revision !== expected.revision) throw new Error('Preview revision is no longer current');
    }
    return browserPanelPreviews.open(host.id, workspaceId, source, check,
      (descriptor) => publishPreview(host, workspaceId, descriptor, check, deadline, caller));
  }, checkpoint);
}

export async function reloadLocalPreview(host: WebContents, workspaceId: string, expected: BrowserPreviewIdentity): Promise<BrowserPreviewIdentity> {
  return changePreview(host, workspaceId, undefined, previewDocumentCheckpoint(), browserPanelPreviews.checkpoint(), Infinity, undefined, expected);
}

export type PreviewLocation = { win: BrowserWindow; workspaceId: string };
export type LocalPreviewResult = { handled: true; result: unknown } | { handled: false; location?: PreviewLocation };

/** Local display commands stop here, before any generic CDP/engine resolution. */
export async function handleLocalPreview(method: string, params: any): Promise<LocalPreviewResult> {
  if (params?.panel !== true) return { handled: false };
  const local = method === 'browser.navigate' && (params.file !== undefined || params.dir !== undefined);
  if (local) {
    const invalid = validatePreviewSource(params);
    if (invalid || params.url !== undefined) throw Object.assign(new Error(invalid ?? 'A local preview cannot include a URL'), { rpcCode: -32602 });
  } else if (params.file !== undefined || params.dir !== undefined || params.entry !== undefined || (params.js !== undefined && method !== 'browser.eval')) {
    throw Object.assign(new Error('Local source flags require a local panel open'), { rpcCode: -32602 });
  }
  if (!local && !browserPanelPreviews.hasAny()) return { handled: false };
  const documentCheck = previewDocumentCheckpoint();
  const deadline = Date.now() + 5000;
  const checkDocument = (host: WebContents) => {
    documentCheck(host);
    if (Date.now() >= deadline) throw new Error('Browser panel readiness timed out after 5s');
  };
  const checkpoint = browserPanelPreviews.checkpoint();
  const focused = BrowserWindow.getFocusedWindow();
  const target = params.caller === undefined ? (focused ? { win: focused, workspaceId: undefined } : null) : await targetForCaller(params.caller);
  if (!target || (params.caller !== undefined && !target.workspaceId)) throw new Error('No owning workspace for browser panel caller');
  const host = target.win.webContents;
  checkDocument(host);
  if (!local && !browserPanelPreviews.hasOwner(host.id)) return { handled: false };
  const workspaceId = await inspect(host, target.workspaceId, method === 'browser.navigate', deadline, params.caller);
  checkDocument(host);
  const location = { win: target.win, workspaceId };
  if (local) {
    return { handled: true, result: await changePreview(host, workspaceId, params, documentCheck, checkpoint, deadline, params.caller) };
  }
  // Read current only after earlier source I/O and publication have settled.
  // A URL open or reload must not overtake an in-flight first local open.
  return browserPanelPreviews.change<LocalPreviewResult>(host.id, workspaceId, async (assertCurrent) => {
    const check = () => { assertCurrent(); documentCheck(host); };
    check();
    await inspect(host, workspaceId, false, deadline, params.caller);
    check();
    const current = browserPanelPreviews.current(host.id, workspaceId);
    if (!current) return { handled: false, location };
    if (method === 'browser.reload') {
      const result = await browserPanelPreviews.open(host.id, workspaceId, undefined, check,
        (descriptor) => publishPreview(host, workspaceId, descriptor, check, deadline, params.caller));
      return { handled: true, result };
    }
    if (method !== 'browser.navigate') {
      throw new Error('Local previews are display-only; open an http(s) URL for browser automation');
    }
    await publishPreview(host, workspaceId, undefined, check, deadline, params.caller);
    browserPanelPreviews.retire(host.id, workspaceId);
    return { handled: false, location };
  }, checkpoint);
}
