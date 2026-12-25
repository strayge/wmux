/** Logical browser identities are authoritative; guest attachment is only readiness. */
import { BrowserWindow } from 'electron';
import { browserProfiles } from './browser-profiles';
import { runBrowserCommand } from './browser-driver';
import { canParkBrowser, requireBrowserPaintWindow } from './browser-views';
import { BROWSER_SURFACE_ID_RE } from '../shared/types';

// Hidden native views retain a lease for background screenshots and navigation.
const KEEP_RENDERING_MS = 5 * 60_000;

type Respond = (result: any) => void;
type RespondError = (code: number, message: string) => void;
export interface BrowserInfo {
  surfaceId: string;
  title: string;
  url: string;
  workspaceId: string;
  workspaceName: string;
  panel?: boolean;
}
type LocatedBrowser = { info: BrowserInfo; win: BrowserWindow };
const READ_METHODS = new Set(['browser.snapshot', 'browser.get_text', 'browser.wait', 'browser.screenshot']);
const PAGE_METHODS = new Set([...READ_METHODS, 'browser.navigate', 'browser.click', 'browser.type', 'browser.fill', 'browser.eval', 'browser.back', 'browser.forward', 'browser.reload']);
function fail(message: string, rpcCode = -32602): never { throw Object.assign(new Error(message), { rpcCode }); }
const liveWindows = (windows: BrowserWindow[]) => windows.filter(win => !win.isDestroyed() && !win.webContents.isDestroyed());

/** A stalled desktop renderer cannot queue a mutation after the request expires. */
async function rendererCall(win: BrowserWindow, script: string): Promise<any> {
  const deadline = Date.now() + 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      win.webContents.executeJavaScript(`Date.now() < ${deadline} ? (${script}) : null`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Browser host renderer timed out after 5s')), 5000); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Never leak credentials or transient tokens through discovery or error candidates. */
export function redactBrowserUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'file:', 'about:'].includes(url.protocol)) return `${url.protocol}`;
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.toString();
  } catch { return ''; }
}

async function inventory(windows: BrowserWindow[]): Promise<LocatedBrowser[]> {
  const groups = await Promise.all(liveWindows(windows).map(async win => {
    const rows = await rendererCall(win, 'window.__wmux_listBrowsers?.() ?? []').catch(() => []);
    return (Array.isArray(rows) ? rows : []).filter((row: any) => typeof row?.surfaceId === 'string').map((info: BrowserInfo) => ({
      win, info: { ...info, url: redactBrowserUrl(info.url) },
    }));
  }));
  return groups.flat();
}

async function workspaceContext(params: any, windows: BrowserWindow[]): Promise<{ win: BrowserWindow; workspaceId: string } | null> {
  if (!params?.caller && !params?.workspaceId) return null;
  const matches = await Promise.all(liveWindows(windows).map(async win => {
    const context = await rendererCall(win,
      `window.__wmux_browserWorkspace?.(${JSON.stringify(params?.caller)}, ${JSON.stringify(params?.workspaceId)}) ?? null`,
    ).catch(() => null);
    return context?.workspaceId ? { win, workspaceId: context.workspaceId as string } : null;
  }));
  const found = matches.filter(match => match !== null);
  if (found.length > 1) fail('Ambiguous caller workspace; pass a unique workspace or surface ID');
  return found[0] ?? null;
}

function candidatesError(message: string, rows: LocatedBrowser[]): never {
  return fail(`${message} Use wmux browser list and --surface <surfaceId>. Candidates: ${JSON.stringify(rows.map(row => row.info))}`, -32000);
}

