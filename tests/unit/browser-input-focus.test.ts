// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBrowserInputFocusGuard } from '../../src/preload/browser-input-focus';

installBrowserInputFocusGuard();
const check = () => (globalThis as any).__wmuxBrowserInputFocusGuard('test-partition');
afterEach(() => { window.dispatchEvent(new CompositionEvent('compositionend')); document.body.replaceChildren(); });
function page() {
  const element = document.createElement('webview');
  element.tabIndex = 0;
  element.setAttribute('partition', 'test-partition');
  document.body.append(element);
  return element;
}

describe('isolated host input admission', () => {
  it('neither moves focus nor touches a draft selection', () => {
    const draft = document.createElement('textarea');
    draft.value = 'unfinished draft';
    document.body.append(draft);
    draft.focus();
    draft.setSelectionRange(2, 8, 'backward');
    const view = page();
    const activate = vi.fn();
    view.addEventListener('focus', activate);
    const epoch = check();
    expect(typeof epoch).toBe('string');
    expect(check()).toBe(epoch);
    expect(document.activeElement).toBe(draft);
    expect([draft.selectionStart, draft.selectionEnd, draft.selectionDirection]).toEqual([2, 8, 'backward']);
    expect(draft.value).toBe('unfinished draft');
    expect(activate).not.toHaveBeenCalled();
    view.focus();
    expect(check()).toBe(epoch);
    expect(document.activeElement).toBe(view);
  });
  it('refuses missing or duplicate guests, active composition, and even a completed intervening composition', () => {
    expect(check()).toBeNull();
    const view = page();
    const epoch = check();
    window.dispatchEvent(new CompositionEvent('compositionstart'));
    expect(check()).toBeNull();
    window.dispatchEvent(new CompositionEvent('compositionend'));
    expect(check()).not.toBe(epoch);
    page();
    expect(check()).toBeNull();
    view.remove();
    expect(typeof check()).toBe('string');
  });
});
