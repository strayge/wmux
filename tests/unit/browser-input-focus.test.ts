// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBrowserInputFocusGuard } from '../../src/preload/browser-input-focus';

installBrowserInputFocusGuard();
const check = () => (globalThis as any).__wmuxBrowserInputFocusGuard();
afterEach(() => { window.dispatchEvent(new CompositionEvent('compositionend')); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('isolated host composition admission', () => {
  it('works without guest DOM and never queries it, moves focus or touches a draft selection', () => {
    const draft = document.createElement('textarea');
    draft.value = 'unfinished draft';
    document.body.append(draft);
    draft.focus();
    draft.setSelectionRange(2, 8, 'backward');
    const query = vi.spyOn(document, 'querySelectorAll');
    const epoch = check();
    expect(typeof epoch).toBe('string');
    expect(check()).toBe(epoch);
    expect(query).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(draft);
    expect([draft.selectionStart, draft.selectionEnd, draft.selectionDirection]).toEqual([2, 8, 'backward']);
    expect(draft.value).toBe('unfinished draft');
  });
  it('refuses active composition and invalidates admission even after composition ends', () => {
    const epoch = check();
    window.dispatchEvent(new CompositionEvent('compositionstart'));
    expect(check()).toBeNull();
    window.dispatchEvent(new CompositionEvent('compositionend'));
    expect(typeof check()).toBe('string');
    expect(check()).not.toBe(epoch);
  });
});
