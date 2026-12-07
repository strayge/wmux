import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';

const env = vi.hoisted(() => ({ target: vi.fn(), focused: null as any }));
vi.mock('electron', () => ({ BrowserWindow: { getFocusedWindow: () => env.focused } }));
vi.mock('../../src/main/v2-bridge', () => ({ targetForCaller: env.target }));
vi.mock('../../src/main/browser-panel-preview-runtime', async () => {
  const { BrowserPanelPreviews } = await import('../../src/main/browser-panel-preview');
  return { browserPanelPreviews: new BrowserPanelPreviews(), previewDocumentCheckpoint: () => () => {} };
});
import { browserPanelPreviews as previews } from '../../src/main/browser-panel-preview-runtime';
import { handleLocalPreview, reloadLocalPreview } from '../../src/main/browser-panel-preview-route';
import { browserRequest } from '../../src/cli/wmux';

let root: string;
let host: any;
let docked = false;
let open = false;
let published: any;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'wmux-preview-route-'));
  await fs.writeFile(path.join(root, 'index.html'), '<p>Local</p>');
  open = false; docked = false; published = undefined;
  const renderer = {
    __wmux_browserPanelTarget: (_workspace: string, reveal: boolean) => {
      if (docked) return { error: 'Panel is docked' };
      if (reveal) open = true;
      return open ? { workspaceId: 'ws-a', surfaceId: 'browser-ws-a' } : { error: 'Panel is closed' };
    },
    __wmux_browserPanelPreview: (_workspace: string, descriptor: unknown) => {
      published = descriptor;
      return { ok: true };
    },
  };
  host = { id: 8, isDestroyed: () => false, executeJavaScript: vi.fn(async (script: string) =>
    Function('window', `return ${script}`)(renderer)) };
  env.focused = { webContents: host };
  env.target.mockResolvedValue({ win: env.focused, workspaceId: 'ws-a' });
});
afterEach(async () => { previews.invalidateOwner(8); await fs.rm(root, { recursive: true, force: true }); });
const request = (method: string, extra = {}) => handleLocalPreview(method, { panel: true, caller: 'terminal', ...extra });

it('publishes an opaque descriptor and reloads only the current revision', async () => {
  expect(await handleLocalPreview('browser.navigate', { panel: true, file: path.join(root, 'index.html') })).toMatchObject({ handled: true });
  expect(published.url).toMatch(/^wmux-preview:/);
  expect(JSON.stringify(published)).not.toContain(root);
  expect(published).not.toHaveProperty('status');
  const first = published;
  await reloadLocalPreview(host, 'ws-a', first);
  expect(published.revision).toBe(2);
  await expect(reloadLocalPreview(host, 'ws-a', first)).rejects.toThrow(/no longer current/);
});
it('rejects automation, replaces a preview on URL open and revokes its grant', async () => {
  await request('browser.navigate', { dir: root, js: true });
  const url = published.url;
  await expect(request('browser.snapshot')).rejects.toThrow(/display-only/);
  expect(await request('browser.navigate', { url: 'https://example.org' })).toMatchObject({ handled: false, location: { workspaceId: 'ws-a' } });
  expect(published).toBeUndefined();
  expect((await previews.resource(url, 'GET')).status).toBe(404);
});
it.each(['browser.navigate', 'browser.reload'])('serializes %s behind the first local source read', async (method) => {
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const access = vi.spyOn(fs, 'access').mockImplementationOnce(async () => {
    started();
    await new Promise<void>((resolve) => { release = resolve; });
  });
  try {
    const first = request('browser.navigate', { dir: root });
    await reading;
    const second = request(method, method === 'browser.navigate' ? { url: 'https://example.org' } : {});
    // Let caller resolution and renderer inspection complete while disk I/O is held.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    release();
    expect(await first).toMatchObject({ handled: true });
    expect(await second).toMatchObject({ handled: method === 'browser.reload' });
    if (method === 'browser.navigate') {
      expect(previews.current(8, 'ws-a')).toBeUndefined();
      expect(published).toBeUndefined();
    } else {
      expect(previews.current(8, 'ws-a')?.revision).toBe(2);
      expect(published.revision).toBe(2);
    }
  } finally { access.mockRestore(); }
});
it('keeps a preview applied at 4999 valid when its acknowledgement arrives at 5001', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const evaluate = host.executeJavaScript.getMockImplementation();
  let release!: () => void;
  let reached!: () => void;
  const applied = new Promise<void>((resolve) => { reached = resolve; });
  host.executeJavaScript.mockImplementation(async (script: string) => {
    if (!script.includes('__wmux_browserPanelPreview')) return evaluate(script);
    clock.mockReturnValue(4999);
    const result = await evaluate(script);
    reached();
    await new Promise<void>((resolve) => { release = resolve; });
    return result;
  });
  try {
    const pending = request('browser.navigate', { dir: root });
    await applied;
    clock.mockReturnValue(5001);
    release();
    expect(await pending).toMatchObject({ handled: true });
    expect(previews.current(8, 'ws-a')).toEqual(published);
    expect(previews.park(8, 'wmux-local-preview', published.url)).not.toBe('ordinary');
    expect((await previews.resource(published.url, 'GET')).status).toBe(200);
  } finally { clock.mockRestore(); }
});

