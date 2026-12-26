import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import type { PaneId, SplitNode, SurfaceId, WorkspaceId, WorkspaceInfo } from '../../src/shared/types';

vi.mock('../../src/renderer/hooks/useTerminal', () => ({
  surfaceTerminalRegistry: new Map(),
  showPaneNotice: () => {},
}));
const electron = vi.hoisted(() => ({ windows: [] as any[] }));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => electron.windows, getFocusedWindow: () => electron.windows[0] ?? null },
}));

import { useStore } from '../../src/renderer/store';
import { initPipeBridge } from '../../src/renderer/pipe-bridge';
import { handleBridgeV2 } from '../../src/main/v2-bridge';
import { recordTopology, resetTopologyMirrors } from '../../src/main/topology-mirror';
import { projectTopology } from '../../src/shared/topology';

const leaf = (paneId: string, surfaceId: string): SplitNode => ({
  type: 'leaf', paneId: paneId as PaneId, activeSurfaceIndex: 0,
  surfaces: [{ id: surfaceId as SurfaceId, type: 'terminal' }],
});
const workspace = (id: string, splitTree: SplitNode): WorkspaceInfo => ({
  id: id as WorkspaceId, title: id, titleIsDefault: true, pinned: false, shell: 'bash', unreadCount: 0, splitTree,
});
let bridge: { __wmux_createSurface: (params: Record<string, unknown>) => any };

beforeEach(() => {
  vi.stubGlobal('window', {});
  initPipeBridge();
  bridge = window as unknown as typeof bridge;
  useStore.setState({
    workspaces: [
      workspace('ws-active', leaf('pane-active', 'surf-active')),
      workspace('ws-caller', {
        type: 'branch', direction: 'horizontal', ratio: 0.5,
        children: [leaf('pane-first', 'surf-first'), leaf('pane-caller', 'surf-caller')],
      }),
    ],
    activeWorkspaceId: 'ws-active' as WorkspaceId,
  });
  resetTopologyMirrors();
  electron.windows = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetTopologyMirrors();
});

describe('surface.create live caller verification', () => {
  it('refuses an unknown caller without changing the active workspace or any tree', () => {
    const before = useStore.getState();
    expect(bridge.__wmux_createSurface({ type: 'markdown', caller: 'surf-gone' }))
      .toEqual({ error: 'Calling surface not found' });
    expect(useStore.getState()).toBe(before);
  });

  it('uses the caller workspace but still chooses its first unlocked pane, not the caller pane', () => {
    expect(bridge.__wmux_createSurface({ type: 'markdown', caller: 'surf-caller' }))
      .toMatchObject({ paneId: 'pane-first', surfaceId: expect.any(String) });
  });

  it.each([undefined, ''])('keeps active-workspace placement without a nonempty caller (%s)', (caller) => {
    expect(bridge.__wmux_createSurface({ type: 'markdown', caller })).toMatchObject({ paneId: 'pane-active' });
  });

  it.each([{ workspaceId: 'ws-caller' }, { paneId: 'pane-first' }])(
    'preserves an explicit target even when the caller is stale (%j)', (target) => {
      expect(bridge.__wmux_createSurface({ type: 'markdown', caller: 'surf-gone', ...target }))
        .toMatchObject({ paneId: 'pane-first' });
    },
  );

  it('preserves explicit caller-pane placement and its existing missing-caller error', () => {
    expect(bridge.__wmux_createSurface({ type: 'markdown', caller: 'surf-caller', callerPane: true }))
      .toMatchObject({ paneId: 'pane-caller' });
    expect(bridge.__wmux_createSurface({ type: 'markdown', caller: 'surf-gone', callerPane: true }))
      .toEqual({ error: 'The calling terminal is not in this window: --pane here cannot tell which pane' });
  });

  it('rejects a caller removed after main received its topology, even while that workspace still exists', async () => {
    const host = { id: 1, once: vi.fn(), on: vi.fn() };
    const state = useStore.getState();
    expect(recordTopology(host, JSON.stringify(projectTopology(state.workspaces, state.activeWorkspaceId)))).toBe(true);
    useStore.setState({
      workspaces: [state.workspaces[0], workspace('ws-caller', leaf('pane-first', 'surf-first'))],
    });
    const before = useStore.getState();
    const executeJavaScript = vi.fn(async (script: string) => runInNewContext(script, { window }));
    electron.windows = [{ id: 1, isDestroyed: () => false, webContents: { id: 1, executeJavaScript } }];

    const result = await new Promise((resolve) => {
      handleBridgeV2('surface.create', { type: 'markdown', caller: 'surf-caller' }, resolve,
        (code, message) => resolve({ code, message }));
    });

    expect(result).toEqual({ code: -32000, message: 'Calling surface not found' });
    expect(executeJavaScript).toHaveBeenCalledTimes(1);
    expect(useStore.getState()).toBe(before);
  });
});
