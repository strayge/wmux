// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BrowserPane, { resolveInputUrl, webviewHiding, KEEP_RENDERING_STYLE } from '../../src/renderer/components/Browser/BrowserPane';

let root: Root;
let container: HTMLDivElement;
const loadURL = vi.fn(async () => {});
const reload = vi.fn();
const back = vi.fn();
const forward = vi.fn();
const stop = vi.fn();
const api = { loadURL, reload, goBack: back, goForward: forward, stop,
  canGoBack: () => true, canGoForward: () => true, getURL: () => 'https://next.test/' };
const prepareProfile = vi.fn(async () => 'wmux-browser-test');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 0; });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  Object.assign(HTMLElement.prototype, api);
  prepareProfile.mockReset().mockResolvedValue('wmux-browser-test');
  window.wmux = { browser: { prepareProfile } } as any;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const key of Object.keys(api)) delete (HTMLElement.prototype as any)[key];
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const render = async (extra = {}) => {
  await act(async () => { root.render(createElement(BrowserPane, { surfaceId: 'surf-pane', initialUrl: 'https://initial.test/', ...extra })); });
};
const fire = async (type: string, fields = {}) => {
  await act(async () => container.querySelector('webview')!.dispatchEvent(Object.assign(new Event(type), fields)));
};
const click = async (label: string) => {
  const button = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
};

describe('the compact web browser', () => {
  it('creates no guest before main grants its profile, including saved history', async () => {
    let grant!: (partition: string) => void;
    prepareProfile.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
    await render({ initialHistory: { entries: [{ url: 'https://a.test/', title: '' }, { url: 'https://initial.test/', title: '' }], index: 1 } });
    expect(container.querySelector('webview')).toBeNull();
    await act(async () => grant('isolated-memory'));
    expect(container.querySelector('webview')?.getAttribute('partition')).toBe('isolated-memory');
    expect(container.querySelector('webview')?.getAttribute('src')).not.toBe('https://initial.test/');
    expect(container.querySelector('[aria-label="Browser engine"]')).toBeNull();
  });

  it('fails closed when profile preparation rejects', async () => {
    prepareProfile.mockRejectedValueOnce(new Error('not authorized'));
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('isolated browser');
    expect(container.querySelector('webview')).toBeNull();
  });

  it('keeps refresh, navigation and loading controls on the guest', async () => {
    await render();
    await fire('did-navigate', { url: 'https://next.test/' });
    await click('Back');
    await click('Forward');
    await click('Reload');
    await act(async () => document.dispatchEvent(new CustomEvent('wmux:refresh-surface', { detail: { surfaceId: 'surf-pane' } })));
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledTimes(2);
    await fire('did-start-loading');
    await click('Stop');
    expect(stop).toHaveBeenCalledOnce();
    await act(async () => window.dispatchEvent(new CustomEvent('wmux:browser-navigate', { detail: { surfaceId: 'surf-pane', url: 'new.test' } })));
    expect(loadURL).toHaveBeenCalledExactlyOnceWith('https://new.test');
    expect(container.querySelector('webview')?.getAttribute('src')).toBe('https://initial.test/');
  });

  it('keeps an address edit while the page reports navigation until blur', async () => {
    await render();
    const input = container.querySelector('input')!;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'draft.test');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await fire('did-navigate', { url: 'https://next.test/' });
    expect(input.value).toBe('draft.test');
    await act(async () => input.blur());
    expect(input.value).toBe('https://next.test/');
  });
});

it('resolves address input consistently', () => {
  expect(resolveInputUrl('http://localhost:3000')).toBe('http://localhost:3000');
  expect(resolveInputUrl('example.com')).toBe('https://example.com');
  expect(resolveInputUrl('two words')).toBe('https://www.google.com/search?q=two%20words');
});

it('hides blank pages and keeps leased background guests painted but unfocusable', () => {
  expect(webviewHiding({ isBlank: true, visible: true, keepRendering: true })).toEqual({ style: { visibility: 'hidden' } });
  expect(webviewHiding({ isBlank: false, visible: false, keepRendering: true })).toEqual({ style: KEEP_RENDERING_STYLE, tabIndex: -1 });
  expect(webviewHiding({ isBlank: false, visible: false, keepRendering: false })).toEqual({});
});
