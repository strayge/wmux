// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PaneId } from '../../src/shared/types';
import type { GuestKey } from '../../src/shared/guest-key';
import { useKeyboardShortcuts } from '../../src/renderer/hooks/useKeyboardShortcuts';
import { useStore } from '../../src/renderer/store';
import { createLeaf, findLeaf, getAllPaneIds } from '../../src/renderer/store/split-utils';
import { DEFAULT_SHORTCUTS, DEFAULT_KEYBOARD_PREFS, defaultShortcutsForPlatform } from '../../src/renderer/store/settings-slice';
import ShortcutRecorder from '../../src/renderer/components/Settings/ShortcutRecorder';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Issue #357: a reset that keeps the alternate screen arms a second press to
 * force it. Holding the chord makes Windows auto-repeat the keydown well inside
 * that window, so a held Ctrl+Shift+R used to force a LIVE program off its
 * screen — #347 again. A repeat is not a second press.
 */
function Probe({ paneId }: { paneId: PaneId }) {
  useKeyboardShortcuts(paneId);
  return null;
}

let root: Root;
let host: HTMLDivElement;
let resets: string[];
const onReset = (e: Event) => { resets.push((e as CustomEvent<{ surfaceId: string }>).detail.surfaceId); };

function pressReset(repeat: boolean): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, repeat, bubbles: true, cancelable: true,
  });
  act(() => { document.body.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  resets = [];
  document.addEventListener('wmux:reset-terminal', onReset);
  useStore.setState({ language: 'en', workspaces: [], activeWorkspaceId: null,
    shortcuts: { ...DEFAULT_SHORTCUTS }, keyboardPrefs: { ...DEFAULT_KEYBOARD_PREFS } });
  const leaf = createLeaf();
  useStore.getState().createWorkspace({ title: 'ws', shell: 'pwsh', splitTree: leaf });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(createElement(Probe, { paneId: leaf.paneId })));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.removeEventListener('wmux:reset-terminal', onReset);
});

