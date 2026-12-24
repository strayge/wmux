import { describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: { partitionForGuest: () => 'test-partition' } }));
import { withBrowserInputFocus } from '../../src/main/cdp-input-focus';
import { browserKeyEvents, sendBrowserPageCommand } from '../../src/main/cdp-input';

function guest(host?: Record<string, unknown>) {
  return {
    id: 1, isDestroyed: () => false,
    hostWebContents: host ?? { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async () => 'epoch') },
    debugger: { sendCommand: vi.fn(async () => ({})) },
    executeJavaScriptInIsolatedWorld: vi.fn(async () => undefined),
  } as unknown as Electron.WebContents;
}

describe('guest input admission', () => {
  it('does not block a sibling on a stalled guest and refuses a changed composition epoch', async () => {
    const check = vi.fn(async () => 'epoch');
    const host = { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: check };
    const a = guest(host), b = guest(host);
    let release!: () => void;
    const stalled = withBrowserInputFocus(a, () => new Promise<void>(resolve => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(withBrowserInputFocus(b, async () => 'sent')).resolves.toBe('sent');
    release();
    await stalled;
    check.mockResolvedValueOnce('previous');
    const send = vi.fn();
    await expect(withBrowserInputFocus(b, send)).rejects.toThrow(/composing/);
    expect(send).not.toHaveBeenCalled();
  });
  it('does not send if the guard is absent, composing, destroyed, or hung', async () => {
    const send = vi.fn(async () => {});
    const host = { isDestroyed: () => false, executeJavaScriptInIsolatedWorld: vi.fn(async () => false) };
    await expect(withBrowserInputFocus(guest(host), send)).rejects.toThrow(/refused/);
    expect(send).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      host.executeJavaScriptInIsolatedWorld.mockImplementation(() => new Promise(() => {}));
      const pending = withBrowserInputFocus(guest(host), send);
      const rejected = expect(pending).rejects.toThrow(/unavailable/);
      await vi.advanceTimersByTimeAsync(4001);
      await rejected;
      expect(send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('completes one DOM action on press and acknowledges release without raw mouse delivery', async () => {
    const wc = guest();
    const state = {};
    const point = { button: 'left', clickCount: 1, x: 1, y: 1 };
    await sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { ...point, type: 'mousePressed' }, () => {}, state);
    await sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { ...point, type: 'mouseReleased' }, () => {}, state);
    expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledOnce();
    expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1001, [{ code: expect.any(String) }], false);
    expect(wc.debugger.sendCommand).not.toHaveBeenCalled();
    await expect(sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { ...point, type: 'mouseReleased' }, () => {}, state)).rejects.toThrow(/matching/);
  });
  it('refuses gestures, overlap and uncertain replay instead of falling back', async () => {
    const wc = guest();
    const state = {};
    const point = { button: 'left', clickCount: 1, x: 1, y: 1, type: 'mousePressed' };
    for (const extra of [{ button: 'right' }, { clickCount: 2 }, { modifiers: 2 }, { pointerType: 'pen' }, { x: Infinity }]) {
      await expect(sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { ...point, ...extra }, () => {}, state)).rejects.toThrow();
    }
    vi.mocked(wc.executeJavaScriptInIsolatedWorld).mockRejectedValueOnce(new Error('uncertain delivery'));
    await expect(sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', point, () => {}, state)).rejects.toThrow(/uncertain/);
    await expect(sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', point, () => {}, state)).rejects.toThrow(/already active or failed/);
    await expect(sendBrowserPageCommand(wc, 'Input.dispatchMouseEvent', { ...point, type: 'mouseReleased' }, () => {}, state)).rejects.toThrow(/matching/);
    expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledOnce();
    expect(wc.debugger.sendCommand).not.toHaveBeenCalled();
  });
  it('rejects shortcut, focus escape, and IME keys before delivery', () => {
    for (const key of ['Tab', 'Escape', 'F1', 'Process', 'Dead']) {
      expect(() => browserKeyEvents({ type: 'keyDown', key })).toThrow();
    }
    for (const modifiers of [1, 2, 4, 16, -1, NaN]) {
      expect(() => browserKeyEvents({ type: 'keyDown', key: 'a', modifiers })).toThrow();
    }
    expect(browserKeyEvents({ type: 'keyDown', key: 'A', text: 'A', modifiers: 8 })).toEqual([
      { type: 'keyDown', keyCode: 'A', modifiers: ['shift'] }, { type: 'char', keyCode: 'A', modifiers: ['shift'] },
    ]);
  });
});
