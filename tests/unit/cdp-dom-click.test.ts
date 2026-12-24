// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchBrowserDomClick } from '../../src/main/cdp-dom-click';

const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
function target(html = '<button>Save</button>') {
  document.body.innerHTML = html;
  const element = document.body.firstElementChild!;
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => element) });
  return element;
}
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('DOM-only semantic click', () => {
  it('emits exactly one ordered untrusted sequence, including composed coordinates and button state', () => {
    const button = target();
    const seen: Array<{ type: string; trusted: boolean; composed: boolean; buttons: number; x: number }> = [];
    for (const type of events) button.addEventListener(type, event => {
      const mouse = event as MouseEvent;
      seen.push({ type, trusted: event.isTrusted, composed: event.composed, buttons: mouse.buttons, x: mouse.clientX });
    });
    dispatchBrowserDomClick(10, 20);
    expect(seen).toEqual(events.map((type, i) => ({ type, trusted: false, composed: true, buttons: i < 2 ? 1 : 0, x: 10 })));
    expect(document.activeElement).toBe(button);
  });
  it('honors canceled down events by not focusing, and lets click cancellation suppress defaults', () => {
    const checkbox = target('<input type="checkbox">') as HTMLInputElement;
    checkbox.addEventListener('pointerdown', event => event.preventDefault());
    checkbox.addEventListener('click', event => event.preventDefault());
    const click = vi.fn();
    checkbox.addEventListener('click', click);
    dispatchBrowserDomClick(10, 20);
    expect(document.activeElement).toBe(document.body);
    expect(checkbox.checked).toBe(false);
    expect(click).toHaveBeenCalledOnce();
  });
  it('does not redirect a click when a down handler removes its original target', () => {
    const button = target();
    const replacement = document.createElement('button');
    const replacementClick = vi.fn();
    replacement.addEventListener('click', replacementClick);
    button.addEventListener('mousedown', () => button.replaceWith(replacement));
    const originalClick = vi.fn();
    button.addEventListener('click', originalClick);
    dispatchBrowserDomClick(10, 20);
    expect(originalClick).toHaveBeenCalledOnce();
    expect(replacementClick).not.toHaveBeenCalled();
    expect(document.elementFromPoint).toHaveBeenCalledOnce();
  });
  it('hit-tests into open shadow roots and focuses their inner controls', () => {
    const host = target('<div></div>');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button>Inner</button>';
    const button = shadow.querySelector('button')!;
    Object.defineProperty(shadow, 'elementFromPoint', { value: vi.fn(() => button) });
    const click = vi.fn();
    button.addEventListener('click', click);
    dispatchBrowserDomClick(10, 20);
    expect(click).toHaveBeenCalledOnce();
    expect(shadow.activeElement).toBe(button);
  });
  it('refuses disabled controls, inaccessible frames and trusted pickers before dispatch', () => {
    for (const html of ['<button disabled>Disabled</button>', '<iframe></iframe>', '<input type="file">', '<input type="color">', '<select><option>One</option></select>', '<div inert>Hidden</div>', '<label for="file">Upload</label><input id="file" type="file">']) {
      const element = target(html);
      const down = vi.fn();
      element.addEventListener('pointerdown', down);
      expect(() => dispatchBrowserDomClick(10, 20)).toThrow();
      expect(down).not.toHaveBeenCalled();
    }
  });
  it('refuses nonfinite and out-of-viewport points without a DOM lookup', () => {
    target();
    for (const [x, y] of [[NaN, 0], [Infinity, 0], [-1, 0], [0, -1], [innerWidth, 0], [0, innerHeight]]) {
      expect(() => dispatchBrowserDomClick(x, y)).toThrow(/outside/);
    }
    expect(document.elementFromPoint).not.toHaveBeenCalled();
  });
});