describe('Mac app shortcuts and editable focus', () => {
  let guestKey: (id: number, key: GuestKey) => void;
  beforeEach(() => {
    Object.defineProperty(window, 'wmux', { configurable: true, value: {
      system: { platform: 'darwin' },
      browser: { onGuestKey: (callback: typeof guestKey) => { guestKey = callback; return () => {}; } },
    } });
    act(() => useStore.setState({
      shortcuts: defaultShortcutsForPlatform('darwin'),
      keyboardPrefs: { workspaceIndexModifiers: 'meta', surfaceIndexModifiers: 'meta-alt' },
    }));
  });
  afterEach(() => { Reflect.deleteProperty(window, 'wmux'); });

  function command(target: HTMLElement, key: string, extra: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true, ...extra });
    act(() => { target.dispatchEvent(event); });
    return event;
  }

  it('records Command distinctly without swallowing native Quit during capture', () => {
    act(() => root.render(createElement(ShortcutRecorder, {
      action: 'splitRight', binding: useStore.getState().shortcuts.splitRight,
    })));
    const button = host.querySelector<HTMLButtonElement>('.shortcut-recorder__btn')!;
    expect(button.textContent).toBe('Cmd+D');
    act(() => button.click());
    expect(command(button, 'q').defaultPrevented).toBe(false);
    expect(useStore.getState().shortcuts.splitRight).toEqual({ key: 'd', meta: true });
    expect(command(button, 'Y', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(useStore.getState().shortcuts.splitRight).toEqual({ key: 'Y', meta: true, shift: true });
  });

  it('splits exactly once and leaves terminal Control+D untouched', () => {
    const terminal = document.createElement('div');
    terminal.className = 'xterm';
    host.append(terminal);
    expect(command(terminal, 'd', { metaKey: false, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(getAllPaneIds(useStore.getState().workspaces[0].splitTree)).toHaveLength(1);
    expect(command(terminal, 'd').defaultPrevented).toBe(true);
    expect(getAllPaneIds(useStore.getState().workspaces[0].splitTree)).toHaveLength(2);
  });

  it('opens a tab and workspace, then closes that workspace from an editable field', () => {
    const input = document.createElement('input');
    host.append(input);
    expect(command(input, 't').defaultPrevented).toBe(true);
    const tree = useStore.getState().workspaces[0].splitTree;
    expect(tree.type === 'leaf' && tree.surfaces.length).toBe(2);
    expect(command(input, 'n').defaultPrevented).toBe(true);
    expect(useStore.getState().workspaces).toHaveLength(2);
    expect(command(input, 'W', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(useStore.getState().workspaces).toHaveLength(1);
  });

  it('shares index dispatch between desktop and guest without also running a matching action', () => {
    const ws = useStore.getState().workspaces[0];
    const paneId = getAllPaneIds(ws.splitTree)[0];
    act(() => {
      useStore.getState().addSurface(ws.id, paneId, 'terminal');
      useStore.getState().addSurface(ws.id, paneId, 'terminal');
      useStore.getState().setShortcut('splitRight', { key: '1', meta: true, alt: true });
    });
    const pane = document.createElement('div');
    pane.dataset.paneId = paneId;
    const guest = document.createElement('webview');
    Object.assign(guest, { getWebContentsId: () => 42 });
    pane.append(guest);
    host.append(pane);
    const leaf = () => findLeaf(useStore.getState().workspaces[0].splitTree, paneId)!;
    expect(command(pane, '1', { altKey: true }).defaultPrevented).toBe(true);
    expect(leaf().activeSurfaceIndex).toBe(0);
    act(() => guestKey(42, {
      key: '2', code: 'Digit2', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, repeat: false,
    }));
    expect(leaf().activeSurfaceIndex).toBe(1);
    act(() => guestKey(42, {
      key: '1', code: 'Digit1', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, repeat: false,
    }));
    expect(leaf().activeSurfaceIndex).toBe(0);
    expect(getAllPaneIds(useStore.getState().workspaces[0].splitTree)).toHaveLength(1);
  });

  it('closes one active surface from an input, not another on auto-repeat', () => {
    const ws = useStore.getState().workspaces[0];
    const paneId = getAllPaneIds(ws.splitTree)[0];
    act(() => {
      useStore.getState().addSurface(ws.id, paneId, 'terminal');
      useStore.getState().addSurface(ws.id, paneId, 'terminal');
    });
    const input = document.createElement('input');
    host.append(input);
    const count = () => findLeaf(useStore.getState().workspaces[0].splitTree, paneId)!.surfaces.length;
    expect(count()).toBe(3);
    expect(command(input, 'w').defaultPrevented).toBe(true);
    expect(count()).toBe(2);
    expect(command(input, 'w', { repeat: true }).defaultPrevented).toBe(true);
    expect(count()).toBe(2);
    for (const key of ['a', 'c', 'v', 'q', 'f']) expect(command(input, key).defaultPrevented).toBe(false);
  });
});

describe('Reset terminal state shortcut and key auto-repeat (issue #357)', () => {
  it('a fresh press resets the focused terminal', () => {
    const tree = useStore.getState().workspaces[0].splitTree;
    pressReset(false);
    expect(tree.type).toBe('leaf');
    expect(resets).toEqual(tree.type === 'leaf' ? [tree.surfaces[0].id] : []);
  });

  it('auto-repeat keydowns from a held chord do not reset again', () => {
    pressReset(false);
    pressReset(true);
    pressReset(true);
    expect(resets).toHaveLength(1);
  });

  it('a repeat is still claimed, so the chord never reaches anything else', () => {
    expect(pressReset(true).defaultPrevented).toBe(true);
  });

  it('releasing and pressing again is a second press', () => {
    pressReset(false);
    pressReset(true);
    pressReset(false);
    expect(resets).toHaveLength(2);
  });
});
