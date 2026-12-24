import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ run: vi.fn(), proxy: vi.fn(), beginPaint: vi.fn() }));
vi.mock('../../src/main/browser-views', () => ({ browserViews: { beginPaint: mocks.beginPaint } }));
vi.mock('../../src/main/agent-browser-cli', async (original) => ({
  ...await original<typeof import('../../src/main/agent-browser-cli')>(),
  agentBrowserPath: () => '/installed/agent-browser', runAgentBrowser: mocks.run,
}));
vi.mock('../../src/main/cdp-proxy', () => ({ startBrowserProxy: mocks.proxy }));
import { browserDriversPending, runBrowserCommand, stopBrowserDriver, stopBrowserDrivers } from '../../src/main/browser-driver';

// agent-browser 0.45.1 reports effectiveLaunch.browserLaunched even for CDP attach.
const lifecycle = { effectiveLaunch: { browserLaunched: true, engine: 'chrome', launchHash: 17807966853476243000 }, launched: false, relaunchedBrowser: false, restartedBackground: false, reused: true };
const snapshot = {
  lifecycle, origin: 'http://127.0.0.1:51517/A',
  refs: { e1: { name: 'A', role: 'heading' }, e2: { name: 'Save', role: 'button' }, e3: { name: 'Next', role: 'link' }, e4: { name: 'Message ', role: 'textbox' } },
  removedRefs: [],
  snapshot: '- heading "A" [level=1, ref=e1]\n- textbox "Message " [ref=e4]: By human A\n- button "Save" [ref=e2]\n- link "Next" [ref=e3]\n  - /url: http://example.test/?ref=e3&other=ref=e888',
};
let id = 100;
function guest() {
  return Object.assign(new EventEmitter(), { id: ++id, isDestroyed: () => false }) as unknown as Electron.WebContents;
}
function envelope(data: any) { return { ok: true, spawnFailed: false, data: { success: true, data, error: null }, stdout: '', stderr: '' }; }
function token(tree: string, n = 4) { return tree.match(new RegExp(`ref=(e${n}-[A-Za-z0-9_-]+)`))![1]; }
let homes: string[];
let hold: (() => Promise<void>) | undefined;

beforeEach(() => {
  homes = []; hold = undefined;
  mocks.beginPaint.mockReset();
  mocks.proxy.mockReset().mockImplementation(async (wc) => ({ endpoint: `ws://127.0.0.1:1234/devtools/browser/token-${wc.id}`, stop: vi.fn() }));
  mocks.run.mockReset().mockImplementation(async (_binary, argv, _budget, _env, options) => {
    const home = options.cwd;
    if (!homes.includes(home)) homes.push(home);
    const session = argv[1], command = argv[2];
    const base = path.join(home, '.agent-browser', session);
    if (command === 'get' && argv[3] === 'url') {
      await fs.promises.mkdir(path.dirname(base), { recursive: true });
      await fs.promises.writeFile(`${base}.pid`, '12345');
      await fs.promises.writeFile(`${base}.${process.platform === 'win32' ? 'port' : 'sock'}`, 'socket');
      return envelope({ url: 'http://127.0.0.1:51517/A', lifecycle: { ...lifecycle, launched: true } });
    }
    if (command === 'close') {
      await fs.promises.unlink(`${base}.pid`);
      await fs.promises.unlink(`${base}.${process.platform === 'win32' ? 'port' : 'sock'}`);
      return envelope({ closed: true });
    }
    if (hold) await hold();
    if (command === 'snapshot') return envelope(snapshot);
    if (command === 'screenshot') { await fs.promises.writeFile(argv[3], 'png-bytes'); return envelope({ lifecycle, path: argv[3] }); }
    if (command === 'eval') return envelope({ lifecycle, result: ['0.0636zf9395uj', 'By human A', 'A', 'login-A'] });
    if (command === 'get' && argv[3] === 'text') return envelope({ lifecycle, text: 'By human A' });
    return envelope({ lifecycle, filled: '@e4' });
  });
});
afterEach(async () => {
  hold = undefined;
  await stopBrowserDrivers();
  await Promise.all(homes.map((home) => fs.promises.rm(home, { recursive: true, force: true })));
  vi.useRealTimers();
});

