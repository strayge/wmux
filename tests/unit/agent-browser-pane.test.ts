// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BrowserPane, { resolveInputUrl, type BrowserPaneProps } from '../../src/renderer/components/Browser/BrowserPane';
import type { BrowserViewEvent, BrowserViewState } from '../../src/shared/browser-view';

const layout = vi.hoisted(() => ({ frame: null as string | null, use: vi.fn() }));
const store = vi.hoisted(() => ({ workspaces: [] as any[], updateWorkspaceMetadata: vi.fn() }));
vi.mock('../../src/renderer/components/Browser/use-browser-view-layout', () => ({
  useBrowserViewLayout: (...args: unknown[]) => { layout.use(...args); return layout.frame; },
}));
vi.mock('../../src/renderer/store', () => ({ useStore: { getState: () => store } }));
vi.mock('../../src/renderer/i18n', () => ({ useT: () => (_key: string, fallback: string) => fallback }));

let root: Root;
let container: HTMLDivElement;
const initialState: BrowserViewState = { guestId: 42, url: 'https://initial.test/', title: '', loading: false,
  canGoBack: true, canGoForward: true, history: null };
const mountView = vi.fn(async () => initialState);
const commandView = vi.fn(async () => {});
const showContextMenu = vi.fn(async (): Promise<any> => null);
const copyImage = vi.fn(async () => {});
const focusDevTools = vi.fn();
const unsubscribe = vi.fn();
const unsubscribeTabs = vi.fn();
let events: (id: string, slot: string, event: BrowserViewEvent) => void;
let openTab: (guestId: number, url: string) => void;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 0; });
  mountView.mockReset().mockResolvedValue(initialState);
  commandView.mockClear();
  showContextMenu.mockReset().mockResolvedValue(null);
  layout.use.mockClear();
  layout.frame = null;
  store.workspaces = [];
  store.updateWorkspaceMetadata.mockClear();
  window.wmux = { browser: { mountView, commandView, showContextMenu, copyImage, focusDevTools,
    onViewEvent: vi.fn((callback) => { events = callback; return unsubscribe; }),
    onOpenInNewTab: vi.fn((callback) => { openTab = callback; return unsubscribeTabs; }),
  }, system: { openExternal: vi.fn() }, clipboard: { writeText: vi.fn(async () => {}) } } as any;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as any).wmux;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const render = async (extra: Partial<BrowserPaneProps> = {}) => {
  await act(async () => root.render(createElement(BrowserPane, { surfaceId: 'surf-pane', initialUrl: initialState.url, ...extra })));
};
const emit = async (event: BrowserViewEvent, id = 'surf-pane', slot = mountView.mock.calls.at(-1)![1]) => {
  await act(async () => events(id, slot, event));
};
const state = async (patch: Partial<BrowserViewState>) => emit({ type: 'state', state: { ...initialState, ...patch } });
const click = async (label: string) => {
  const button = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
};
const commands = () => commandView.mock.calls.map((call) => call[2]);

