// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SurfaceRef } from '../../src/shared/types';
import PaneWrapper from '../../src/renderer/components/SplitPane/PaneWrapper';
import NativePane from '../../src/renderer/components/NativeAgent/NativePane';
import { openNativeCodex } from '../../src/renderer/components/CodexNative/open-codex';
import { openNativePi } from '../../src/renderer/components/PiNative/open-pi';
import { useStore } from '../../src/renderer/store';
import { createLeaf } from '../../src/renderer/store/split-utils';

vi.mock('../../src/renderer/components/NativeAgent/NativePane', () => ({
  default: vi.fn(({ surface, visible }: { surface: SurfaceRef; visible: boolean }) =>
    createElement('textarea', { 'data-provider': surface.type, 'data-visible': String(visible) })),
}));
vi.mock('../../src/renderer/components/CodexNative/open-codex', () => ({ openNativeCodex: vi.fn() }));
vi.mock('../../src/renderer/components/PiNative/open-pi', () => ({ openNativePi: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
const noop = () => {};

function Pane() {
  const ws = useStore(s => s.workspaces[0]);
  if (ws.splitTree.type !== 'leaf') throw new Error('Expected leaf');
  return createElement(PaneWrapper, {
    workspaceId: ws.id, paneId: ws.splitTree.paneId, leaf: ws.splitTree, isFocused: true,
    surfaceDrag: null, onSurfaceDragStart: noop, onSurfaceDragEnd: noop,
    onSurfaceDragPreviewTarget: noop, onClearSurfaceDragPreview: noop, onSurfaceDragCommit: noop,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useStore.setState(useStore.getInitialState(), true);
  vi.stubGlobal('wmux', { system: { platform: 'darwin' } });
  const leaf = createLeaf(undefined, 'pi');
  leaf.surfaces.push({ ...createLeaf(undefined, 'codex').surfaces[0] });
  useStore.getState().createWorkspace({ splitTree: leaf });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  act(() => root.render(createElement(Pane)));
});
afterEach(() => {
  act(() => root.unmount()); host.remove();
  useStore.setState(useStore.getInitialState(), true);
  vi.unstubAllGlobals(); vi.clearAllMocks();
});

it('renders both providers through the shared pane without starting on mount or tab switches', () => {
  expect(NativePane).toHaveBeenCalled();
  expect([...host.querySelectorAll('textarea')].map(el => [el.dataset.provider, el.dataset.visible]))
    .toEqual([['pi', 'true'], ['codex', 'false']]);
  const ws = useStore.getState().workspaces[0];
  if (ws.splitTree.type !== 'leaf') throw new Error('Expected leaf');
  act(() => useStore.getState().selectSurface(ws.id, ws.splitTree.paneId, 1));
  expect([...host.querySelectorAll('textarea')].map(el => el.dataset.visible)).toEqual(['false', 'true']);
  expect(openNativePi).not.toHaveBeenCalled();
  expect(openNativeCodex).not.toHaveBeenCalled();
});

it('leaves find and copy-mode chords to both native documents', () => {
  const ws = useStore.getState().workspaces[0];
  if (ws.splitTree.type !== 'leaf') throw new Error('Expected leaf');
  act(() => useStore.setState({ shortcuts: { ...useStore.getState().shortcuts,
    find: { key: 'f', ctrl: true }, copyMode: { key: '[', ctrl: true, alt: true },
  } }));
  for (const index of [0, 1]) {
    act(() => useStore.getState().selectSurface(ws.id, ws.splitTree.paneId, index));
    for (const chord of [{ key: 'f', ctrlKey: true }, { key: '[', ctrlKey: true, altKey: true }]) {
      const event = new KeyboardEvent('keydown', { ...chord, bubbles: true, cancelable: true });
      act(() => document.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
    }
  }
});

it('calls only the explicit provider open action from the plus menu', () => {
  const ws = useStore.getState().workspaces[0];
  if (ws.splitTree.type !== 'leaf') throw new Error('Expected leaf');
  for (const label of ['Native Pi', 'Native Codex']) {
    act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
    const action = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(button => button.textContent?.trim() === label)!;
    act(() => action.click());
  }
  expect(openNativePi).toHaveBeenCalledExactlyOnceWith(ws.id, ws.splitTree.paneId);
  expect(openNativeCodex).toHaveBeenCalledExactlyOnceWith(ws.id, ws.splitTree.paneId);
});
