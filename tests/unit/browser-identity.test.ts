import { afterEach, describe, it, expect, vi } from 'vitest';
import type { SplitNode, SurfaceId } from '../../src/shared/types';
import { surfaceIds, uniqueBrowserTree, uniquePanelId } from '../../src/renderer/store/browser-identity';
import { useStore } from '../../src/renderer/store';
import { instantiateLayout } from '../../src/renderer/store/split-utils';

const id = 'surf-12345678-1234-4234-8234-123456789abc' as SurfaceId;
const tree = (): SplitNode => ({ type: 'leaf', paneId: 'pane-test' as any, surfaces: [{ id, type: 'browser' }], activeSurfaceIndex: 0 });

describe('logical browser identity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useStore.setState({ workspaces: [], activeWorkspaceId: null });
  });

  it('retains saved tree IDs but remints copied layouts and collisions', () => {
    const used = new Set<string>();
    const original = uniqueBrowserTree(tree(), used);
    expect(original.type === 'leaf' && original.surfaces[0].id).toBe(id);
    const collision = uniqueBrowserTree(tree(), used);
    expect(collision.type === 'leaf' && collision.surfaces[0].id).not.toBe(id);
    expect(uniquePanelId(id, used)).not.toBe(id);
    const copy = instantiateLayout(tree());
    expect(copy.type === 'leaf' && copy.surfaces[0].id).not.toBe(id);
  });

  it('reserves non-browser IDs before browsers regardless of workspace order', () => {
    const terminal: SplitNode = { type: 'leaf', paneId: 'pane-tty', surfaces: [{ id, type: 'terminal' }], activeSurfaceIndex: 0 };
    useStore.getState().replaceAllWorkspaces([{ splitTree: tree() }, { splitTree: terminal }]);
    const workspaces = useStore.getState().workspaces;
    expect(surfaceIds(workspaces, 'browser').has(id)).toBe(false);
    expect(surfaceIds(workspaces, 'other').has(id)).toBe(true);
  });

  it('retains a hidden panel and docking transfers its identity without retirement', () => {
    const retireProfile = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { wmux: { browser: { retireProfile } } });
    const store = useStore.getState();
    const wsId = store.createWorkspace({ splitTree: tree() });
    const panel = useStore.getState().workspaces[0].browserSurfaceId!;
    store.updateWorkspaceMetadata(wsId, { browserOpen: false });
    expect(surfaceIds(useStore.getState().workspaces, 'browser').has(panel)).toBe(true);
    expect(retireProfile).not.toHaveBeenCalled();
    const docked = tree();
    if (docked.type === 'leaf') docked.surfaces.push({ id: panel, type: 'browser' });
    store.updateWorkspaceMetadata(wsId, { splitTree: docked, browserSurfaceId: undefined, browserPanelDocked: true });
    expect(retireProfile).not.toHaveBeenCalled();
    store.updateWorkspaceMetadata(wsId, { splitTree: tree() });
    expect(retireProfile).toHaveBeenCalledWith(panel);
  });

  it('restores a side panel identity and gives an explicitly reopened panel a fresh one', () => {
    useStore.getState().replaceAllWorkspaces([{ splitTree: tree(), browserSurfaceId: id, browserOpen: true }]);
    const restored = useStore.getState().workspaces[0];
    expect(restored.browserSurfaceId).not.toBe(id);
    expect(restored.splitTree.type === 'leaf' && restored.splitTree.surfaces[0].id).toBe(id);
    useStore.getState().updateWorkspaceMetadata(restored.id, { browserOpen: false, browserSurfaceId: undefined });
    useStore.getState().updateWorkspaceMetadata(restored.id, { browserOpen: true });
    expect(useStore.getState().workspaces[0].browserSurfaceId).not.toBe(restored.browserSurfaceId);
  });
});
