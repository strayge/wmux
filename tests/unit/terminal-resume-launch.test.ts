// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { surfaceTerminalRegistry, useTerminal } from '../../src/renderer/hooks/useTerminal';
import TerminalPane from '../../src/renderer/components/Terminal/TerminalPane';
import { useStore } from '../../src/renderer/store';
import { createLeaf } from '../../src/renderer/store/split-utils';
import { DEFAULT_WORKSPACE_PREFS } from '../../src/renderer/store/settings-slice';
import { hasResumed, resetResumedSurfaces } from '../../src/renderer/hooks/claude-resume-command';
import type { SurfaceRef, WorkspaceId } from '../../src/shared/types';

vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {
  activate() {}
  dispose() {}
  fit() {}
  proposeDimensions() { return { cols: 80, rows: 24 }; }
} }));
vi.mock('@xterm/addon-image', () => ({ ImageAddon: class { activate() {} dispose() {} } }));
vi.mock('../../src/renderer/utils/terminal-renderer', () => ({
  attachVisibleRenderer: () => ({ kind: 'dom', dispose() {} }),
  rebuildVisibleRenderer: () => ({ kind: 'dom', dispose() {} }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const OLD_ID = '11111111-2222-4333-8444-555555555555';
const NEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let root: Root;
let host: HTMLDivElement;
let target: SurfaceRef;
let workspaceId: WorkspaceId;
let resolveHas: (exists: boolean) => void;
let has: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;

function Probe() {
  const { terminalRef } = useTerminal({ surfaceId: target.id, visible: false, startupCommands: ['echo setup'] });
  return createElement('div', { ref: terminalRef });
}

async function settle() {
  await act(async () => { await Promise.resolve(); });
}

function replaceTarget(fields: Partial<SurfaceRef> | null) {
  useStore.setState(state => ({ workspaces: state.workspaces.map(workspace => workspace.id !== workspaceId ? workspace : {
    ...workspace,
    splitTree: { ...createLeaf(), surfaces: fields ? [{ ...target, ...fields }] : [] },
  }) }));
}

beforeEach(() => {
  resetResumedSurfaces();
  vi.spyOn(Terminal.prototype, 'open').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const lookup = new Promise<boolean>(resolve => { resolveHas = resolve; });
  has = vi.fn(() => lookup);
  create = vi.fn(async () => ({ id: target.id, shell: 'pwsh.exe', launchShell: 'pwsh.exe', reused: false }));
  window.wmux = { system: { platform: 'win32' }, pty: { has, create,
    onData: vi.fn(() => () => {}), onExit: vi.fn(() => () => {}), resize: vi.fn(), kill: vi.fn(), write: vi.fn(),
  } };
  useStore.setState({ workspaces: [], activeWorkspaceId: null,
    workspacePrefs: { ...DEFAULT_WORKSPACE_PREFS, restoreClaudeSessions: true },
  });
  const leaf = createLeaf();
  target = { ...leaf.surfaces[0], claudeSessionId: OLD_ID };
  leaf.surfaces = [target];
  workspaceId = useStore.getState().createWorkspace({ title: 'target', splitTree: leaf });
  const other = createLeaf();
  other.surfaces[0].claudeSessionId = 'other-session-id';
  useStore.getState().createWorkspace({ title: 'active other workspace', splitTree: other });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, 'wmux');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('silences foreground bells and shows late upload failures only in the muted tab', async () => {
  const fire = vi.fn();
  const paste = vi.spyOn(Terminal.prototype, 'paste').mockImplementation(() => {});
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  Object.assign(window.wmux, {
    notification: { fire },
    remote: { resolvePaste: async () => ({ text: null, failure: { destination: 'host', detail: 'Permission denied' } }) },
  });
  const render = (visible: boolean) => act(() => root.render(createElement(TerminalPane, { surfaceId: target.id, visible })));
  render(false);
  resolveHas(false);
  await settle();
  const triggerPaste = () => document.dispatchEvent(new CustomEvent('wmux:paste-terminal', { detail: { surfaceId: target.id } }));
  const status = host.querySelector('.upload-notice[role="status"]')!;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    triggerPaste();
    act(() => replaceTarget({ notificationsMuted: true }));
    await settle();
    expect(paste).not.toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(6000));
    expect(status.textContent).toBe('');
    render(true);
    expect(status.textContent).toBe('Upload to host failed: Permission denied');
    act(() => vi.advanceTimersByTime(6000));
    expect(status.textContent).toBe('');
  } finally { vi.useRealTimers(); }
  const terminal = surfaceTerminalRegistry.get(target.id)!;
  const bell = () => new Promise<void>(resolve => terminal.write('\x07', resolve));
  await bell();
  expect(host.querySelector('.terminal-pane__container--bell')).toBeNull();
  act(() => replaceTarget({}));
  triggerPaste();
  await settle();
  expect(fire).toHaveBeenCalledOnce();
  await bell();
  expect(host.querySelector('.terminal-pane__container--bell')).not.toBeNull();
});

describe('terminal resume at the create boundary', () => {
  it('uses the exact surface’s fresh handle after async lookup, not stale React props or the active workspace', async () => {
    act(() => root.render(createElement(Probe)));
    expect(has).toHaveBeenCalledWith(target.id);
    expect(create).not.toHaveBeenCalled();
    act(() => replaceTarget({ claudeSessionId: NEW_ID }));
    resolveHas(false);
    await settle();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ surfaceId: target.id,
      startupCommands: ['echo setup', `claude --resume ${NEW_ID}`],
    }));
  });

  it('reads the restore preference at creation after an async lookup', async () => {
    act(() => root.render(createElement(Probe)));
    act(() => useStore.setState(state => ({ workspacePrefs: { ...state.workspacePrefs, restoreClaudeSessions: false } })));
    resolveHas(false);
    await settle();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ startupCommands: ['echo setup'] }));
    expect(hasResumed(target.id)).toBe(false);
  });

  it.each([null, { type: 'browser' }, { type: 'pi' }] as const)('creates no PTY and runs no startup fallback after the target becomes %j', async replacement => {
    act(() => root.render(createElement(Probe)));
    act(() => replaceTarget(replacement));
    resolveHas(false);
    await settle();
    expect(create).not.toHaveBeenCalled();
    expect(hasResumed(target.id)).toBe(false);
  });

  it('does not resume or spend the guard when reattaching a live PTY', async () => {
    act(() => root.render(createElement(Probe)));
    resolveHas(true);
    await settle();
    expect(create).not.toHaveBeenCalled();
    expect(hasResumed(target.id)).toBe(false);
  });

  it('does not resume on an uncertain creation without a PTY existence bridge', async () => {
    Reflect.deleteProperty(window.wmux.pty, 'has');
    act(() => root.render(createElement(Probe)));
    await settle();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ startupCommands: ['echo setup'] }));
    expect(hasResumed(target.id)).toBe(false);
  });
});
