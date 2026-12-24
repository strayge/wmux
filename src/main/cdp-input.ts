import type { WebContents, KeyboardInputEvent } from 'electron';
import { withBrowserInputFocus } from './cdp-input-focus';

/** Hiding the native window can suspend the compositor even with throttling disabled. */
export function requireBrowserPaintWindow(win: Electron.BrowserWindow | null): void {
  if (!win || win.isDestroyed() || win.isMinimized() || !win.isVisible()) {
    throw new Error('Restore the hidden or minimized wmux window for clicks and screenshots. It does not need focus.');
  }
}

export interface BrowserPageInputState {
  document?: number;
  click?: { x: number; y: number; status: 'pending' | 'pressed' | 'failed' };
}

/** Serialized into an isolated guest world; it never dispatches events or changes focus. */
export function browserClickPreflight(x: number, y: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
    throw new Error('Browser click point is outside the viewport');
  }
  let target = document.elementFromPoint(x, y);
  if (!target) throw new Error('Browser click has no target');
  while (target.shadowRoot) {
    const inner = target.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === target) break;
    target = inner;
  }
  for (let element: Element | null = target; element;) {
    if (element.matches('iframe, frame, object, embed')) throw new Error('Browser clicks do not support embedded frames');
    if (element.matches(':disabled, [inert], [aria-disabled="true"]')) throw new Error('Browser click target is disabled');
    const control = element instanceof HTMLLabelElement ? element.control : element;
    if (control?.matches(':disabled, [inert], [aria-disabled="true"]')) throw new Error('Browser click control is disabled');
    if ((control instanceof HTMLInputElement && ['file', 'color'].includes(control.type)) || control instanceof HTMLSelectElement) {
      throw new Error('Browser clicks cannot open a native picker');
    }
    element = element.parentElement ?? ((element.getRootNode() as ShadowRoot).host ?? null);
  }
  return true;
}

/** A hung guest cannot retain its input queue indefinitely; uncertain delivery is never replayed. */
async function boundedInput<T>(operation: Promise<T>, message = 'Browser input timed out; outcome is unknown', timeout = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeout);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

/** A cold hidden native view can acknowledge CDP while dropping all pointer input. */
async function paintBrowserGuest(guest: WebContents, assertDocument: () => void): Promise<void> {
  await boundedInput((async () => {
    try {
      const image = await guest.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
      assertDocument();
      if (!image.isEmpty()) return;
    } catch { /* An empty or unavailable native capture needs a Chromium paint. */ }
    assertDocument();
    const paint = await guest.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
    });
    assertDocument();
    if (typeof paint?.data !== 'string' || !paint.data.trim()) throw new Error('Browser cold paint unavailable');
  })(), 'Browser cold paint timed out before mouse input', 5000);
  assertDocument();
}

const NAMED_KEYS: Record<string, string> = {
  Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete',
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ' ': 'Space', Shift: 'Shift',
};

/** Only guest-widget keys with no application/clipboard shortcut semantics are supported. */
export function browserKeyEvents(params: Record<string, unknown>): KeyboardInputEvent[] {
  const { type, key, text, modifiers = 0 } = params;
  if (!['keyDown', 'rawKeyDown', 'keyUp', 'char'].includes(String(type)) ||
      typeof key !== 'string' || typeof modifiers !== 'number' || (modifiers !== 0 && modifiers !== 8) ||
      params.isSystemKey || params.commands !== undefined || params.location === 3) {
    throw new Error('Unsupported browser key event');
  }
  const keyCode = Object.hasOwn(NAMED_KEYS, key) ? NAMED_KEYS[key] : /^[\x21-\x7e]$/.test(key) ? key : undefined;
  if (!keyCode || (text !== undefined && typeof text !== 'string')) throw new Error('Unsupported browser key event');
  if (typeof text === 'string' && Array.from(text).some(c => c < ' ' && !'\t\n\r'.includes(c))) {
    throw new Error('Unsupported browser character');
  }
  const shift: NonNullable<KeyboardInputEvent['modifiers']> = modifiers === 8 ? ['shift'] : [];
  if (type === 'char') {
    if (typeof text !== 'string' || !text) throw new Error('Unsupported browser character');
    return [{ type: 'char', keyCode: text, modifiers: shift }];
  }
  const events: KeyboardInputEvent[] = [{ type: type === 'keyUp' ? 'keyUp' : 'keyDown', keyCode, modifiers: shift }];
  if (type !== 'keyUp' && typeof text === 'string' && text) {
    events.push({ type: 'char', keyCode: text, modifiers: shift });
  }
  return events;
}

