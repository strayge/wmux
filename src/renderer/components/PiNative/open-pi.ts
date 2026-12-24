/** Explicit actions and saved-session hydration launch; React mounting only attaches. */
import type { PaneId, SurfaceId, WorkspaceId, SplitNode, SurfaceRef } from '../../../shared/types';
import type { PiNativeBridge, PiNativeSnapshot, PiNativeStart, PiNativeTarget } from '../../../shared/pi-native-state';
import { workspaceFallbackCwd } from '../../../shared/paths';
import { useStore } from '../../store';
import { findLeaf } from '../../store/split-utils';
import { isPaneLocked } from '../../store/pane-lock';
import { piPresentation, isCurrentPiPresentation } from '../../utils/pi-native-presentation';

export function piBridge(): PiNativeBridge { return window.wmux.piNative as PiNativeBridge; }

export function pinPiTarget(snapshot: PiNativeSnapshot): void {
  const state = useStore.getState();
  const visit = (tree: SplitNode): PaneId | undefined => tree.type === 'leaf'
    ? (tree.surfaces.some(s => s.id === snapshot.surfaceId && s.type === 'pi') ? tree.paneId : undefined)
    : visit(tree.children[0]) ?? visit(tree.children[1]);
  for (const ws of state.workspaces) {
    const pane = visit(ws.splitTree);
    if (pane) {
      const surface = findLeaf(ws.splitTree, pane)!.surfaces.find(s => s.id === snapshot.surfaceId)!;
      const patch: Partial<SurfaceRef> = {};
      if (snapshot.target && JSON.stringify(surface.piTarget) !== JSON.stringify(snapshot.target)) patch.piTarget = snapshot.target;
      if (snapshot.sessionFile !== undefined && surface.piSessionFile !== (snapshot.sessionFile ?? undefined)) patch.piSessionFile = snapshot.sessionFile ?? undefined;
      if (Object.keys(patch).length) state.updateSurface(ws.id, pane, snapshot.surfaceId as SurfaceId, patch);
      return;
    }
  }
}

function containsSurface(tree: SplitNode, id: string): boolean {
  return tree.type === 'leaf' ? tree.surfaces.some(s => s.id === id && s.type === 'pi') : tree.children.some(child => containsSurface(child, id));
}

function currentSurface(id: string): SurfaceRef | undefined {
  const visit = (tree: SplitNode): SurfaceRef | undefined => tree.type === 'leaf'
    ? tree.surfaces.find(s => s.id === id && s.type === 'pi') : visit(tree.children[0]) ?? visit(tree.children[1]);
  for (const ws of useStore.getState().workspaces) { const surface = visit(ws.splitTree); if (surface) return surface; }
}

/** A request token and presentation identity fence late replies across loads and closes. */
export async function refreshPiMetadata(id: string, bridge = piBridge()): Promise<void> {
  const surface = currentSurface(id);
  if (!surface) return;
  const p = piPresentation(id);
  const owner = useStore.getState().workspaces.find(ws => containsSurface(ws.splitTree, id))?.id;
  const token = p.metadataToken = (p.metadataToken ?? 0) + 1;
  if (p.startPending) return;
  try {
    const next = await bridge.attach(id);
    if (!next || !isCurrentPiPresentation(id, p) || token !== p.metadataToken || p.startPending) return;
    if (!useStore.getState().workspaces.some(ws => ws.id === owner && containsSurface(ws.splitTree, id))) return;
    if (p.startError && next.phase !== 'live') return;
    // A failed runtime can have persisted before exit; stopped old lifetimes must not revive unused intent.
    if (surface.piSessionFile === undefined && (next.phase === 'stopping' || next.phase === 'stopped')) return;
    pinPiTarget(next);
  } catch { /* No owned runtime yet. Startup errors are presentation state. */ }
}

export function subscribePiMetadata(bridge = piBridge()): () => void {
  return bridge.onEvents(batch => {
    if (batch.events.some(({ event }) => event.type === 'runtime_target' || event.type === 'session_metadata')) void refreshPiMetadata(batch.surfaceId, bridge);
  });
}

function isCanonicalTarget(target: PiNativeStart | undefined): target is PiNativeTarget {
  return !!target && (target.host === 'darwin' || target.host === 'windows' || target.host === 'wsl')
    && typeof target.cwd === 'string' && !!target.cwd.trim()
    && (target.host !== 'wsl' || typeof target.distro === 'string' && !!target.distro.trim());
}