async function resolveTarget(method: string, params: any, rows: LocatedBrowser[], windows: BrowserWindow[]): Promise<LocatedBrowser> {
  if (params?.surfaceId) {
    const matches = rows.filter(row => row.info.surfaceId === params.surfaceId);
    if (matches.length !== 1) candidatesError(matches.length ? 'Duplicate browser surface identity.' : 'Unknown or closed browser surface.', rows);
    return matches[0];
  }
  if (!READ_METHODS.has(method)) fail('This browser command requires an explicit --surface <surfaceId>');
  const context = params?.caller ? await workspaceContext({ caller: params.caller }, windows) : null;
  if (!context) candidatesError('Cannot infer a browser without a live caller workspace.', rows);
  const scoped = rows.filter(row => row.win === context.win && row.info.workspaceId === context.workspaceId);
  if (scoped.length !== 1) candidatesError(scoped.length ? 'More than one browser matches the caller workspace.' : 'No open browser in the caller workspace.', scoped);
  if (rows.filter(row => row.info.surfaceId === scoped[0].info.surfaceId).length !== 1) candidatesError('Duplicate browser surface identity.', rows);
  return scoped[0];
}

/** A lease wakes a sleeping logical tab before its guest needs to exist. */
async function readyGuest(target: LocatedBrowser): Promise<Electron.WebContents> {
  const { win, info } = target;
  if (win.isDestroyed() || win.webContents.isDestroyed()) fail('Browser host window is closed', -32000);
  const granted = await rendererCall(win,
    `window.__wmux_keepBrowserRendering?.(${JSON.stringify(info.surfaceId)}, ${KEEP_RENDERING_MS}) ?? false`,
  );
  if (!granted) fail('Browser surface is no longer available', -32000);
  const deadline = Date.now() + 5000;
  do {
    const guest = browserProfiles.guestFor(win.webContents, info.surfaceId);
    if (guest) {
      if (guest.isDestroyed() || win.isDestroyed() || win.webContents.isDestroyed() || browserProfiles.hostForGuest(guest) !== win.webContents) {
        fail('Browser guest does not belong to its live host window', -32000);
      }
      const partition = browserProfiles.partitionForGuest(guest);
      // A stale registration must not drive a guest after its logical tab closed.
      const current = await rendererCall(win, 'window.__wmux_listBrowsers?.() ?? []');
      if (!Array.isArray(current) || current.filter((row: BrowserInfo) => row.surfaceId === info.surfaceId).length !== 1) fail('Browser surface is closed or has a duplicate identity', -32000);
      if (!partition || browserProfiles.partitionForGuest(guest) !== partition ||
          browserProfiles.hostForGuest(guest) !== win.webContents || browserProfiles.guestFor(win.webContents, info.surfaceId) !== guest) {
        fail('Browser guest changed during readiness', -32000);
      }
      return guest;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return fail('Browser guest readiness timed out after 5s', -32000);
}

/** Long explicit waits must not lose their wake lease midway through a command. */
async function runWithLease(target: LocatedBrowser, guest: Electron.WebContents, method: string, params: any, started: number): Promise<any> {
  const partition = browserProfiles.partitionForGuest(guest);
  const assertLive = (): void => {
    if (!partition || target.win.isDestroyed() || target.win.webContents.isDestroyed() || guest.isDestroyed() ||
        browserProfiles.hostForGuest(guest) !== target.win.webContents || browserProfiles.partitionForGuest(guest) !== partition ||
        browserProfiles.guestFor(target.win.webContents, target.info.surfaceId) !== guest) fail('Browser guest is no longer live in its host window', -32000);
  };
  assertLive();
  if ((method === 'browser.click' || method === 'browser.screenshot') && !canParkBrowser(target.win)) requireBrowserPaintWindow(target.win);
  const renew = () => {
    if (!target.win.isDestroyed() && !target.win.webContents.isDestroyed()) {
      void rendererCall(target.win,
        `window.__wmux_keepBrowserRendering?.(${JSON.stringify(target.info.surfaceId)}, ${KEEP_RENDERING_MS}) ?? false`,
      ).catch(() => {});
    }
  };
  const timer = setInterval(renew, Math.floor(KEEP_RENDERING_MS / 2));
  try {
    const result = await runBrowserCommand(guest, method, params, started);
    assertLive();
    return result;
  } finally { clearInterval(timer); }
}

function validate(method: string, params: any): void {
  for (const key of ['surfaceId', 'caller', 'workspaceId']) {
    if (params?.[key] !== undefined && (typeof params[key] !== 'string' || !params[key].trim())) fail(`${key} must be a non-empty ID`);
  }
  if (params?.surfaceId !== undefined && !BROWSER_SURFACE_ID_RE.test(params.surfaceId)) fail('surfaceId must be a full surf-UUID');
  if (params?.panel !== undefined) fail('--panel was removed. Use wmux browser list and --surface <surfaceId>.');
  if (params?.workspaceId !== undefined && method !== 'browser.open') fail('workspaceId is only supported by browser.open');
  if (method === 'browser.open' || method === 'browser.navigate') {
    let url: URL;
    try { url = new URL(params?.url); } catch { return fail('Expected a valid http(s) URL'); }
    if (!['http:', 'https:'].includes(url.protocol)) fail('Expected a valid http(s) URL');
    if (method === 'browser.open' && params?.surfaceId) fail('browser open always creates a fresh tab; use browser navigate --surface instead');
  }
}

/** The pipe server authenticates every browser method before entering this route. */
export function handleBrowserV2(method: string, params: any, respond: Respond, respondError: RespondError, windows: BrowserWindow[] = []): void {
  const started = Date.now();
  (async () => {
    validate(method, params);
    if (method === 'browser.list') { respond({ browsers: (await inventory(windows)).map(row => row.info) }); return; }
    if (method === 'browser.open') {
      let context = await workspaceContext(params, windows);
      if (!context && !params?.caller && !params?.workspaceId) {
        const win = BrowserWindow.getFocusedWindow();
        if (win && liveWindows(windows).includes(win)) {
          const active = await rendererCall(win, 'window.__wmux_browserWorkspace?.() ?? null');
          if (active?.workspaceId) context = { win, workspaceId: active.workspaceId };
        }
      }
      if (!context) fail('No live caller workspace; pass --workspace <workspaceId>', -32000);
      const created = await rendererCall(context.win,
        `window.__wmux_openBrowser?.(${JSON.stringify(context.workspaceId)}, ${JSON.stringify(params.url)}, ${JSON.stringify(params?.workspaceId ? undefined : params?.caller)}) ?? null`,
      );
      if (!created?.surfaceId || created.error) fail(created?.error || 'Could not create browser tab', -32000);
      respond({ ...created, ok: true }); return;
    }
    if (!PAGE_METHODS.has(method) && method !== 'browser.batch') fail(`Unknown: ${method}`, -32601);
    if (method === 'browser.batch' && !params?.surfaceId) fail('browser.batch requires an explicit surfaceId');
    if (method === 'browser.batch' && (!Array.isArray(params?.commands) || params.commands.some((cmd: any) => !PAGE_METHODS.has(cmd?.method) || cmd?.params?.surfaceId !== undefined || cmd?.params?.panel !== undefined))) fail('Invalid browser batch commands');
    const target = await resolveTarget(method, params, await inventory(windows), windows);
    const guest = await readyGuest(target);
    if (method === 'browser.batch') {
      const results: any[] = [];
      for (const cmd of params.commands) {
        try {
          validate(cmd.method, cmd.params);
          results.push({ result: { ...await runWithLease(target, guest, cmd.method, cmd.params, started), surfaceId: target.info.surfaceId } });
        } catch (error: any) { results.push({ error: { code: error.rpcCode ?? -32000, message: error.message } }); break; }
      }
      respond({ surfaceId: target.info.surfaceId, results }); return;
    }
    respond({ ...await runWithLease(target, guest, method, params, started), surfaceId: target.info.surfaceId });
  })().catch((error: any) => respondError(error?.rpcCode ?? -32000, error?.message ?? 'Browser command failed'));
}