/** Root-session CDP keyboard, IME and reload can follow host focus in Electron. */
export async function sendBrowserPageCommand(
  guest: WebContents,
  method: string,
  params: Record<string, unknown>,
  assertLive: () => void,
  inputState: BrowserPageInputState,
): Promise<unknown> {
  assertLive();
  if (method === 'Page.bringToFront') return {};
  if (method === 'Page.reload') {
    if (params.scriptToEvaluateOnLoad !== undefined) throw new Error('Unsupported reload script');
    if (params.ignoreCache === true) guest.reloadIgnoringCache();
    else guest.reload();
    return {};
  }
  if (method === 'Input.insertText') {
    if (typeof params.text !== 'string') throw new Error('Expected browser text');
    return withBrowserInputFocus(guest, async () => {
      assertLive();
      await guest.insertText(params.text as string);
      return {};
    });
  }
  if (method === 'Input.dispatchKeyEvent') {
    const events = browserKeyEvents(params);
    return withBrowserInputFocus(guest, async () => {
      assertLive();
      for (const event of events) guest.sendInputEvent(event);
      return {};
    });
  }
  if (method.startsWith('Input.')) {
    if (method !== 'Input.dispatchMouseEvent' ||
        !['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(String(params.type)) ||
        !Number.isFinite(params.x) || !Number.isFinite(params.y) || (params.x as number) < 0 || (params.y as number) < 0) {
      throw new Error('Unsupported browser input');
    }
    if ((params.modifiers ?? 0) !== 0 || (params.pointerType ?? 'mouse') !== 'mouse') {
      throw new Error('Unsupported browser mouse modifiers or pointer type');
    }
    const x = params.x as number, y = params.y as number;
    const document = inputState.document ?? 0;
    const assertDocument = (): void => {
      assertLive();
      if ((inputState.document ?? 0) !== document) throw new Error('Browser document changed before mouse input');
    };
    if (params.type === 'mousePressed' || params.type === 'mouseReleased') {
      const pressed = params.type === 'mousePressed';
      if (params.button !== 'left' || (params.clickCount ?? 1) !== 1 ||
          (params.buttons !== undefined && params.buttons !== (pressed ? 1 : 0))) {
        throw new Error('Browser clicks support only an unmodified single left click');
      }
      const event = { type: params.type, x, y, button: 'left', buttons: pressed ? 1 : 0, clickCount: 1 };
      if (!pressed) {
        const click = inputState.click;
        if (!click || click.status !== 'pressed' || click.x !== x || click.y !== y) {
          throw new Error('Browser mouse release has no matching accepted press');
        }
        // A down handler may move/remove its target. Never re-hit-test or repeat admission on release.
        click.status = 'failed';
        const result = await boundedInput(guest.debugger.sendCommand(method, event));
        assertLive();
        inputState.click = undefined;
        return result;
      }
      if (inputState.click) throw new Error('Browser click sequence is already active or failed');
      const click: NonNullable<BrowserPageInputState['click']> = { x, y, status: 'pending' };
      inputState.click = click;
      try {
        await paintBrowserGuest(guest, assertDocument);
        const safe = await boundedInput(guest.executeJavaScriptInIsolatedWorld(1001, [{
          code: `(${browserClickPreflight.toString()})(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
        }], false), 'Browser click preflight timed out before mouse press');
        assertDocument();
        if (safe !== true) throw new Error('Browser click preflight unavailable');
        const result = await withBrowserInputFocus(guest, async () => {
          assertDocument();
          // Once dispatch begins, timeout or uncertain delivery must never permit replay.
          click.status = 'failed';
          const response = await boundedInput(guest.debugger.sendCommand(method, event));
          assertLive();
          return response;
        });
        click.status = 'pressed';
        return result;
      } catch (error) {
        if (click.status === 'pending') inputState.click = undefined;
        throw error;
      }
    }
    if (inputState.click || (params.buttons ?? 0) !== 0 || (params.button ?? 'none') !== 'none') {
      throw new Error('Browser clicks do not support dragging or held mouse buttons');
    }
    const event: Record<string, unknown> = { type: params.type, x, y, button: 'none', buttons: 0 };
    if (params.type === 'mouseWheel') {
      if (!Number.isFinite(params.deltaX) || !Number.isFinite(params.deltaY)) throw new Error('Unsupported browser wheel delta');
      event.deltaX = params.deltaX; event.deltaY = params.deltaY;
    }
    await paintBrowserGuest(guest, assertDocument);
    const result = await boundedInput(guest.debugger.sendCommand(method, event));
    assertLive();
    return result;
  }
  if (method === 'DOM.focus') {
    return withBrowserInputFocus(guest, async () => {
      assertLive();
      return guest.debugger.sendCommand(method, params);
    });
  }
  if (/^(Browser|Target|SystemInfo|Tethering)\./.test(method) ||
      ['Page.crash', 'Page.close', 'Page.setWebLifecycleState'].includes(method)) {
    throw new Error('Command is not available on this browser guest');
  }
  const domain = method.split('.')[0];
  if (!['Page', 'Runtime', 'DOM', 'DOMSnapshot', 'CSS', 'Accessibility', 'Network', 'Fetch',
    'Emulation', 'Performance', 'Log', 'Inspector', 'Debugger', 'Profiler', 'HeapProfiler',
    'Overlay', 'Animation', 'Audits', 'Storage', 'IO', 'Security'].includes(domain)) {
    throw new Error('Unsupported browser protocol domain');
  }
  return guest.debugger.sendCommand(method, params);
}