/** One bounded join/cleanup/restart sequence; never replace a live runtime. */
export async function startNativePi(id: string, mode: 'restore' | 'retry' | 'new', captured?: PiNativeStart, bridge = piBridge()): Promise<void> {
  const p = piPresentation(id);
  const owner = useStore.getState().workspaces.find(ws => containsSurface(ws.splitTree, id))?.id;
  if (!owner || p.startPending && p.startOwner === owner) return;
  p.startOwner = owner;
  const current = () => isCurrentPiPresentation(id, p) && useStore.getState().workspaces.some(ws => ws.id === owner && containsSurface(ws.splitTree, id));
  p.startPending = true; p.startError = ''; p.metadataToken = (p.metadataToken ?? 0) + 1;
  if (captured) p.requestTarget = captured;
  p.onPromptSettled?.();
  try {
    const surface = currentSurface(id)!;
    const savedTarget = surface.piTarget;
    if (mode === 'restore' && (!isCanonicalTarget(savedTarget)
      || typeof surface.piSessionFile !== 'string' || !surface.piSessionFile.trim())) throw Error('Invalid saved Native Pi target or session file');
    const owned = await bridge.attach(id).catch(() => undefined);
    if (!current()) return;
    const target = mode === 'restore' ? surface.piTarget! : owned?.target ?? surface.piTarget ?? p.requestTarget ?? { host: 'context' as const, shell: surface.shell, ...(surface.cwd ? { cwd: surface.cwd } : {}) };
    const file = mode === 'new' ? undefined : mode === 'restore' ? surface.piSessionFile : owned?.sessionFile === null ? undefined : owned?.sessionFile ?? surface.piSessionFile;
    if (file !== undefined && (!isCanonicalTarget(target) || typeof file !== 'string' || !file.trim())) throw Error('Invalid saved Native Pi target or session file');
    p.requestTarget = target;
    const options = file !== undefined ? { sessionFile: file } : {};
    let next: PiNativeSnapshot;
    try { next = await bridge.start(id, target, options); }
    catch (error) {
      if (!current()) return;
      if (!owned) throw error;
      const failed = await bridge.attach(id).catch(() => undefined);
      if (!current()) return;
      if (!failed || failed.generation !== owned.generation || !(mode === 'restore' ? ['stopping', 'stopped'] : ['failed', 'stopping', 'stopped']).includes(failed.phase)) throw error;
      next = failed;
    }
    if (!current()) return;
    if (next.target) p.requestTarget = next.target;
    if (next.phase === 'failed' && mode === 'restore') throw Error(next.error || 'Native Pi restore failed');
    if (['failed', 'stopping', 'stopped'].includes(next.phase)) {
      // A failure created by this action needs another human action, not an automatic retry.
      if (!owned || next.generation !== owned.generation) throw Error(next.error || 'Native Pi did not start');
      await bridge.stop(id);
      if (!current()) return;
      // A stop can finish before authorization/launch unwinds. Join it explicitly.
      await bridge.start(id, target, options).catch(() => undefined);
      if (!current()) return;
      next = await bridge.start(id, next.target ?? target, { ...options, restart: true });
      if (!current()) return;
    }
    if (next.phase !== 'live' && next.phase !== 'starting') throw Error(next.error || 'Native Pi did not start');
    p.startError = ''; p.promptNotice = '';
  } catch (error) { if (current()) p.startError = String(error); }
  finally {
    if (current()) {
      p.startPending = false; p.startRevision = (p.startRevision ?? 0) + 1;
      p.onPromptSettled?.();
      // Failed old lifetimes must not overwrite newly loaded saved intent.
      if (!p.startError) await refreshPiMetadata(id, bridge);
    } else if (isCurrentPiPresentation(id, p) && p.startOwner === owner) {
      p.startPending = false;
      p.onPromptSettled?.();
    }
  }
}

export function restoreNativePiSessions(): void {
  const visit = (tree: SplitNode, owner: string) => {
    if (tree.type === 'branch') { tree.children.forEach(child => visit(child, owner)); return; }
    for (const surface of tree.surfaces) {
      if (surface.type !== 'pi') continue;
      const p = piPresentation(surface.id);
      if (p.startOwner !== owner) {
        p.startOwner = owner; p.startPending = false; p.startError = ''; p.requestTarget = surface.piTarget ?? p.requestTarget;
        p.metadataToken = (p.metadataToken ?? 0) + 1;
        p.onPromptSettled?.();
      }
      if (surface.piSessionFile !== undefined) void startNativePi(surface.id, 'restore');
      else void refreshPiMetadata(surface.id);
    }
  };
  useStore.getState().workspaces.forEach(ws => visit(ws.splitTree, ws.id));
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
  if (id) void startNativePi(id, 'new', target);
  return id;
}
