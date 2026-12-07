import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { BrowserPanelPreviews, previewResourcePath, validatePreviewSource } from '../../src/main/browser-panel-preview';
import { BROWSER_PREVIEW_PARTITION as PARTITION, type BrowserPreviewSource, type BrowserPreviewDescriptor } from '../../src/shared/browser-preview';

let root: string;
let previews: BrowserPanelPreviews;
const publish = vi.fn(async (_descriptor: BrowserPreviewDescriptor) => {});
const open = (source: BrowserPreviewSource | undefined = { dir: root }, owner = 10, workspace = 'ws-a') =>
  previews.change(owner, workspace, (check) => previews.open(owner, workspace, source, check, publish));
const reload = () => previews.change(10, 'ws-a', (check) => previews.open(10, 'ws-a', undefined, check, publish));
function bind(guest = 100, owner = 10, workspace = 'ws-a') {
  const descriptor = previews.current(owner, workspace)!;
  expect(previews.park(owner, PARTITION, descriptor.url)).toBe('preview');
  expect(previews.claim(guest)).toBe(true);
  expect(previews.attached(guest, owner)).toBe(true);
  return descriptor;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'wmux-preview-unit-'));
  await fs.writeFile(path.join(root, 'index.html'), '<p>Preview</p>');
  await fs.writeFile(path.join(root, 'style.css'), 'button { color: blue; }');
  await fs.writeFile(path.join(root, 'main.mjs'), 'export const value = 1;');
  await fs.writeFile(path.join(root, 'data.json'), '{"value":1}');
  previews = new BrowserPanelPreviews();
  vi.clearAllMocks();
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe('local preview grants', () => {
  it.each([
    { file: './index.html' }, { dir: '/home/me' }, { file: 'C:index.html' },
    { file: 'file:///C:/index.html' }, { file: 'C:\\index.html', dir: 'C:\\site' },
    { dir: 'C:\\site', entry: '..\\index.html' }, { dir: 'C:\\site', entry: 'C:\\index.html' },
    { dir: 'C:\\site', entry: 'sub/index.html:other' }, { file: 'C:\\notes.txt' },
  ])('refuses invalid pipe sources: %j', (source) => expect(validatePreviewSource(source)).toBeTruthy());

  it.each(['bad%ZZ.html', 'sub%2findex.html', 'sub%5cindex.html', '%00.html', 'CON.html', 'index.html:other'])('denies ambiguous resource paths: %s', (relative) => {
    expect(previewResourcePath(`wmux-preview://grant/${relative}`)).toBeNull();
  });

  it('single-file grants serve just their entry, with no authored JavaScript by default', async () => {
    await open({ file: path.join(root, 'index.html') });
    const { url } = bind();
    const response = await previews.resource(url, 'GET');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'none'");
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await previews.resource(new URL('style.css', url).href, 'GET')).status).toBe(404);
    expect((await previews.resource(url, 'POST')).status).toBe(404);
    expect((await previews.resource(url, 'HEAD')).body).toBeNull();
  });

  it('directory grants serve relative CSS, modules and JSON with explicit JavaScript opt-in', async () => {
    await open({ dir: root, js: true });
    const { url } = bind();
    for (const [asset, mime] of [['style.css', 'text/css'], ['main.mjs', 'text/javascript'], ['data.json', 'application/json']]) {
      const response = await previews.resource(new URL(asset, url).href, 'GET');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(mime);
      expect(response.headers.get('content-security-policy')).toContain("script-src 'self' 'unsafe-inline'");
      expect(response.headers.get('content-security-policy')).toContain("worker-src 'none'");
    }
    expect((await previews.resource(new URL('missing.html', url).href, 'GET')).status).toBe(404);
    expect((await previews.resource(new URL('.', url).href, 'GET')).status).toBe(404);
    const reloaded = await reload();
    expect(reloaded.revision).toBe(2);
    expect((await previews.resource(previews.current(10, 'ws-a')!.url, 'GET')).headers.get('content-security-policy')).toContain("script-src 'self'");
  });

  it('denies junction escapes and non-file entries without disturbing the current preview', async () => {
    const result = await open();
    const before = bind();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'wmux-preview-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'index.html'), '<p>outside</p>');
      await fs.symlink(outside, path.join(root, 'link'), 'junction');
      await expect(open({ dir: root, entry: 'link/index.html' })).rejects.toThrow(/readable/);
      await fs.mkdir(path.join(root, 'folder.html'));
      await expect(open({ dir: root, entry: 'folder.html' })).rejects.toThrow(/readable/);
      expect((await previews.resource(new URL('link/index.html', before.url).href, 'GET')).status).toBe(404);
      expect(previews.current(10, 'ws-a')).toEqual(before);
      expect(previews.allows(100, before.url)).toBe(true);
    } finally { await fs.rm(outside, { recursive: true, force: true }); }
  });

  it('requires both current guest and matching origin, and replaces a park even on ordinary/denied attaches', async () => {
    await open();
    const { url } = bind();
    expect(previews.allows(undefined, url)).toBe(false);
    expect(previews.allows(101, url)).toBe(false);
    expect(previews.allows(100, 'https://example.org/')).toBe(false);
    expect(previews.allows(100, url, 'POST')).toBe(false);
    expect(previews.park(11, PARTITION, url)).toBe('deny');
    expect(previews.claim(101)).toBe(false);
    expect(previews.park(10, 'persist:ordinary', url)).toBe('deny');
    expect(previews.park(10, PARTITION, url)).toBe('preview');
    expect(previews.park(10, undefined, 'https://example.org')).toBe('ordinary');
    expect(previews.claim(101)).toBe(false);
    bind(102);
    expect(previews.allows(100, url)).toBe(false);
    previews.release(100); // Late old destruction cannot release the new binding.
    expect(previews.allows(102, url)).toBe(true);
    expect(previews.attached(102, 11)).toBe(false);
    expect(previews.allows(102, url)).toBe(false);
  });
});