it.each(['reveal', 'publish'])('does not apply a queued %s after the request deadline', async (stage) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const evaluate = host.executeJavaScript.getMockImplementation();
  let release!: () => void;
  let reached!: () => void;
  const queued = new Promise<void>((resolve) => { reached = resolve; });
  host.executeJavaScript.mockImplementation(async (script: string) => {
    const selected = stage === 'reveal'
      ? script.includes('__wmux_browserPanelTarget') && script.includes(', true,')
      : script.includes('__wmux_browserPanelPreview');
    if (selected) {
      reached();
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return evaluate(script);
  });
  try {
    const pending = request('browser.navigate', { dir: root });
    const failure = expect(pending).rejects.toThrow(/timed out/);
    await queued;
    clock.mockReturnValue(6000);
    release();
    await failure;
    expect(published).toBeUndefined();
    expect(previews.current(8, 'ws-a')).toBeUndefined();
    if (stage === 'reveal') expect(open).toBe(false);
  } finally { clock.mockRestore(); }
});
it('does not take over a docked panel or accept an unknown caller', async () => {
  docked = true;
  await expect(request('browser.navigate', { dir: root })).rejects.toThrow(/docked/);
  env.target.mockResolvedValue(null);
  await expect(request('browser.navigate', { dir: root })).rejects.toThrow(/owning workspace/);
});
it('validates source parameters before changing the panel', async () => {
  await expect(request('browser.navigate', { dir: root, entry: '../bad.html' })).rejects.toMatchObject({ rpcCode: -32602 });
  expect(host.executeJavaScript).not.toHaveBeenCalled();
});
it('keeps prefix/suffix CLI compatibility and offers no result or wait API', () => {
  for (const args of [['browser', '--panel', 'open', './index.html'], ['browser', 'open', './index.html', '--panel']]) {
    expect(browserRequest(args, 'terminal')).toMatchObject({ method: 'browser.navigate', params: { panel: true, caller: 'terminal', file: expect.stringMatching(/index\.html$/) } });
  }
  expect(browserRequest(['browser', '--panel', 'open', '--dir', '.', '--js'])).toMatchObject({ params: { dir: expect.any(String), js: true } });
  expect(browserRequest(['browser', 'result', 'preview-id'])).toBeNull();
  expect(() => browserRequest(['browser', 'open', './index.html', '--panel', '--wait'])).toThrow();
  const previous = process.env.WMUX_REMOTE;
  process.env.WMUX_REMOTE = 'host';
  try { expect(() => browserRequest(['browser', 'open', './index.html', '--panel'])).toThrow(/remote/); }
  finally { if (previous === undefined) delete process.env.WMUX_REMOTE; else process.env.WMUX_REMOTE = previous; }
});
