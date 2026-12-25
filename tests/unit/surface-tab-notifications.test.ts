// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SurfaceId } from '../../src/shared/types';
import PaneWrapper from '../../src/renderer/components/SplitPane/PaneWrapper';
import { useBlockedAlert } from '../../src/renderer/hooks/useBlockedAlert';
import { useStore } from '../../src/renderer/store';
import { createLeaf } from '../../src/renderer/store/split-utils';

const active = 'surf-active' as SurfaceId;
const target = 'surf-background' as SurfaceId;
const flash = vi.fn();
const focusPane = vi.fn();
const noop = () => {};
let root: Root;
let host: HTMLDivElement;

function Tabs() {
  useBlockedAlert(useStore(s => s.notificationPrefs.taskbarFlash));
  const { id, splitTree: leaf } = useStore(s => s.workspaces[0]);
  if (leaf.type !== 'leaf') throw Error('Expected one pane');
  return createElement('div', { onClick: focusPane }, createElement(PaneWrapper, {
    workspaceId: id, paneId: leaf.paneId, leaf, isFocused: false, surfaceDrag: null,
    onSurfaceDragStart: noop, onSurfaceDragEnd: noop, onSurfaceDragPreviewTarget: noop,
    onClearSurfaceDragPreview: noop, onSurfaceDragCommit: noop,
  }));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('wmux', { window: { flash }, system: { platform: 'darwin' } });
  const leaf = createLeaf();
  leaf.surfaces = [{ id: active, type: 'terminal' }, { id: target, type: 'terminal' }];
  const workspaceId = useStore.getState().createWorkspace({ splitTree: leaf });
  for (const surfaceId of [active, target]) useStore.getState().addNotification({ workspaceId, surfaceId, text: 'Before' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(createElement(Tabs)));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(useStore.getInitialState(), true);
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks();
});

const tab = () => host.querySelectorAll<HTMLElement>('.surface-tab')[1];
const report = (surfaceId: SurfaceId, state: 'idle' | 'blocked') =>
  act(() => useStore.getState().setAgentState({ surfaceId, state }));

function toggle(label: string) {
  act(() => {
    tab().dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true }));
    tab().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  const action = Array.from(document.querySelectorAll<HTMLElement>('.ctx-menu [role="menuitem"]'))
    .find(item => item.textContent === label)!;
  expect(action.nextElementSibling?.textContent).toBe('Lock pane');
  act(() => action.click());
  expect(document.querySelector('.ctx-menu')).toBeNull();
}

it('mutes a background tab without selecting it, focusing the pane or suppressing a sibling', () => {
  toggle('Mute notifications');
  report(target, 'blocked');
  expect(flash).not.toHaveBeenCalled();
  expect(tab().getAttribute('aria-selected')).toBe('false');
  expect(useStore.getState().notifications.map(n => n.read)).toEqual([false, true]);
  expect(focusPane).not.toHaveBeenCalled();
  expect(tab().dataset.agentState).toBe('blocked');
  const icon = tab().querySelector<HTMLElement>('[role="img"][aria-label="Notifications muted"]')!;
  expect(icon.title).toBe('Notifications muted');
  expect(icon.tabIndex).toBe(-1);
  expect(host.querySelectorAll('.surface-tab__muted')).toHaveLength(1);
  report(active, 'blocked');
  expect(flash).toHaveBeenCalledExactlyOnceWith(true);
  report(active, 'idle');
  expect(flash).toHaveBeenLastCalledWith(false);
  const prefs = useStore.getState().notificationPrefs;
  act(() => useStore.setState({ notificationPrefs: { ...prefs, taskbarFlash: false } }));
  toggle('Unmute notifications');
  act(() => useStore.setState({ notificationPrefs: prefs }));
  expect(host.querySelector('.surface-tab__muted')).toBeNull();
  expect(flash).toHaveBeenCalledTimes(2);
  report(target, 'idle');
  report(target, 'blocked');
  expect(flash).toHaveBeenLastCalledWith(true);
  toggle('Mute notifications');
  expect(flash).toHaveBeenLastCalledWith(false);
});

it('keeps the expanded menu within the viewport using its measured size', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 260, 300));
  act(() => { tab().dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, clientX: window.innerWidth - 1, clientY: window.innerHeight - 1,
  })); });
  const menu = document.querySelector<HTMLElement>('.surface-tab-context-menu')!;
  expect(menu.style.top).toBe(`${window.innerHeight - 304}px`);
  expect(menu.style.left).toBe(`${window.innerWidth - 264}px`);
  act(() => {
    menu.dispatchEvent(new Event('scroll'));
    host.querySelector('.pane-wrapper__content')!.dispatchEvent(new Event('scroll'));
  });
  expect(document.querySelector('.ctx-menu')).toBe(menu);
});
