/**
 * Revocable local file grants. Main owns sources; the desktop receives only an opaque display URL. Guest destruction
 * releases a binding, not the grant: hiding the last panel may unmount it.
 * File traversal inherits explorer-fs's documented filesystem TOCTOU limit.
 */
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { resolveInRoot, validateRelPath } from './explorer-fs';
import {
  BROWSER_PREVIEW_SCHEME, BROWSER_PREVIEW_PARTITION,
  type BrowserPreviewSource, type BrowserPreviewDescriptor, type BrowserPreviewIdentity,
} from '../shared/browser-preview';

type Source = { root: string; entry: string; single: boolean; js: boolean };
type Preview = {
  owner: number; workspace: string; source: Source; origin: string;
  identity: BrowserPreviewIdentity; guest?: number;
};
type Scope = { epoch: number; tail: Promise<void>; pending: number; current?: Preview; candidate?: Preview };

/** Only host-readable Windows paths may cross the pipe; no cwd guessing in main. */
export function isPreviewAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0')
    && /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value)
    && !/^[\\/]{2}[?.][\\/]/.test(value);
}

export function validatePreviewSource(p: BrowserPreviewSource): string | null {
  if ((p.file === undefined) === (p.dir === undefined)) return 'Supply exactly one file or dir';
  if (!isPreviewAbsolutePath(p.file ?? p.dir)) return 'Preview source must be an absolute Windows path';
  if (p.js !== undefined && typeof p.js !== 'boolean') return 'js must be a boolean';
  if (p.entry !== undefined && (p.dir === undefined || typeof p.entry !== 'string'
    || !p.entry || validateRelPath(p.entry) || p.entry.split(/[\\/]/).includes('..'))) return 'entry must be relative to dir';
  if (!/\.html?$/i.test(p.file ?? p.entry ?? 'index.html')) return 'Preview entry must be HTML';
  return null;
}

/** Recheck canonical containment after the explorer's no-symlink segment walk. */
async function previewFile(root: string, entry: string): Promise<string> {
  const resolved = await resolveInRoot(root, entry, 'file');
  if ('error' in resolved) throw new Error('Invalid preview resource');
  const real = await fs.realpath(resolved.abs);
  const relative = path.relative(root, real);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Invalid preview resource');
  return real;
}

/** Canonical roots plus the existing segment walker deny junctions below the grant. */
export async function preparePreviewSource(input: BrowserPreviewSource): Promise<Source> {
  const invalid = validatePreviewSource(input);
  if (invalid) throw new Error(invalid);
  try {
    const single = input.file !== undefined;
    const root = await fs.realpath(single ? path.dirname(input.file!) : input.dir!);
    const entry = single ? path.basename(input.file!) : input.entry ?? 'index.html';
    const resolved = await previewFile(root, entry);
    await fs.access(resolved, fs.constants.R_OK);
    return { root, entry: entry.replace(/\\/g, '/'), single, js: input.js === true };
  } catch {
    throw new Error('Preview entry is not a readable regular HTML file inside its root');
  }
}

/** Decode once, segment by segment; encoded separators never become traversal. */
export function previewResourcePath(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${BROWSER_PREVIEW_SCHEME}:` || parsed.username || parsed.password || parsed.port) return null;
    const segments = parsed.pathname.slice(1).split('/').map((part) => decodeURIComponent(part));
    if (segments.some((part) => !part || part === '.' || part === '..' || /[\\/\0]/.test(part))) return null;
    const rel = segments.join('/');
    return validateRelPath(rel) ? null : rel;
  } catch { return null; }
}

export function previewOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === `${BROWSER_PREVIEW_SCHEME}:` && !u.username && !u.password && !u.port
      ? `${u.protocol}//${u.host}` : null;
  } catch { return null; }
}

