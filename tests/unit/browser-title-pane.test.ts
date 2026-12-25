// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { create } from 'zustand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneId, SplitNode, SurfaceId, SurfaceRef } from '../../src/shared/types';
import BrowserPane from '../../src/renderer/components/Browser/BrowserPane';
import type { BrowserViewEvent, BrowserViewState } from '../../src/shared/browser-view';
import SplitPreviewOverlay from '../../src/renderer/components/SplitPane/SplitPreviewOverlay';
import SurfaceTabBar from '../../src/renderer/components/SplitPane/SurfaceTabBar';

const store = create(() => ({
  agentPreferences: { automaticStatus: false, piStatus: false, piInstructions: false, claudeStatus: false },
  activeWorkspaceId: 'ws-1', agentMeta: new Map(), agentStates: {}, agentDetections: {}, agentIdentities: {}, surfaceProgress: {},
  oscTitles: { 'surf-b': { title: 'osc must not reach a browser tab', at: 1 } },
  browserTitles: { 'surf-b': { title: 'Page Title', at: 1 } }, terminalPrefs: { oscTitleTabs: true },
  sidebarPrefs: { activeTabIndicator: 'leftRail' }, appearancePrefs: { uiMode: 'classic' },
  shortcuts: { newSurface: { key: 't', ctrl: true }, splitRight: { key: 'd', ctrl: true }, closeSurfaceOrPane: { key: 'w', ctrl: true } },
  renameSurface: vi.fn(), savedLayouts: [], saveCurrentLayoutAsPreset: vi.fn(),
}));
vi.mock('../../src/renderer/store', () => ({ get useStore() { return store; } }));
vi.mock('../../src/renderer/i18n', () => ({ useT: () => (_key: string, fallback: string) => fallback }));
vi.mock('../../src/renderer/components/Browser/use-browser-view-layout', () => ({ useBrowserViewLayout: () => null }));
const PAGE = 'http://127.0.0.1:5208/a';
const initialState: BrowserViewState = { guestId: 7, url: PAGE, title: '', loading: false,
  canGoBack: false, canGoForward: false, history: null };
let events: (id: string, slot: string, event: BrowserViewEvent) => void;
let slot: string;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.wmux = { browser: {
    mountView: vi.fn(async (_id: string, ownSlot: string) => { slot = ownSlot; return initialState; }),
    commandView: vi.fn(async () => {}),
    onViewEvent: vi.fn((callback) => { events = callback; return () => {}; }),
    onOpenInNewTab: vi.fn(() => () => {}),
  } } as any;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { wmux?: unknown }).wmux;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
type PaneProps = React.ComponentProps<typeof BrowserPane>;
async function renderPane(props: Partial<PaneProps> = {}) {
  const onTitleChange = vi.fn();
  await act(async () => root.render(React.createElement(BrowserPane, { surfaceId: 'surf-b', initialUrl: PAGE, onTitleChange, ...props })));
  return onTitleChange;
}
function report(patch: Partial<BrowserViewState>): void {
  act(() => events('surf-b', slot, { type: 'state', state: { ...initialState, ...patch } }));
}

describe('BrowserPane reports the page title', () => {
  it('publishes the mounted title and each distinct title main supplies', async () => {
    const title = await renderPane();
    report({ title: 'Page A' });
    report({ title: 'Page A', loading: true });
    report({ title: 'Page A, later' });
    expect(title.mock.calls).toEqual([[''], ['Page A'], ['Page A, later']]);
  });
  it('clears a previous title when main reports an untitled new document', async () => {
    const onUrlChange = vi.fn();
    const title = await renderPane({ onUrlChange });
    report({ title: 'Page A' });
    title.mockClear();
    onUrlChange.mockClear();
    report({ url: 'http://127.0.0.1:5208/b', title: '' });
    expect(title).toHaveBeenCalledExactlyOnceWith('');
    expect(onUrlChange).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:5208/b');
  });
  it('keeps an unchanged title while main reports in-page navigation', async () => {
    const onUrlChange = vi.fn();
    const title = await renderPane({ onUrlChange });
    report({ title: 'Page A' });
    title.mockClear();
    onUrlChange.mockClear();
    report({ title: 'Page A', url: `${PAGE}#x` });
    expect(title).not.toHaveBeenCalled();
    expect(onUrlChange).toHaveBeenCalledExactlyOnceWith(`${PAGE}#x`);
  });
  it('uses the latest callback without remounting the guest', async () => {
    const title = await renderPane();
    const next = await renderPane();
    title.mockClear();
    report({ title: 'Updated' });
    expect(title).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledExactlyOnceWith('Updated');
    expect(window.wmux.browser.mountView).toHaveBeenCalledOnce();
  });
  it('works without a title listener, as the side panel mounts it', async () => {
    await renderPane({ onTitleChange: undefined });
    report({ title: 'Page A' });
    report({ url: `${PAGE}#x` });
  });
});

describe('the labels read the stored title', () => {
  const browserTab: SurfaceRef = { id: 'surf-b' as SurfaceId, type: 'browser', url: PAGE };
  const paneId = 'pane-1' as PaneId;
  it('in the tab bar', () => {
    act(() => root.render(React.createElement(SurfaceTabBar, { paneId, surfaces: [browserTab], activeSurfaceIndex: 0,
      onNew: vi.fn(), onSelect: vi.fn(), onClose: vi.fn(), onNewTyped: vi.fn(), onSplitRight: vi.fn(), onClosePane: vi.fn() })));
    expect(container.querySelector('.surface-tab__label')?.textContent).toBe('Page Title');
  });
  it('in the split-drag preview', () => {
    const tree: SplitNode = { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [browserTab] };
    act(() => root.render(React.createElement(SplitPreviewOverlay, { tree, destinationPaneId: paneId, draggedSurfaceId: browserTab.id })));
    expect(container.querySelector('.split-preview-pane__tab')?.textContent).toBe('Page Title');
  });
});
