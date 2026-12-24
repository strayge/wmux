// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: {} }));
import { browserClickPreflight } from '../../src/main/cdp-input';

function target(html = '<button>Save</button>') {
  document.body.innerHTML = html;
  const element = document.body.firstElementChild!;
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => element) });
  return element;
}
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('isolated trusted click preflight', () => {
  it('only reads the target; it never synthesizes events, focus or user activation', () => {
    const button = target();
    const listener = vi.fn();
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'focus']) button.addEventListener(type, listener);
    expect(browserClickPreflight(10, 20)).toBe(true);
    expect(document.activeElement).toBe(document.body);
    expect(listener).not.toHaveBeenCalled();
  });
  it('checks nested targets, associated label controls, and open shadow roots for unsafe native pickers', () => {
    for (const html of [
      '<button disabled>Disabled</button>', '<iframe></iframe>', '<input type="file">', '<input type="color">',
      '<select><option>One</option></select>', '<div inert>Hidden</div>', '<div aria-disabled="true">Disabled</div>',
      '<label for="file"><span>Upload</span></label><input id="file" type="file">',
      '<label for="disabled">Disabled</label><input id="disabled" disabled>',
    ]) {
      const element = target(html);
      if (element.firstElementChild) vi.mocked(document.elementFromPoint).mockReturnValue(element.firstElementChild);
      expect(() => browserClickPreflight(10, 20)).toThrow();
    }
    const host = target('<div></div>');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<input type="color">';
    Object.defineProperty(shadow, 'elementFromPoint', { value: vi.fn(() => shadow.firstElementChild) });
    expect(() => browserClickPreflight(10, 20)).toThrow(/picker/);
  });
  it('refuses nonfinite and out-of-viewport points without a DOM lookup', () => {
    target();
    for (const [x, y] of [[NaN, 0], [Infinity, 0], [-1, 0], [0, -1], [innerWidth, 0], [0, innerHeight]]) {
      expect(() => browserClickPreflight(x, y)).toThrow(/outside/);
    }
    expect(document.elementFromPoint).not.toHaveBeenCalled();
  });
});
