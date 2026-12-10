/** Only explicit user actions launch. Store recreation and React mounting do not. */
import type { PaneId, SurfaceId, WorkspaceId, SplitNode } from '../../../shared/types';
import type { PiNativeBridge, PiNativeSnapshot, PiNativeStart } from '../../../shared/pi-native-state';
import { workspaceFallbackCwd } from '../../../shared/paths';
import { useStore } from '../../store';
import { findLeaf } from '../../store/split-utils';
import { isPaneLocked } from '../../store/pane-lock';

export function piBridge(): PiNativeBridge { return window.wmux.piNative as PiNativeBridge; }

export function pinPiTarget(snapshot: PiNativeSnapshot): void {
  if (!snapshot.target) return;
  const state = useStore.getState();
  const visit = (tree: SplitNode): PaneId | undefined => tree.type === 'leaf'
    ? (tree.surfaces.some(s => s.id === snapshot.surfaceId && s.type === 'pi') ? tree.paneId : undefined)
    : visit(tree.children[0]) ?? visit(tree.children[1]);
  for (const ws of state.workspaces) {
    const pane = visit(ws.splitTree);
    if (pane) { state.updateSurface(ws.id, pane, snapshot.surfaceId as SurfaceId, { piTarget: snapshot.target }); return; }
  }
}

export function openNativePi(workspaceId: WorkspaceId, paneId: PaneId): SurfaceId | null {
  const state = useStore.getState();
  const ws = state.workspaces.find(w => w.id === workspaceId);
  const leaf = ws && findLeaf(ws.splitTree, paneId);
  if (!ws || !leaf || isPaneLocked(ws.splitTree, paneId)) return null;
  const active = leaf.surfaces[leaf.activeSurfaceIndex];
  const terminal = active?.type === 'terminal' ? active : undefined;
  const shell = terminal?.launchShell || terminal?.shell || ws.shell || state.workspacePrefs.defaultShell;
  const cwd = terminal?.currentCwd || terminal?.cwd || workspaceFallbackCwd(shell, ws) || state.workspacePrefs.defaultCwd || undefined;
  const target: PiNativeStart = active?.type === 'pi' && active.piTarget ? active.piTarget
    : { host: 'context', shell, ...(cwd ? { cwd } : {}), ...(terminal ? { originSurfaceId: terminal.id } : {}) };
  const id = state.addSurface(workspaceId, paneId, 'pi', {
    shell, cwd, ...(target.host !== 'context' ? { piTarget: target } : {}),
  });
  if (id) void piBridge().start(id, target).then(pinPiTarget).catch(() => { /* Main retains failure for attach. */ });
  return id;
}
