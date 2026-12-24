import { describe, expect, it, vi } from 'vitest';
const profiles = vi.hoisted(() => ({
  owners: new WeakMap<object, any>(),
  partitions: new WeakMap<object, string>(),
}));
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: {
  hostForGuest: (guest: object) => profiles.owners.get(guest),
  partitionForGuest: (guest: object) => profiles.partitions.get(guest),
} }));
import { withBrowserInputFocus } from '../../src/main/cdp-input-focus';
import { browserKeyEvents, sendBrowserPageCommand, type BrowserPageInputState } from '../../src/main/cdp-input';

function guest(host?: Record<string, unknown>) {
  const wc = {
    id: 1, isDestroyed: () => false,
    debugger: { sendCommand: vi.fn(async (method: string) => method === 'Page.captureScreenshot' ? { data: 'paint' } : {}) },
    executeJavaScriptInIsolatedWorld: vi.fn(async () => true),
    capturePage: vi.fn(async () => ({ isEmpty: () => true })),
  } as unknown as Electron.WebContents;
  profiles.owners.set(wc, host ?? { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async () => 'epoch') });
  profiles.partitions.set(wc, 'test-partition');
  return wc;
}
const point = { button: 'left', clickCount: 1, x: 1, y: 1 };
const mouse = (wc: Electron.WebContents, state: BrowserPageInputState, type = 'mousePressed', extra = {}, live = () => {}) =>
  sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { ...point, type, ...extra }, live, state);