describe('preview lifetime', () => {
  it('does not allocate scopes for current/retire and excludes workspace tombstones from routing', async () => {
    expect(previews.current(10, 'never-previewed')).toBeUndefined();
    previews.retire(10, 'never-previewed');
    expect((previews as any).scopes.size).toBe(0);
    const checkpoint = previews.checkpoint();
    previews.removeWorkspace(10, 'never-previewed');
    expect(previews.hasAny()).toBe(false);
    expect(previews.hasOwner(10)).toBe(false);
    await expect(previews.change(10, 'never-previewed', async () => {}, checkpoint)).rejects.toThrow(/closed/);
    expect(previews.hasAny()).toBe(false);
    previews.invalidateOwner(10);
    expect((previews as any).scopes.size).toBe(0);
  });

  it('counts eligible pending work but not cancelled epochs or completed empty scopes', async () => {
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const old = previews.change(10, 'ws-a', async (check) => {
      started();
      await new Promise<void>((resolve) => { release = resolve; });
      check();
    });
    await running;
    expect(previews.hasOwner(10)).toBe(true);
    previews.removeWorkspace(10, 'ws-a');
    expect(previews.hasAny()).toBe(false);
    let finish!: () => void;
    const fresh = previews.change(10, 'ws-a', () => new Promise<void>((resolve) => { finish = resolve; }));
    await Promise.resolve();
    expect(previews.hasAny()).toBe(true);
    release();
    await expect(old).rejects.toThrow(/closed/);
    expect(previews.hasAny()).toBe(true);
    finish();
    await fresh;
    expect(previews.hasAny()).toBe(false);
    expect(previews.hasOwner(10)).toBe(false);
    previews.invalidateOwner(10);
    expect((previews as any).scopes.size).toBe(0);
  });

  it('preserves the previous grant and reload generation when publication fails', async () => {
    await open();
    const previous = bind();
    publish.mockRejectedValueOnce(new Error('not applied'));
    await expect(reload()).rejects.toThrow('not applied');
    expect(previews.current(10, 'ws-a')).toEqual(previous);
    expect(previews.allows(100, previous.url)).toBe(true);
    expect(await reload()).toMatchObject({ id: previous.id, revision: 2 });
  });

  it.each(['workspace', 'owner'])('revokes previous and candidate immediately on %s loss with an ACK pending', async (kind) => {
    await open();
    const previous = bind();
    let release!: () => void;
    let started!: () => void;
    const publishing = new Promise<void>((resolve) => { started = resolve; });
    let candidate!: BrowserPreviewDescriptor;
    publish.mockImplementationOnce(async (descriptor) => {
      candidate = descriptor;
      expect(previews.park(10, PARTITION, descriptor.url)).toBe('preview');
      expect(previews.claim(101)).toBe(true);
      started();
      await new Promise<void>((resolve) => { release = resolve; });
    });
    const pending = open();
    await publishing;
    expect(previews.allows(100, previous.url)).toBe(true);
    expect(previews.allows(101, candidate.url)).toBe(true);
    if (kind === 'workspace') previews.removeWorkspace(10, 'ws-a');
    else previews.invalidateOwner(10);
    expect(previews.allows(100, previous.url)).toBe(false);
    expect(previews.allows(101, candidate.url)).toBe(false);
    expect((await previews.resource(candidate.url, 'GET')).status).toBe(404);
    release();
    await expect(pending).rejects.toThrow(/closed/);
  });

  it('late candidate cleanup cannot hide a newer pending grant from workspace removal', async () => {
    const candidates: BrowserPreviewDescriptor[] = [];
    const acknowledgements: (() => void)[] = [];
    const hold = (descriptor: BrowserPreviewDescriptor) => {
      candidates.push(descriptor);
      return new Promise<void>((resolve) => { acknowledgements.push(resolve); });
    };
    publish.mockImplementationOnce(hold).mockImplementationOnce(hold);
    const old = open();
    await vi.waitFor(() => expect(candidates).toHaveLength(1));
    previews.removeWorkspace(10, 'ws-a');
    const fresh = open();
    await vi.waitFor(() => expect(candidates).toHaveLength(2));
    acknowledgements[0]();
    await expect(old).rejects.toThrow(/closed/);
    expect((await previews.resource(candidates[1].url, 'GET')).status).toBe(200);
    previews.removeWorkspace(10, 'ws-a');
    expect((await previews.resource(candidates[1].url, 'GET')).status).toBe(404);
    acknowledgements[1]();
    await expect(fresh).rejects.toThrow(/closed/);
  });

  it('failed reload preflight preserves the current grant', async () => {
    const opened = await open();
    const first = bind();
    await fs.unlink(path.join(root, 'index.html'));
    expect((await previews.resource(first.url, 'GET')).type).toBe('error');
    await expect(reload()).rejects.toThrow(/readable/);
    expect(previews.current(10, 'ws-a')).toEqual(first);
    expect(previews.allows(100, first.url)).toBe(true);
  });

  it('does not reactivate grants after owner loss during asynchronous source preflight', async () => {
    const previous = await open();
    let release!: () => void;
    let reading!: () => void;
    const started = new Promise<void>((resolve) => { reading = resolve; });
    const access = vi.spyOn(fs, 'access').mockImplementationOnce(async () => {
      reading();
      await new Promise<void>((resolve) => { release = resolve; });
    });
    try {
      const inFlight = open();
      await started;
      previews.invalidateOwner(10);
      release();
      await expect(inFlight).rejects.toThrow(/closed/);
      expect(previews.current(10, 'ws-a')).toBeUndefined();
      expect(publish).toHaveBeenCalledTimes(1);
    } finally { access.mockRestore(); }
  });

  it('serializes replacement and reload through publication and invalidates queued old-document work', async () => {
    let release!: () => void;
    let publishing!: () => void;
    const started = new Promise<void>((resolve) => { publishing = resolve; });
    publish.mockImplementationOnce(async () => { publishing(); await new Promise<void>((resolve) => { release = resolve; }); });
    const first = open();
    await started;
    const firstDescriptor = publish.mock.calls[0][0];
    const queued = reload();
    previews.invalidateOwner(10);
    const fresh = await open();
    expect(fresh.id).not.toBe(firstDescriptor.id);
    release();
    await expect(first).rejects.toThrow(/closed/);
    await expect(queued).rejects.toThrow(/closed/);
    expect(previews.current(10, 'ws-a')!.id).toBe(fresh.id);
  });

  it('revokes only the removed workspace and has no choice/result API', async () => {
    await open();
    const first = bind();
    previews.removeWorkspace(11, 'ws-a');
    expect(previews.allows(100, first.url)).toBe(true);
    previews.removeWorkspace(10, 'ws-a');
    expect(previews.allows(100, first.url)).toBe(false);
    expect((await previews.resource(first.url, 'GET')).status).toBe(404);
    expect(previews).not.toHaveProperty('choose');
    expect(previews).not.toHaveProperty('result');
  });
  it('reloads from disk under a fresh origin without retaining old grants', async () => {
    const opened = await open();
    const first = bind();
    await fs.writeFile(path.join(root, 'index.html'), '<p>Updated</p>');
    expect(await reload()).toEqual({ id: opened.id, revision: 2 });
    const second = bind(101);
    expect(second.url).not.toBe(first.url);
    expect(await (await previews.resource(second.url, 'GET')).text()).toContain('Updated');
    expect(previews.allows(100, first.url)).toBe(false);
    expect((await previews.resource(first.url, 'GET')).status).toBe(404);
    expect(second).not.toHaveProperty('status');
    expect(second).not.toHaveProperty('value');
  });
});
