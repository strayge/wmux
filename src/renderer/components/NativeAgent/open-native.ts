/** Explicit actions own launch and restore; projection attachment never creates a conversation. */
import { sameNativeTarget, type NativeAgent, type NativeBatch, type NativeSnapshot, type NativeStart, type NativeTarget } from '../../../shared/native-agent';
import type { PaneId, SurfaceId, WorkspaceId, SplitNode, SurfaceRef } from '../../../shared/types';
import { isWslShell, workspaceFallbackCwd } from '../../../shared/paths';
import { useStore } from '../../store';
import { findLeaf } from '../../store/split-utils';
import { isPaneLocked } from '../../store/pane-lock';
import { piPresentation, isCurrentPiPresentation } from '../../utils/pi-native-presentation';

interface LifecycleBridge<S, B> {
  attach(id: string): Promise<S | undefined>;
  onEvents(callback: (batch: B) => void): () => void;
  stop(id: string): Promise<void>;
  start(id: string, target: NativeStart, session?: string, restart?: boolean): Promise<S>;
}
interface LifecycleOptions<S, B> {
  provider: NativeAgent;
  label: 'Pi' | 'Codex';
  sessionField: 'piSessionFile' | 'codexSessionId';
  targetField: 'piTarget' | 'codexTarget';
  session(snapshot: S): string | null | undefined;
  bridge(): LifecycleBridge<S, B>;
}
function isCanonicalTarget(target: NativeStart | undefined): target is NativeTarget {
  return !!target && (target.host === 'darwin' || target.host === 'windows' || target.host === 'wsl')
    && typeof target.cwd === 'string' && !!target.cwd.trim()
    && (target.host !== 'wsl' || typeof target.distro === 'string' && !!target.distro.trim());
}