describe('guest input admission', () => {
  it('does not block a sibling on a stalled guest and refuses a changed composition epoch', async () => {
    const check = vi.fn(async () => 'epoch');
    const host = { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: check };
    const a = guest(host), b = guest(host);
    let release!: () => void;
    const stalled = withBrowserInputFocus(a, () => new Promise<void>(resolve => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(withBrowserInputFocus(b, async () => 'sent')).resolves.toBe('sent');
    expect(check).toHaveBeenCalledWith(999, [{ code: 'globalThis.__wmuxBrowserInputFocusGuard?.()' }]);
    release();
    await stalled;
    check.mockResolvedValueOnce('previous');
    const send = vi.fn();
    await expect(withBrowserInputFocus(b, send)).rejects.toThrow(/composing/);
    expect(send).not.toHaveBeenCalled();
  });
  it('does not send if the guard is absent, composing, destroyed, or hung', async () => {
    const send = vi.fn(async () => {});
    const host = { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async (): Promise<unknown> => false) };
    const wc = guest(host);
    await expect(withBrowserInputFocus(wc, send)).rejects.toThrow(/refused/);
    profiles.owners.delete(wc);
    await expect(withBrowserInputFocus(wc, send)).rejects.toThrow(/unavailable/);
    profiles.owners.set(wc, host);
    vi.spyOn(wc, 'isDestroyed').mockReturnValue(true);
    await expect(withBrowserInputFocus(wc, send)).rejects.toThrow(/refused/);
    vi.mocked(wc.isDestroyed).mockReturnValue(false);
    vi.useFakeTimers();
    try {
      host.executeJavaScriptInIsolatedWorld.mockImplementation(() => new Promise(() => {}));
      const rejected = expect(withBrowserInputFocus(wc, send)).rejects.toThrow(/unavailable/);
      await vi.advanceTimersByTimeAsync(2001);
      await rejected;
      expect(send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('rechecks exact owner and partition after asynchronous admission and after delivery', async () => {
    for (const change of ['owner', 'partition']) {
      const host = { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async () => 'epoch') };
      const wc = guest(host);
      host.executeJavaScriptInIsolatedWorld.mockImplementationOnce(async () => {
        if (change === 'owner') profiles.owners.set(wc, { ...host });
        else profiles.partitions.set(wc, 'replacement');
        return 'epoch';
      });
      const send = vi.fn(async () => {});
      await expect(withBrowserInputFocus(wc, send)).rejects.toThrow(/guest changed/);
      expect(send).not.toHaveBeenCalled();
    }
    const wc = guest();
    await expect(withBrowserInputFocus(wc, async () => { profiles.owners.delete(wc); })).rejects.toThrow(/guest changed/);
  });
  it('cold-paints before a trusted press and sends exactly one matched release', async () => {
    const wc = guest();
    const state = {};
    const order: string[] = [];
    vi.mocked(wc.debugger.sendCommand).mockImplementation(async method => {
      order.push(method);
      return method === 'Page.captureScreenshot' ? { data: 'paint' } : {};
    });
    vi.mocked(wc.executeJavaScriptInIsolatedWorld).mockImplementation(async () => { order.push('preflight'); return true; });
    await mouse(wc, state);
    await mouse(wc, state, 'mouseReleased');
    expect(order).toEqual(['Page.captureScreenshot', 'preflight', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
    expect(wc.debugger.sendCommand).toHaveBeenNthCalledWith(1, 'Page.captureScreenshot', {
      format: 'png', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
    });
    expect(wc.debugger.sendCommand).toHaveBeenNthCalledWith(2, 'Input.dispatchMouseEvent', { ...point, type: 'mousePressed', buttons: 1 });
    expect(wc.debugger.sendCommand).toHaveBeenNthCalledWith(3, 'Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', buttons: 0 });
    expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1001, [{ code: expect.any(String) }], false);
    await expect(mouse(wc, state, 'mouseReleased')).rejects.toThrow(/matching/);
  });
  it('fails closed without a press if cold paint is missing, rejected or times out; siblings remain independent', async () => {
    for (const data of [undefined, '', ' ']) {
      const wc = guest();
      const state = {};
      vi.mocked(wc.debugger.sendCommand).mockResolvedValueOnce({ data });
      await expect(mouse(wc, state)).rejects.toThrow(/cold paint/);
      expect(state).toEqual({ click: undefined });
      expect(wc.debugger.sendCommand).toHaveBeenCalledOnce();
      expect(wc.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
    }
    const wc = guest();
    vi.mocked(wc.debugger.sendCommand).mockRejectedValueOnce(new Error('paint failed'));
    await expect(mouse(wc, {})).rejects.toThrow(/paint failed/);
    vi.useFakeTimers();
    try {
      const stalled = guest(), sibling = guest();
      const state = {};
      let finish!: (data: { data: string }) => void;
      vi.mocked(stalled.debugger.sendCommand).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const rejected = expect(mouse(stalled, state)).rejects.toThrow(/timed out/);
      await mouse(sibling, {});
      await vi.advanceTimersByTimeAsync(5001);
      await rejected;
      finish({ data: 'late paint' });
      await Promise.resolve();
      expect(state).toEqual({ click: undefined });
      expect(stalled.debugger.sendCommand).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('checks composition after painting, and never presses on failed preflight or revoked ownership', async () => {
    const host = { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async () => null) };
    const composing = guest(host), composingState = {};
    await expect(mouse(composing, composingState)).rejects.toThrow(/composing/);
    expect(composing.debugger.sendCommand).toHaveBeenCalledOnce();
    host.executeJavaScriptInIsolatedWorld.mockResolvedValue('epoch' as any);
    await mouse(composing, composingState);
    const wc = guest(), state = {};
    vi.mocked(wc.executeJavaScriptInIsolatedWorld).mockResolvedValueOnce(false);
    await expect(mouse(wc, state)).rejects.toThrow(/preflight/);
    expect(wc.debugger.sendCommand).toHaveBeenCalledOnce();
    await mouse(wc, state);
    const replaced = guest();
    vi.mocked(replaced.debugger.sendCommand).mockImplementationOnce(async () => { profiles.owners.delete(replaced); return { data: 'paint' }; });
    await expect(mouse(replaced, {})).rejects.toThrow(/unavailable/);
    expect(replaced.debugger.sendCommand).toHaveBeenCalledOnce();
  });
  it('refuses gestures, overlap, mismatched release and uncertain replay without fallback', async () => {
    const wc = guest();
    for (const extra of [{ button: 'right' }, { clickCount: 2 }, { modifiers: 2 }, { pointerType: 'pen' }, { x: Infinity }, { x: -1 }, { buttons: 2 }]) {
      await expect(mouse(wc, {}, 'mousePressed', extra)).rejects.toThrow();
    }
    expect(wc.debugger.sendCommand).not.toHaveBeenCalled();
    const state = {};
    vi.mocked(wc.debugger.sendCommand).mockImplementation(async method => {
      if (method === 'Page.captureScreenshot') return { data: 'paint' };
      throw new Error('uncertain delivery');
    });
    await expect(mouse(wc, state)).rejects.toThrow(/uncertain/);
    await expect(mouse(wc, state)).rejects.toThrow(/already active or failed/);
    await expect(mouse(wc, state, 'mouseReleased')).rejects.toThrow(/matching/);
    expect(wc.debugger.sendCommand).toHaveBeenCalledTimes(2);
    const other = guest(), otherState = {};
    await mouse(other, otherState);
    await expect(mouse(other, otherState, 'mouseReleased', { x: 2 })).rejects.toThrow(/matching/);
    await mouse(other, otherState, 'mouseReleased');
    expect(other.debugger.sendCommand).toHaveBeenCalledTimes(3);
  });
  it('does not press after a native paint timeout or replay a timed-out native press', async () => {
    vi.useFakeTimers();
    try {
      const cold = guest(), coldState = {};
      let paint!: (image: Electron.NativeImage) => void;
      vi.mocked(cold.capturePage).mockImplementationOnce(() => new Promise(resolve => { paint = resolve; }));
      const coldFailure = expect(mouse(cold, coldState)).rejects.toThrow(/before mouse input/);
      await vi.advanceTimersByTimeAsync(5001);
      await coldFailure;
      paint({ isEmpty: () => false } as Electron.NativeImage);
      await Promise.resolve();
      expect(cold.debugger.sendCommand).not.toHaveBeenCalled();
      const wc = guest(), state = {};
      vi.mocked(wc.capturePage).mockResolvedValue({ isEmpty: () => false } as Electron.NativeImage);
      vi.mocked(wc.debugger.sendCommand).mockImplementationOnce(() => new Promise(() => {}));
      const failure = expect(mouse(wc, state)).rejects.toThrow(/outcome is unknown/);
      await vi.advanceTimersByTimeAsync(2001);
      await failure;
      await expect(mouse(wc, state)).rejects.toThrow(/active or failed/);
      await expect(mouse(wc, state, 'mouseReleased')).rejects.toThrow(/matching/);
      expect(wc.debugger.sendCommand).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('never retries a release whose native delivery is uncertain', async () => {
    const wc = guest(), state = {};
    await mouse(wc, state);
    vi.mocked(wc.debugger.sendCommand).mockRejectedValueOnce(new Error('uncertain release'));
    await expect(mouse(wc, state, 'mouseReleased')).rejects.toThrow(/uncertain release/);
    await expect(mouse(wc, state, 'mouseReleased')).rejects.toThrow(/matching/);
    await expect(mouse(wc, state)).rejects.toThrow(/active or failed/);
    expect(wc.debugger.sendCommand).toHaveBeenCalledTimes(3);
  });
  it('uses a nonempty hidden native capture without CDP fallback, including before moves and wheels', async () => {
    const wc = guest();
    vi.mocked(wc.capturePage).mockResolvedValue({ isEmpty: () => false } as Electron.NativeImage);
    for (const type of ['mouseMoved', 'mouseWheel']) {
      await sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { type, x: 1, y: 1, deltaX: 0, deltaY: 2 }, () => {}, {});
    }
    const state = {};
    await mouse(wc, state);
    await mouse(wc, state, 'mouseReleased');
    expect(wc.capturePage).toHaveBeenCalledTimes(3);
    expect(wc.capturePage).toHaveBeenCalledWith({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
    expect(vi.mocked(wc.debugger.sendCommand).mock.calls.map(([method]) => method)).toEqual(Array(4).fill('Input.dispatchMouseEvent'));
  });
  it('falls back to CDP only when native capture fails and refuses a document change during paint', async () => {
    const wc = guest();
    vi.mocked(wc.capturePage).mockRejectedValueOnce(new Error('capture failed'));
    await mouse(wc, {});
    expect(wc.debugger.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', expect.any(Object));
    const other = guest(), state: BrowserPageInputState = {};
    vi.mocked(other.capturePage).mockImplementationOnce(async () => {
      state.document = 1;
      return { isEmpty: () => false } as Electron.NativeImage;
    });
    await expect(mouse(other, state)).rejects.toThrow(/document changed/);
    expect(other.debugger.sendCommand).not.toHaveBeenCalled();
  });
  it('releases a valid press without hit-testing or IME admission even if down handlers change the page', async () => {
    const wc = guest(), state = {};
    await mouse(wc, state);
    profiles.owners.get(wc).executeJavaScriptInIsolatedWorld.mockResolvedValue(null);
    vi.mocked(wc.executeJavaScriptInIsolatedWorld).mockRejectedValue(new Error('target removed'));
    await mouse(wc, state, 'mouseReleased');
    expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledOnce();
    expect(wc.capturePage).toHaveBeenCalledOnce();
  });
  it('rejects concurrent presses without duplicating or cancelling the admitted click', async () => {
    const wc = guest(), state = {};
    let finish!: (data: { data: string }) => void;
    vi.mocked(wc.debugger.sendCommand).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = mouse(wc, state);
    await expect(mouse(wc, state)).rejects.toThrow(/already active or failed/);
    finish({ data: 'paint' });
    await pending;
    await mouse(wc, state, 'mouseReleased');
    expect(wc.debugger.sendCommand).toHaveBeenCalledTimes(3);
  });
  it('retains live assertions immediately before and after trusted dispatch', async () => {
    const wc = guest(), state = {};
    const live = vi.fn();
    vi.mocked(wc.debugger.sendCommand).mockImplementation(async method => {
      if (method === 'Page.captureScreenshot') return { data: 'paint' };
      live.mockImplementation(() => { throw new Error('revoked'); });
      return {};
    });
    await expect(mouse(wc, state, 'mousePressed', {}, live)).rejects.toThrow(/revoked/);
    await expect(mouse(wc, state, 'mouseReleased')).rejects.toThrow(/matching/);
  });
  it('rejects shortcut, focus escape, and IME keys before delivery', () => {
    for (const key of ['Tab', 'Escape', 'F1', 'Process', 'Dead']) expect(() => browserKeyEvents({ type: 'keyDown', key })).toThrow();
    for (const modifiers of [1, 2, 4, 16, -1, NaN]) expect(() => browserKeyEvents({ type: 'keyDown', key: 'a', modifiers })).toThrow();
    expect(browserKeyEvents({ type: 'keyDown', key: 'A', text: 'A', modifiers: 8 })).toEqual([
      { type: 'keyDown', keyCode: 'A', modifiers: ['shift'] }, { type: 'char', keyCode: 'A', modifiers: ['shift'] },
    ]);
  });
});