describe('the native browser slot', () => {
  it('passes initial navigation and history to main and exposes only its mounted guest id', async () => {
    let resolve!: (state: BrowserViewState) => void;
    mountView.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const history = { entries: [{ url: 'https://a.test/', title: '' }, { url: initialState.url, title: '' }], index: 1 };
    await render({ initialHistory: history });
    expect(mountView).toHaveBeenCalledWith('surf-pane', expect.any(String), initialState.url, history);
    expect(container.querySelector('webview')).toBeNull();
    expect(container.querySelector('[data-browser-guest-id]')).toBeNull();
    expect(layout.use.mock.calls.at(-1)?.slice(1)).toEqual(['surf-pane', mountView.mock.calls[0][1], true, false]);
    await act(async () => resolve(initialState));
    expect(container.querySelector('[data-browser-guest-id="42"]')).not.toBeNull();
    expect(layout.use.mock.calls.at(-1)?.slice(1)).toEqual(['surf-pane', mountView.mock.calls[0][1], true, true]);
  });

  it('does not replace a newer event with the mount response snapshot', async () => {
    let resolve!: (state: BrowserViewState) => void;
    mountView.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await render();
    await state({ url: 'https://newer.test/' });
    await act(async () => resolve(initialState));
    expect(container.querySelector('input')?.value).toBe('https://newer.test/');
    expect(container.querySelector('[data-browser-guest-id="42"]')).not.toBeNull();
  });

  it('fails closed when main refuses the view', async () => {
    mountView.mockRejectedValueOnce(new Error('not authorized'));
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('isolated browser');
    expect(container.querySelector('[data-browser-guest-id]')).toBeNull();
  });

  it('remaps every stored occurrence on a profile conflict', async () => {
    const tree = { type: 'leaf', paneId: 'pane-a', activeSurfaceIndex: 0, surfaces: [{ id: 'surf-pane', type: 'browser' }] };
    store.workspaces = [{ id: 'ws-a', splitTree: tree, browserSurfaceId: 'surf-pane' }];
    mountView.mockRejectedValueOnce(new Error('browser_surface_conflict'));
    await render();
    const [id, patch] = store.updateWorkspaceMetadata.mock.calls[0];
    expect(id).toBe('ws-a');
    expect(patch.browserSurfaceId).not.toBe('surf-pane');
    expect(patch.splitTree.surfaces[0].id).toBe(patch.browserSurfaceId);
  });

  it('places the panel-only close action after the URL field', async () => {
    const onClosePanel = vi.fn();
    await render({ onClosePanel });
    expect(container.querySelector('.browser-address-bar__url + button')?.getAttribute('aria-label')).toBe('Close browser panel');
    await click('Close browser panel');
    expect(onClosePanel).toHaveBeenCalledOnce();
    await render();
    expect(container.querySelector('[aria-label="Close browser panel"]')).toBeNull();
  });

  it('routes refresh, navigation, loading controls and DevTools through the mounted view', async () => {
    await render();
    await click('Back');
    await click('Forward');
    await click('Reload');
    await act(async () => document.dispatchEvent(new CustomEvent('wmux:refresh-surface', { detail: { surfaceId: 'surf-pane' } })));
    await state({ loading: true });
    await click('Stop');
    await act(async () => window.dispatchEvent(new CustomEvent('wmux:browser-navigate', { detail: { surfaceId: 'surf-pane', url: 'new.test' } })));
    await click('DevTools');
    expect(commands()).toEqual([{ type: 'back' }, { type: 'forward' }, { type: 'reload' }, { type: 'reload' }, { type: 'stop' }, { type: 'navigate', url: 'https://new.test' }]);
    expect(commandView.mock.calls.every((call) => call[0] === 'surf-pane' && call[1] === mountView.mock.calls[0][1])).toBe(true);
    expect(focusDevTools).toHaveBeenCalledWith(42);
    expect(mountView).toHaveBeenCalledOnce();
  });

  it('ignores events from other surfaces and obsolete slots', async () => {
    const onUrlChange = vi.fn();
    await render({ onUrlChange });
    onUrlChange.mockClear();
    await emit({ type: 'state', state: { ...initialState, url: 'https://wrong.test/' } }, 'other');
    await emit({ type: 'state', state: { ...initialState, url: 'https://wrong.test/' } }, 'surf-pane', 'old-slot');
    expect(onUrlChange).not.toHaveBeenCalled();
    expect(container.querySelector('input')?.value).toBe(initialState.url);
  });

  it('propagates history supplied by main once per distinct stack without a second IPC', async () => {
    const onHistoryChange = vi.fn();
    await render({ onHistoryChange });
    const history = { entries: [{ url: initialState.url, title: 'Page' }, { url: 'https://next.test/', title: 'Next' }], index: 1 };
    await state({ history, url: 'https://next.test/' });
    await state({ history: structuredClone(history), url: 'https://next.test/', loading: true });
    expect(onHistoryChange).toHaveBeenCalledExactlyOnceWith(history);
  });

  it('keeps an address edit while main reports navigation until blur', async () => {
    await render();
    const input = container.querySelector('input')!;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'draft.test');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await state({ url: 'https://next.test/' });
    expect(input.value).toBe('draft.test');
    await act(async () => input.blur());
    expect(input.value).toBe('https://next.test/');
  });

  it('reports real guest focus but never focuses a view because a prop changed', async () => {
    const onActivate = vi.fn();
    await render({ focused: false, onActivate });
    expect(commands()).toEqual([]);
    await emit({ type: 'focus' });
    expect(onActivate).toHaveBeenCalledOnce();
    await render({ focused: true, onActivate });
    expect(commands()).toEqual([]);
    await render({ focused: false, onActivate });
    await render({ focused: false, onActivate });
    expect(commands()).toEqual([{ type: 'blur' }]);
  });

  it('keeps hover status in renderer chrome, outside the native body', async () => {
    await render();
    await emit({ type: 'hover', url: ' https://link.test/ ' });
    expect(container.querySelector('.browser-pane__chrome .browser-pane__link-status')?.textContent).toBe('https://link.test/');
    expect(container.querySelector('.browser-pane__body .browser-pane__link-status')).toBeNull();
    await state({ url: 'https://next.test/' });
    expect(container.querySelector('.browser-pane__link-status')).toBeNull();
  });

  it('renders the layout hook frame and hides native blank/background pages', async () => {
    layout.frame = 'data:image/png;base64,AAAA';
    await render();
    expect(container.querySelector<HTMLImageElement>('.browser-pane__frame')?.src).toBe(layout.frame);
    await render({ visible: false });
    expect(layout.use.mock.calls.at(-1)?.[3]).toBe(false);
    await state({ url: 'about:blank' });
    await render();
    expect(layout.use.mock.calls.at(-1)?.[3]).toBe(false);
    expect(container.querySelector('.browser-pane__blank')).not.toBeNull();
  });

  it('routes context actions to the slot and image copying to the actual guest', async () => {
    const onOpenInNewTab = vi.fn();
    await render({ onOpenInNewTab });
    showContextMenu.mockResolvedValueOnce('inspect').mockResolvedValueOnce('copyImage').mockResolvedValueOnce('openLinkInNewTab');
    const context: BrowserViewEvent = { type: 'context', params: { x: 10, y: 20, linkURL: 'https://link.test/' } };
    await emit(context);
    await emit(context);
    await emit(context);
    expect(commands()).toContainEqual({ type: 'inspect', x: 10, y: 20 });
    expect(copyImage).toHaveBeenCalledWith(42);
    expect(onOpenInNewTab).toHaveBeenCalledWith('https://link.test/');
  });

  it('ignores a context selection that arrives after its slot is released', async () => {
    let choose!: (action: string) => void;
    showContextMenu.mockImplementationOnce(() => new Promise((resolve) => { choose = resolve; }));
    await render();
    await emit({ type: 'context', params: { x: 10, y: 20 } });
    await act(async () => root.render(null));
    commandView.mockClear();
    await act(async () => choose('reload'));
    expect(commandView).not.toHaveBeenCalled();
  });

  it('opens native new-tab events in the background only for this guest', async () => {
    const onOpenInNewTab = vi.fn();
    await render({ onOpenInNewTab });
    await act(async () => {
      openTab(99, 'https://other.test/');
      openTab(42, 'javascript:void 0');
      openTab(42, 'https://link.test/');
    });
    expect(onOpenInNewTab).toHaveBeenCalledExactlyOnceWith('https://link.test/', { background: true });
  });

  it('releases immediately even with a pending mount and ignores its late result', async () => {
    let resolve!: (state: BrowserViewState) => void;
    mountView.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const onUrlChange = vi.fn();
    await render({ onUrlChange });
    const oldSlot = mountView.mock.calls[0][1];
    const oldEvents = events;
    await act(async () => root.render(null));
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(unsubscribeTabs).toHaveBeenCalledOnce();
    expect(commandView).toHaveBeenCalledWith('surf-pane', oldSlot, { type: 'release' });
    await act(async () => {
      resolve(initialState);
      oldEvents('surf-pane', oldSlot, { type: 'state', state: initialState });
    });
    expect(onUrlChange).not.toHaveBeenCalled();
  });

  it('uses a fresh slot across remounts while main retains the existing page', async () => {
    await render();
    const oldSlot = mountView.mock.calls[0][1];
    await act(async () => root.render(null));
    mountView.mockResolvedValueOnce({ ...initialState, title: 'Retained', url: 'https://retained.test/' });
    await render();
    expect(mountView.mock.calls[1][1]).not.toBe(oldSlot);
    expect(container.querySelector('input')?.value).toBe('https://retained.test/');
  });

  it('seeds a changed surface with its own initial navigation and history', async () => {
    await render();
    const history = { entries: [{ url: 'https://other.test/', title: '' }], index: 0 };
    await render({ surfaceId: 'surf-other', initialUrl: 'https://other.test/', initialHistory: history });
    expect(mountView).toHaveBeenLastCalledWith('surf-other', expect.any(String), 'https://other.test/', history);
    expect(commandView).toHaveBeenCalledWith('surf-pane', mountView.mock.calls[0][1], { type: 'release' });
  });

  it('gives StrictMode replay a separate slot from its released attachment', async () => {
    await act(async () => root.render(createElement(StrictMode, {}, createElement(BrowserPane, { surfaceId: 'surf-pane' }))));
    expect(mountView).toHaveBeenCalledTimes(2);
    expect(mountView.mock.calls[0][1]).not.toBe(mountView.mock.calls[1][1]);
    expect(commandView).toHaveBeenCalledWith('surf-pane', mountView.mock.calls[0][1], { type: 'release' });
    expect(container.querySelector('[data-browser-guest-id="42"]')).not.toBeNull();
  });
});

it('resolves address input consistently', () => {
  expect(resolveInputUrl('http://localhost:3000')).toBe('http://localhost:3000');
  expect(resolveInputUrl('example.com')).toBe('https://example.com');
  expect(resolveInputUrl('two words')).toBe('https://www.google.com/search?q=two%20words');
});