describe('embedded browser driver', () => {
  it('only borrows a paint window inside a serialized command and returns it even on failure', async () => {
    const wc = guest();
    const { tree } = await runBrowserCommand(wc, 'browser.snapshot', {});
    expect(mocks.beginPaint).not.toHaveBeenCalled();
    const restore = vi.fn();
    mocks.beginPaint.mockReturnValue(restore);
    let release!: () => void;
    hold = () => new Promise(resolve => { release = resolve; });
    const first = runBrowserCommand(wc, 'browser.click', { ref: token(tree) });
    const second = runBrowserCommand(wc, 'browser.screenshot', {});
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(mocks.beginPaint).toHaveBeenCalledOnce();
    expect(restore).not.toHaveBeenCalled();
    hold = async () => { throw new Error('capture failed'); };
    release();
    await first;
    await expect(second).rejects.toThrow('capture failed');
    expect(restore).toHaveBeenCalledTimes(2);
    expect(restore.mock.invocationCallOrder[0]).toBeLessThan(mocks.beginPaint.mock.invocationCallOrder[1]);
  });

  it('uses the captured structured snapshot and snapshot-unique refs, not reusable native refs', async () => {
    const wc = guest();
    const first = await runBrowserCommand(wc, 'browser.snapshot', {});
    expect(first.refCount).toBe(4);
    expect(first.tree).toContain('By human A');
    expect(first.tree).toContain('?ref=e3&other=ref=e888');
    await runBrowserCommand(wc, 'browser.fill', { ref: '@' + token(first.tree), value: 'by driver A' });
    expect(mocks.run.mock.calls.at(-1)![1]).toContain('@e4');
    const second = await runBrowserCommand(wc, 'browser.snapshot', {});
    expect(token(second.tree)).not.toBe(token(first.tree));
    const count = mocks.run.mock.calls.length;
    await expect(runBrowserCommand(wc, 'browser.click', { ref: token(first.tree) })).rejects.toThrow('Stale');
    await expect(runBrowserCommand(wc, 'browser.click', { ref: '@e4' })).rejects.toThrow('Stale');
    expect(mocks.run).toHaveBeenCalledTimes(count);
  });

  it('rejects wrong guest, navigation, remount and daemon replacement without dispatching refs', async () => {
    const a = guest(), b = guest();
    const first = await runBrowserCommand(a, 'browser.snapshot', {});
    const ref = token(first.tree);
    await expect(runBrowserCommand(b, 'browser.click', { ref })).rejects.toThrow('Stale');
    a.emit('did-start-navigation', {}, 'http://next', false, true);
    await expect(runBrowserCommand(a, 'browser.click', { ref })).rejects.toThrow('Stale');
    const next = await runBrowserCommand(a, 'browser.snapshot', {});
    const call = mocks.run.mock.calls.at(-1)!;
    await fs.promises.writeFile(path.join(call[4].cwd, '.agent-browser', call[1][1] + '.pid'), '98765');
    await expect(runBrowserCommand(a, 'browser.click', { ref: token(next.tree) })).rejects.toThrow('daemon changed');
    await stopBrowserDriver(a.id);
    expect(mocks.run.mock.calls.filter((c) => c[1][2] === 'close')).toHaveLength(0);
    await expect(runBrowserCommand(guest(), 'browser.click', { ref })).rejects.toThrow('Stale');
  });

  it('passes only an isolated explicit environment and never a shell or inherited config', async () => {
    const wc = guest();
    process.env.AGENT_BROWSER_AUTO_CONNECT = '1';
    process.env.AGENT_BROWSER_PROFILE = '/unsafe';
    try {
      await runBrowserCommand(wc, 'browser.snapshot', {});
      const [binary, argv, , env, options] = mocks.run.mock.calls.at(-1)!;
      expect(binary).toBe('/installed/agent-browser');
      expect(argv[1]).toMatch(/^d_/);
      expect(env.AGENT_BROWSER_CDP).toContain(`token-${wc.id}`);
      expect(env.AGENT_BROWSER_AUTO_CONNECT).toBeUndefined();
      expect(env.AGENT_BROWSER_PROFILE).toBeUndefined();
      expect(options).toEqual({ replaceEnv: true, cwd: env.HOME });
      expect(JSON.parse(await fs.promises.readFile(env.AGENT_BROWSER_CONFIG, 'utf8'))).toEqual({});
      await stopBrowserDriver(wc.id);
      expect(mocks.run.mock.calls.at(-1)![3].AGENT_BROWSER_CDP).toBeUndefined();
    } finally { delete process.env.AGENT_BROWSER_AUTO_CONNECT; delete process.env.AGENT_BROWSER_PROFILE; }
  });

  it('serializes each guest, returns compatible text/eval/screenshots and removes temporary images', async () => {
    const wc = guest();
    await runBrowserCommand(wc, 'browser.snapshot', {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    hold = () => gate;
    const calls = mocks.run.mock.calls.length;
    const first = runBrowserCommand(wc, 'browser.eval', { js: 'identity' });
    const second = runBrowserCommand(wc, 'browser.get_text', {});
    await vi.waitFor(() => expect(mocks.run.mock.calls.length).toBe(calls + 1));
    release(); hold = undefined;
    expect(await first).toEqual({ result: ['0.0636zf9395uj', 'By human A', 'A', 'login-A'] });
    expect(await second).toEqual({ text: 'By human A' });
    expect(await runBrowserCommand(wc, 'browser.screenshot', { fullPage: true })).toEqual({ data: Buffer.from('png-bytes').toString('base64') });
    const file = mocks.run.mock.calls.at(-1)![1][3];
    expect(fs.existsSync(file)).toBe(false);
  });

  it('expires queued writes without dispatch, even after the tab unblocks', async () => {
    const wc = guest();
    const { tree } = await runBrowserCommand(wc, 'browser.snapshot', {});
    let release!: () => void;
    hold = () => new Promise(resolve => { release = resolve; });
    const first = runBrowserCommand(wc, 'browser.get_text', {});
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(runBrowserCommand(wc, 'browser.click', { ref: token(tree) }, Date.now() - 39_980)).rejects.toThrow(/busy/);
    hold = undefined;
    release();
    await first;
    await runBrowserCommand(wc, 'browser.get_text', {});
    expect(mocks.run.mock.calls.some(call => call[1][2] === 'click')).toBe(false);
  });

  it('preserves explicit native errors and never replays failed commands', async () => {
    const wc = guest();
    const first = await runBrowserCommand(wc, 'browser.snapshot', {});
    mocks.run.mockResolvedValueOnce({ ...envelope(null), ok: false, data: { success: false, error: 'Timed out waiting for selector', data: null } });
    const before = mocks.run.mock.calls.length;
    await expect(runBrowserCommand(wc, 'browser.wait', { ref: token(first.tree), timeout: 42_000 })).rejects.toThrow('Timed out waiting for selector');
    const wait = mocks.run.mock.calls[before];
    expect(wait[1]).toContain('42000'); expect(wait[2]).toBe(45000);
    await stopBrowserDriver(wc.id);
    expect(mocks.run.mock.calls.filter((call) => call[1][2] === 'wait')).toHaveLength(1);
  });

  it('invalidates refs on Electron detail events and document commit', async () => {
    const wc = guest();
    const first = await runBrowserCommand(wc, 'browser.snapshot', {});
    wc.emit('did-start-navigation', { isMainFrame: true });
    await expect(runBrowserCommand(wc, 'browser.click', { ref: token(first.tree) })).rejects.toThrow('Stale');
    const second = await runBrowserCommand(wc, 'browser.snapshot', {});
    wc.emit('did-navigate', {}, 'http://next');
    await expect(runBrowserCommand(wc, 'browser.click', { ref: token(second.tree) })).rejects.toThrow('Stale');
  });

  it('tears idle drivers down without periodic polling', async () => {
    const wc = guest();
    await runBrowserCommand(wc, 'browser.snapshot', {});
    vi.useFakeTimers();
    await runBrowserCommand(wc, 'browser.eval', { js: '1' });
    await vi.advanceTimersByTimeAsync(60_001);
    await stopBrowserDrivers();
    expect(browserDriversPending()).toBe(false);
    expect(mocks.run.mock.calls.at(-1)![1]).toContain('close');
  });

  it('keeps global options out of page text and eval arguments', async () => {
    const wc = guest();
    const first = await runBrowserCommand(wc, 'browser.snapshot', {});
    await runBrowserCommand(wc, 'browser.fill', { ref: token(first.tree), value: '--cdp' });
    expect(mocks.run.mock.calls.at(-1)![1].slice(-3)).toEqual(['--json', '--', '--cdp']);
    await runBrowserCommand(wc, 'browser.eval', { js: '-1' });
    expect(mocks.run.mock.calls.at(-1)![1].slice(-2)).toEqual([' -1', '--json']);
    await expect(runBrowserCommand(wc, 'browser.click', { ref: '#msg' })).rejects.toThrow('Stale');
  });

  it('tracks closing drivers until their queued work and ownership-safe cleanup finish', async () => {
    const wc = guest();
    await runBrowserCommand(wc, 'browser.snapshot', {});
    expect(browserDriversPending()).toBe(true);
    wc.emit('destroyed');
    await stopBrowserDrivers();
    expect(browserDriversPending()).toBe(false);
    expect(mocks.run.mock.calls.at(-1)![1]).toContain('close');
  });
});
