// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PaneId } from '../../src/shared/types';
import CommandPalette from '../../src/renderer/components/CommandPalette/CommandPalette';
import { useKeyboardShortcuts } from '../../src/renderer/hooks/useKeyboardShortcuts';
import { useStore } from '../../src/renderer/store';
import { createLeaf, findLeaf } from '../../src/renderer/store/split-utils';
import { openNativeCodex } from '../../src/renderer/components/CodexNative/open-codex';

vi.mock('../../src/renderer/components/CodexNative/open-codex', () => ({ openNativeCodex: vi.fn(() => 'surf-codex') }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
const close = vi.fn();
const focus = vi.fn();
const explorer = vi.fn();

function Palette({ pane }: { pane: PaneId }) {
  const handlers = useKeyboardShortcuts(pane, undefined, undefined, undefined, focus, undefined, explorer);
  return createElement(CommandPalette, { focusedPaneId: pane, handlers, onClose: close });
}

function mount(leaf = createLeaf()) {
  leaf.surfaces[0].launchShell = 'wsl.exe -d Ubuntu';
  useStore.getState().createWorkspace({ title: 'project', splitTree: leaf });
  act(() => root.render(createElement(Palette, { pane: leaf.paneId })));
}

const items = (label: string) => [...host.querySelectorAll('.command-palette__item')]
  .filter(el => el.querySelector('.command-palette__item-label')?.textContent === label);
function press(key: string) {
  act(() => { host.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  useStore.setState({ language: 'en', workspaces: [], activeWorkspaceId: null, shortcuts: useStore.getInitialState().shortcuts });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

it.each([
  ['Split right', 'horizontal', 'terminal'], ['Split down', 'vertical', 'terminal'],
  ['Split browser right', 'horizontal', 'browser'], ['Split browser down', 'vertical', 'browser'],
])('%s creates and focuses exactly one new pane', (label, direction, type) => {
  mount();
  act(() => { items(label)[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  expect(close).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledOnce();
  const tree = useStore.getState().workspaces[0].splitTree;
  expect(tree).toMatchObject({ type: 'branch', direction });
  const created = findLeaf(tree, focus.mock.calls[0][0])!.surfaces[0];
  expect(created.type).toBe(type);
  expect(created.shell).toBe(type === 'terminal' ? 'wsl.exe -d Ubuntu' : undefined);
});

it('keeps the selected row visible beyond ten results and invokes the one Explorer action', () => {
  mount();
  const [toggle] = items('Toggle file explorer');
  expect(items('Toggle file explorer')).toHaveLength(1);
  const index = [...host.querySelectorAll('.command-palette__item')].indexOf(toggle);
  expect(index).toBeGreaterThan(10);
  for (let i = 0; i < index; i++) press('ArrowDown');
  expect(host.querySelector('.command-palette__item--selected')).toBe(toggle);
  press('Enter');
  expect(explorer).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('omits placeholder commands and actions that cannot apply to the focused pane', () => {
  const leaf = createLeaf();
  leaf.sizeLocked = true;
  leaf.locked = true;
  leaf.surfaces[0].type = 'pi';
  mount(leaf);
  for (const label of ['Split right', 'Split browser down', 'New Native Pi', 'New Native Codex', 'Reset terminal state',
    'Clear terminal buffer', 'Toggle markdown source view', 'Monokai', 'Command palette']) {
    expect(items(label), label).toHaveLength(0);
  }
  expect(items('New surface (tab)')).toHaveLength(1);
});

it('offers unassigned Native Codex next to Native Pi and opens only on explicit selection', () => {
  const leaf = createLeaf();
  mount(leaf);
  expect(openNativeCodex).not.toHaveBeenCalled();
  expect(items('New Native Pi')).toHaveLength(1);
  expect(items('New Native Codex')).toHaveLength(1);
  expect(useStore.getState().shortcuts.newNativeCodex.key).toBe('');
  act(() => items('New Native Codex')[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  expect(openNativeCodex).toHaveBeenCalledExactlyOnceWith(useStore.getState().activeWorkspaceId, leaf.paneId);
  expect(close).toHaveBeenCalledOnce();
});

it('routes the Native Codex shortcut to an unlocked pane and ignores key repeat', () => {
  const focused = createLeaf();
  focused.locked = true;
  mount(focused);
  const other = createLeaf();
  const state = useStore.getState();
  act(() => {
    state.updateSplitTree(state.activeWorkspaceId!, {
      type: 'branch', direction: 'horizontal', ratio: 0.5, children: [focused, other],
    });
    useStore.setState({ shortcuts: { ...state.shortcuts, newNativeCodex: { key: 'F10', ctrl: true, alt: true } } });
  });
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', ctrlKey: true, altKey: true, repeat: true, bubbles: true, cancelable: true }));
  });
  expect(openNativeCodex).toHaveBeenCalledExactlyOnceWith(state.activeWorkspaceId, other.paneId);
  expect(focus).toHaveBeenCalledExactlyOnceWith(other.paneId);
});

it('hides terminal-only and refresh commands for Native Codex', () => {
  const leaf = createLeaf(undefined, 'codex');
  mount(leaf);
  for (const label of ['Refresh focused surface', 'Reset terminal state', 'Clear terminal buffer', 'Paste']) {
    expect(items(label), label).toHaveLength(0);
  }
});

it('keeps explicit alternate-screen recovery separate from the ordinary reset', () => {
  mount();
  const reset = vi.fn();
  document.addEventListener('wmux:reset-terminal', reset);
  try {
    for (const label of ['Reset terminal state', 'Reset terminal state (leave alternate screen)']) {
      act(() => { items(label)[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    }
    expect(reset.mock.calls.map(([e]) => e.detail.leaveAlternateScreen)).toEqual([false, true]);
  } finally { document.removeEventListener('wmux:reset-terminal', reset); }
});
