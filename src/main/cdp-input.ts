import type { WebContents, KeyboardInputEvent } from 'electron';
import { withBrowserInputFocus } from './cdp-input-focus';
import { BROWSER_CLICK_WORLD, dispatchBrowserDomClick } from './cdp-dom-click';

export interface BrowserPageInputState {
  click?: { x: number; y: number; status: 'accepted' | 'failed' };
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
        !Number.isFinite(params.x) || !Number.isFinite(params.y)) {
      throw new Error('Unsupported focus-routed browser input');
    }
    if ((params.modifiers ?? 0) !== 0 || (params.pointerType ?? 'mouse') !== 'mouse') {
      throw new Error('Unsupported browser mouse modifiers or pointer type');
    }
    if (params.type === 'mousePressed' || params.type === 'mouseReleased') {
      if (params.button !== 'left' || (params.clickCount ?? 1) !== 1 ||
          (params.buttons !== undefined && params.buttons !== (params.type === 'mousePressed' ? 1 : 0))) {
        throw new Error('Browser DOM clicks support only an unmodified single left click');
      }
      if (params.type === 'mouseReleased') {
        const click = inputState.click;
        if (!click || click.status !== 'accepted' || click.x !== params.x || click.y !== params.y) {
          throw new Error('Browser mouse release has no matching accepted DOM click');
        }
        inputState.click = undefined;
        return {};
      }
      if (inputState.click) throw new Error('Browser DOM click sequence is already active or failed');
      return withBrowserInputFocus(guest, async () => {
        assertLive();
        const x = params.x as number, y = params.y as number;
        // An uncertain or partially delivered action is never replayed on this endpoint.
        inputState.click = { x, y, status: 'failed' };
        await guest.executeJavaScriptInIsolatedWorld(BROWSER_CLICK_WORLD, [{
          code: `(${dispatchBrowserDomClick.toString()})(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
        }], false);
        assertLive();
        inputState.click.status = 'accepted';
        return {};
      });
    }
    if (inputState.click || (params.buttons ?? 0) !== 0 || (params.button ?? 'none') !== 'none') {
      throw new Error('Browser DOM clicks do not support dragging or held mouse buttons');
    }
    return guest.debugger.sendCommand(method, params);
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