export function nativeLifecycle<S extends NativeSnapshot<unknown>, B extends NativeBatch<{ type: string }>>(options: LifecycleOptions<S, B>) {
  const { provider, label, sessionField, targetField } = options;
  const invalid = `Invalid saved Native ${label} target or ${provider === 'pi' ? 'session file' : 'session ID'}`;
  const locate = (id: string) => {
    const visit = (tree: SplitNode): { pane: PaneId; surface: SurfaceRef } | undefined => {
      if (tree.type === 'branch') return visit(tree.children[0]) ?? visit(tree.children[1]);
      const surface = tree.surfaces.find(s => s.id === id && s.type === provider);
      return surface ? { pane: tree.paneId, surface } : undefined;
    };
    for (const ws of useStore.getState().workspaces) {
      const found = visit(ws.splitTree);
      if (found) return { ...found, owner: ws.id };
    }
  };
  const sameIntent = (a: SurfaceRef, b: SurfaceRef) => a[sessionField] === b[sessionField]
    && sameNativeTarget(a[targetField], b[targetField]);
  const pin = (snapshot: S): void => {
    const found = locate(snapshot.surfaceId);
    if (!found) return;
    const patch: Partial<SurfaceRef> = {};
    const session = options.session(snapshot);
    if (snapshot.target && !sameNativeTarget(found.surface[targetField], snapshot.target)) patch[targetField] = snapshot.target;
    if (session !== undefined && found.surface[sessionField] !== (session ?? undefined)) patch[sessionField] = session ?? undefined;
    if (Object.keys(patch).length) useStore.getState().updateSurface(found.owner, found.pane, snapshot.surfaceId as SurfaceId, patch);
  };
  const refresh = async (id: string, bridge = options.bridge(), generation?: string, restoredSession?: string): Promise<void> => {
    const found = locate(id);
    if (!found) return;
    const p = piPresentation(id);
    const token = p.metadataToken = (p.metadataToken ?? 0) + 1;
    if (p.startPending) return;
    try {
      const next = await bridge.attach(id);
      if (!next || next.surfaceId !== id || generation !== undefined && next.generation !== generation
        || !isCurrentPiPresentation(id, p) || token !== p.metadataToken || p.startPending) return;
      const current = locate(id);
      if (!current || current.owner !== found.owner || !sameIntent(found.surface, current.surface)) return;
      if (p.startError && (p.startMode === 'restore' || next.phase !== 'live')) return;
      if (isCanonicalTarget(found.surface[targetField]) && next.target && !sameNativeTarget(found.surface[targetField], next.target)) return;
      if (restoredSession !== undefined && options.session(next) !== undefined && options.session(next) !== restoredSession) return;
      // An old stopped runtime must not turn a copied or unused tab into saved restore intent.
      if (found.surface[sessionField] === undefined && (next.phase === 'stopping' || next.phase === 'stopped')) return;
      const previous = p.metadataSnapshot;
      if (previous?.retired.has(next.generation) || previous?.generation === next.generation && next.seq < previous.seq) return;
      const retired = previous?.retired ?? new Set<string>();
      if (previous && previous.generation !== next.generation) retired.add(previous.generation);
      p.metadataSnapshot = { generation: next.generation, seq: next.seq, retired };
      pin(next);
    } catch { /* No owned runtime yet. Startup errors are presentation state. */ }
  };
  const subscribe = (bridge = options.bridge()): (() => void) => bridge.onEvents(batch => {
    if (batch.events.some(({ event }) => event.type === 'runtime_target' || event.type === 'session_metadata')) void refresh(batch.surfaceId, bridge, batch.generation);
  });
  const start = async (id: string, mode: 'restore' | 'retry' | 'new', captured?: NativeStart, bridge = options.bridge()): Promise<void> => {
    const p = piPresentation(id);
    const found = locate(id);
    if (!found || p.startPending && p.startOwner === found.owner) return;
    const { owner, surface } = found;
    p.startOwner = owner;
    const current = () => {
      const next = locate(id);
      return isCurrentPiPresentation(id, p) && next?.owner === owner && sameIntent(surface, next.surface);
    };
    const restoring = mode === 'restore' || mode === 'retry' && p.startMode === 'restore' && !!p.startError;
    p.startPending = true; p.startMode = restoring ? 'restore' : mode; p.startError = ''; p.metadataToken = (p.metadataToken ?? 0) + 1;
    if (captured) p.requestTarget = captured;
    p.onPromptSettled?.();
    try {
      const savedTarget = surface[targetField];
      const savedSession = surface[sessionField];
      if (restoring && (!isCanonicalTarget(savedTarget) || typeof savedSession !== 'string' || !savedSession.trim())) throw Error(invalid);
      const owned = await bridge.attach(id).catch(() => undefined);
      if (!current()) return;
      if (owned && owned.surfaceId !== id) throw Error(`Native ${label} attachment surface mismatch`);
      const target = isCanonicalTarget(savedTarget) ? savedTarget : owned?.target ?? savedTarget ?? p.requestTarget
        ?? { host: 'context' as const, shell: surface.shell, ...(surface.cwd ? { cwd: surface.cwd } : {}) };
      const ownedSession = owned && sameNativeTarget(owned.target, savedTarget) && owned.phase !== 'stopped' && owned.phase !== 'stopping' ? options.session(owned) : undefined;
      const session = mode === 'new' ? undefined : restoring ? savedSession : ownedSession === null ? undefined : ownedSession ?? savedSession;
      if (session !== undefined && (!isCanonicalTarget(target) || typeof session !== 'string' || !session.trim())) throw Error(invalid);
      p.requestTarget = target;
      let next: S;
      try { next = await bridge.start(id, target, session); }
      catch (error) {
        if (!current()) return;
        if (!owned) throw error;
        const failed = await bridge.attach(id).catch(() => undefined);
        if (!current()) return;
        if (!failed || failed.surfaceId !== id || failed.generation !== owned.generation || !(mode === 'restore' ? ['stopping', 'stopped'] : ['failed', 'stopping', 'stopped']).includes(failed.phase)) throw error;
        next = failed;
      }
      if (!current()) return;
      if (next.surfaceId !== id) throw Error(`Native ${label} attachment surface mismatch`);
      if (next.target && !savedTarget) p.requestTarget = next.target;
      if (next.phase === 'failed' && mode === 'restore') throw Error(next.error || `Native ${label} restore failed`);
      if (['failed', 'stopping', 'stopped'].includes(next.phase)) {
        // A failure created by this action requires another human action, not an automatic retry.
        if (!owned || next.generation !== owned.generation) throw Error(next.error || `Native ${label} did not start`);
        await bridge.stop(id);
        if (!current()) return;
        // Stop may finish before authorization or launch unwinds; join it before restart.
        await bridge.start(id, target, session).catch(() => undefined);
        if (!current()) return;
        next = await bridge.start(id, target, session, true);
        if (!current()) return;
      }
      if (next.surfaceId !== id) throw Error(`Native ${label} attachment surface mismatch`);
      if (next.phase !== 'live' && next.phase !== 'starting') throw Error(next.error || `Native ${label} did not start`);
      const restored = options.session(next);
      if (restoring && !sameNativeTarget(savedTarget, next.target)) throw Error(`Native ${label} restored a different target`);
      if (restoring && restored !== undefined && restored !== session) throw Error(`Native ${label} restored a different or missing session`);
      p.startError = ''; p.promptNotice = '';
    } catch (error) { if (current()) p.startError = String(error); }
    finally {
      if (current()) {
        p.startPending = false; p.startRevision = (p.startRevision ?? 0) + 1;
        p.onPromptSettled?.();
        if (!p.startError) await refresh(id, bridge, undefined, restoring ? surface[sessionField] : undefined);
      } else if (isCurrentPiPresentation(id, p) && p.startOwner === owner) {
        p.startPending = false;
        p.onPromptSettled?.();
      }
    }
  };
  const restore = (): void => {
    const visit = (tree: SplitNode, owner: string) => {
      if (tree.type === 'branch') { tree.children.forEach(child => visit(child, owner)); return; }
      for (const surface of tree.surfaces) {
        if (surface.type !== provider) continue;
        const p = piPresentation(surface.id);
        if (p.startOwner !== owner) {
          p.startOwner = owner; p.startPending = false; p.startError = ''; p.requestTarget = surface[targetField] ?? p.requestTarget;
          p.metadataSnapshot = undefined;
          p.metadataToken = (p.metadataToken ?? 0) + 1;
          p.onPromptSettled?.();
        }
        if (surface[sessionField] !== undefined) void start(surface.id, 'restore');
        else void refresh(surface.id);
      }
    };
    useStore.getState().workspaces.forEach(ws => visit(ws.splitTree, ws.id));
  };
  const open = (workspaceId: WorkspaceId, paneId: PaneId): SurfaceId | null => {
    const state = useStore.getState();
    const ws = state.workspaces.find(w => w.id === workspaceId);
    const leaf = ws && findLeaf(ws.splitTree, paneId);
    if (!ws || !leaf || isPaneLocked(ws.splitTree, paneId)) return null;
    const active = leaf.surfaces[leaf.activeSurfaceIndex];
    const terminal = active?.type === 'terminal' ? active : undefined;
    const shell = terminal?.launchShell || terminal?.shell || ws.shell || state.workspacePrefs.defaultShell;
    const workspaceCwd = workspaceFallbackCwd(shell, ws);
    const cwd = terminal?.currentCwd || terminal?.cwd || workspaceCwd || state.workspacePrefs.defaultCwd || undefined;
    // Match PTY startup: Windows profiles accept variables, WSL --cd and shell reports are literal.
    const configured = !terminal?.currentCwd && !(terminal && isWslShell(shell)) && (!!terminal?.cwd || !workspaceCwd);
    const pinned = active?.type === 'pi' ? active.piTarget : active?.type === 'codex' ? active.codexTarget : undefined;
    const target: NativeStart = pinned ?? { host: 'context', shell, ...(cwd ? { cwd } : {}),
      ...(configured && cwd ? { cwdSource: 'settings' as const } : {}),
      ...(terminal ? { originSurfaceId: terminal.id, resolvedShell: terminal.resolvedShell } : {}) };
    const id = state.addSurface(workspaceId, paneId, provider, {
      shell, cwd, ...(target.host !== 'context' ? { [targetField]: target } : {}),
    });
    if (id) void start(id, 'new', target);
    return id;
  };
  return { pin, refresh, subscribe, start, restore, open };
}