export function previewCsp(js: boolean): string {
  return `default-src 'none'; script-src ${js ? "'self' 'unsafe-inline'" : "'none'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self'; connect-src ${js ? "'self'" : "'none'"}; form-action 'none'; frame-src 'none'; frame-ancestors 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'`;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

export class BrowserPanelPreviews {
  private scopes = new Map<number, Map<string, Scope>>();
  private grants = new Map<string, Preview>();
  private guests = new Map<number, Preview>();
  private parked: Preview | null = null;
  private lifecycleEpoch = 0;

  private scope(owner: number, workspace: string): Scope {
    let ownerScopes = this.scopes.get(owner);
    if (!ownerScopes) this.scopes.set(owner, ownerScopes = new Map());
    let scope = ownerScopes.get(workspace);
    if (!scope) ownerScopes.set(workspace, scope = { epoch: 0, tail: Promise.resolve(), pending: 0 });
    return scope;
  }

  checkpoint(): number { return this.lifecycleEpoch; }

  private peek(owner: number, workspace: string): Scope | undefined {
    return this.scopes.get(owner)?.get(workspace);
  }

  hasAny(): boolean { return [...this.scopes.keys()].some((owner) => this.hasOwner(owner)); }

  hasOwner(owner: number): boolean {
    return [...this.scopes.get(owner)?.values() ?? []].some((scope) => !!scope.current || !!scope.candidate || scope.pending > 0);
  }

  /** Captures lifecycle before asynchronous caller lookup as well as queueing. */
  change<T>(owner: number, workspace: string, task: (assertCurrent: () => void) => Promise<T>,
    checkpoint = this.lifecycleEpoch): Promise<T> {
    const scope = this.scope(owner, workspace);
    const assertCurrent = () => { if (scope.epoch > checkpoint) throw new Error('Preview owner document or workspace was closed'); };
    const epoch = scope.epoch;
    const eligible = epoch <= checkpoint;
    if (eligible) scope.pending++;
    const result = scope.tail.then(() => { assertCurrent(); return task(assertCurrent); }).finally(() => {
      // Reset work belongs to a new epoch; old completions cannot drain its count.
      if (eligible && scope.epoch === epoch) scope.pending--;
    });
    scope.tail = result.then(() => {}, () => {});
    return result;
  }

  private descriptor(preview: Preview): BrowserPreviewDescriptor {
    return { ...preview.identity, url: `${preview.origin}/${preview.source.entry.split('/').map(encodeURIComponent).join('/')}` };
  }

  current(owner: number, workspace: string): BrowserPreviewDescriptor | undefined {
    const preview = this.peek(owner, workspace)?.current;
    return preview && this.descriptor(preview);
  }

  /** Called within change(), after any renderer ownership/readiness precheck. */
  async open(owner: number, workspace: string, input: BrowserPreviewSource | undefined,
    assertCurrent: () => void, publish: (descriptor: BrowserPreviewDescriptor) => Promise<void>): Promise<BrowserPreviewIdentity> {
    const scope = this.scope(owner, workspace);
    const previous = scope.current;
    if (!input && !previous) throw new Error('No local preview to reload');
    const oldSource = previous?.source;
    const source = await preparePreviewSource(input ?? (oldSource!.single
      ? { file: path.join(oldSource!.root, oldSource!.entry), js: oldSource!.js }
      : { dir: oldSource!.root, entry: oldSource!.entry, js: oldSource!.js }));
    assertCurrent();
    const id = input ? `preview-${randomUUID()}` : previous!.identity.id;
    const revision = input ? 1 : previous!.identity.revision + 1;
    const preview: Preview = { owner, workspace, source, origin: `${BROWSER_PREVIEW_SCHEME}://${randomUUID()}`,
      identity: { id, revision } };
    scope.candidate = preview;
    this.grants.set(preview.origin, preview);
    try {
      await publish(this.descriptor(preview));
      assertCurrent();
      if (previous) this.revoke(previous);
      scope.current = preview;
      if (scope.candidate === preview) scope.candidate = undefined;
      return { ...preview.identity };
    } catch (error) {
      this.revoke(preview);
      if (scope.candidate === preview) scope.candidate = undefined;
      throw error;
    }
  }

  /** Revocation removes access immediately, including for attached guests. */
  retire(owner: number, workspace: string): void {
    const scope = this.peek(owner, workspace);
    const preview = scope?.current;
    if (!scope || !preview) return;
    scope.current = undefined;
    this.revoke(preview);
  }

  private revoke(preview: Preview): void {
    this.grants.delete(preview.origin);
    if (this.parked === preview) this.parked = null;
    if (preview.guest !== undefined) this.release(preview.guest);
  }

  removeWorkspace(owner: number, workspace: string): void {
    const scope = this.scope(owner, workspace);
    scope.epoch = ++this.lifecycleEpoch;
    scope.pending = 0;
    this.retire(owner, workspace);
    if (scope.candidate) this.revoke(scope.candidate);
    scope.candidate = undefined;
    // Old I/O may finish late; a new desktop document must not wait for it.
    scope.tail = Promise.resolve();
  }

  invalidateOwner(owner: number): void {
    for (const workspace of this.scopes.get(owner)?.keys() ?? []) this.removeWorkspace(owner, workspace);
    this.scopes.delete(owner);
  }

  /** Every host attach overwrites the park, including ordinary guests and denied pairs. */
  park(owner: number, partition: unknown, src: unknown): 'ordinary' | 'preview' | 'deny' {
    this.parked = null;
    const origin = typeof src === 'string' ? previewOrigin(src) : null;
    if (partition !== BROWSER_PREVIEW_PARTITION && !origin) return 'ordinary';
    const preview = origin ? this.grants.get(origin) : undefined;
    if (partition !== BROWSER_PREVIEW_PARTITION || !preview || preview.owner !== owner
      || src !== this.descriptor(preview).url) return 'deny';
    this.parked = preview;
    return 'preview';
  }

  /** Synchronous web-contents-created, restricted by the caller to the preview session. */
  claim(guest: number): boolean {
    const preview = this.parked;
    this.parked = null;
    if (!preview || this.grants.get(preview.origin) !== preview) return false;
    if (preview.guest !== undefined) this.guests.delete(preview.guest);
    preview.guest = guest;
    this.guests.set(guest, preview);
    return true;
  }

  attached(guest: number, owner: number): boolean {
    const preview = this.guests.get(guest);
    if (!preview || preview.owner !== owner || preview.guest !== guest) { this.release(guest); return false; }
    return true;
  }

  release(guest: number): void {
    const preview = this.guests.get(guest);
    this.guests.delete(guest);
    if (preview?.guest === guest) preview.guest = undefined;
  }

  allows(guest: number | undefined, url: string, method = 'GET'): boolean {
    const preview = guest === undefined ? undefined : this.guests.get(guest);
    return !!preview && preview.guest === guest && this.grants.get(preview.origin) === preview
      && previewOrigin(url) === preview.origin && (method === 'GET' || method === 'HEAD');
  }

  async resource(url: string, method: string): Promise<Response> {
    const origin = previewOrigin(url);
    const preview = origin ? this.grants.get(origin) : undefined;
    const relative = previewResourcePath(url);
    if (!preview || !relative || !['GET', 'HEAD'].includes(method)
      || (preview.source.single && relative !== preview.source.entry)) return new Response('Not found', { status: 404 });
    try {
      const file = await previewFile(preview.source.root, relative);
      const bytes = await fs.readFile(file);
      if (this.grants.get(preview.origin) !== preview) return new Response('Not found', { status: 404 });
      return new Response(method === 'HEAD' ? null : new Uint8Array(bytes), { headers: {
        'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Security-Policy': previewCsp(preview.source.js), 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      } });
    } catch {
      // A missing main entry must fail navigation, not load an error string as
      // a successful guest document. The desktop owns the error/retry chrome.
      return relative === preview.source.entry ? Response.error() : new Response('Not found', { status: 404 });
    }
  }
}
