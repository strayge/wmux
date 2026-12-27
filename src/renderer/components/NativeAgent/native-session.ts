import type { CodexBridge } from '../../../shared/codex-native-state';
import { nativeSurfaceFields, sameNativeTarget, type NativeAgent, type NativeTarget } from '../../../shared/native-agent';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import type { SurfaceId, WorkspaceId } from '../../../shared/types';
import { useStore } from '../../store';
import { findSurfaceOwner } from '../../store/split-utils';
import { isCurrentPiPresentation, piPresentation, type PiPresentation } from '../../utils/pi-native-presentation';
import { branchNative, nativeSessionIdle } from './native-branch';
import { nativeContext, type SessionSnapshot } from './native-context';

/** Draft policy is action-specific; unfinished answers and queued work block every transition. */
export function nativeSessionReady(snapshot: SessionSnapshot | undefined, p: PiPresentation, action: 'replace' | 'forkPane' = 'replace'): snapshot is SessionSnapshot {
  if (!snapshot || snapshot.phase !== 'live' || !nativeSessionIdle(p)) return false;
  const projection = snapshot.projection;
  if ('busy' in projection) {
    if (projection.busy || projection.dialogs.length || projection.questions?.length || projection.queuedMessages?.length) return false;
    // Only Pi can fork into a separate pane without disturbing the source's running children.
    if (action === 'forkPane') return true;
  } else if (projection.turnId || projection.requests.length) return false;
  return !projection.subagents?.some(child => child.status === 'accepted' || child.status === 'active');
}

/** Refusing, rather than silently discarding or moving a draft, keeps replacement explicitly in-place. */
export function guardNativeSessionDraft(p: PiPresentation): boolean {
  if (!p.draft && !p.screenshots?.length) return true;
  p.promptNotice = { key: 'native.sessionDraft' };
  p.onPromptSettled?.();
  return false;
}

/** Pi can clone the complete tip only at a finished assistant reply, never by dropping a trailing prompt. */
export function nativeSessionFork(snapshot: SessionSnapshot): string | undefined {
  if ('sessionId' in snapshot) return snapshot.sessionId && snapshot.sessionId === snapshot.projection.threadId ? snapshot.sessionId : undefined;
  const entry = snapshot.projection.entries.findLast(entry => entry.message.role === 'user' || entry.message.role === 'assistant');
  return (snapshot as PiNativeSnapshot).sessionFile && entry?.complete && entry.message.role === 'assistant' && entry.message.stopReason === 'stop'
    && !(Array.isArray(entry.message.content) && entry.message.content.some(block => block.type === 'toolCall')) ? entry.id : undefined;
}

export function nativeSessionHandle(snapshot: SessionSnapshot): string | null | undefined {
  return 'sessionFile' in snapshot ? snapshot.sessionFile : 'sessionId' in snapshot ? snapshot.sessionId : undefined;
}

/** Hold metadata until the action confirms its own session identity in the original workspace. */
export async function transitionNativeSession(
  provider: NativeAgent, bridge: PiNativeBridge | CodexBridge, id: SurfaceId, workspaceId: WorkspaceId,
  run: () => Promise<void>, expected: { previousConversation: string; target: NativeTarget } | { session: string; previousSession?: string },
): Promise<boolean> {
  const p = piPresentation(id), resume = 'session' in expected;
  p.startPending = p.branching = true;
  p.startOwner = workspaceId;
  p.metadataToken = (p.metadataToken ?? 0) + 1;
  p.promptNotice = '';
  p.onPromptSettled?.();
  try {
    await run();
    const next = await bridge.attach(id);
    const store = useStore.getState(), found = findSurfaceOwner(store.workspaces, id);
    if (!isCurrentPiPresentation(id, p) || !found || found.workspaceId !== workspaceId || found.surface.type !== provider) return false;
    if (!next || next.surfaceId !== id || next.phase !== 'live' || !next.target
      || (resume ? nativeSessionHandle(next) !== expected.session
        : !sameNativeTarget(next.target, expected.target) || nativeContext(next).conversation === expected.previousConversation)) {
      throw Error(resume ? 'Conversation changed' : 'Conversation did not change');
    }
    const fields = nativeSurfaceFields[provider], session = nativeSessionHandle(next);
    p.requestTarget = next.target;
    p.startMode = resume || session ? 'restore' : 'new';
    if (!resume) p.startError = '';
    p.follow = true;
    store.updateSurface(found.workspaceId, found.paneId, id, {
      ...(resume ? { cwd: next.target.cwd } : {}),
      [fields.session]: session ?? undefined, [fields.target]: next.target,
    });
    return true;
  } catch (error) {
    if (resume) {
      // Retry without a pinned handle would silently create a new conversation instead.
      p.startMode = expected.previousSession ? 'restore' : 'history';
      p.promptNotice = { key: 'native.history.unavailable' };
    } else if (isCurrentPiPresentation(id, p)) p.promptNotice = String(error);
    return false;
  } finally {
    p.startPending = p.branching = false;
    p.startRevision = (p.startRevision ?? 0) + 1;
    p.onPromptSettled?.();
  }
}

/** Existing provider APIs retain their own authorization, persistence and wire semantics. */
export async function changeNativeSession(
  provider: NativeAgent, bridge: PiNativeBridge | CodexBridge, id: SurfaceId, snapshot: SessionSnapshot, action: 'new' | 'fork',
): Promise<boolean> {
  const p = piPresentation(id);
  if (!nativeSessionReady(snapshot, p) || !snapshot.target || !guardNativeSessionDraft(p)) return false;
  const owner = findSurfaceOwner(useStore.getState().workspaces, id);
  if (!owner || owner.surface.type !== provider) return false;
  const context = nativeContext(snapshot), fork = action === 'fork' ? nativeSessionFork(snapshot) : undefined;
  if (action === 'fork' && !fork) {
    p.promptNotice = { key: 'native.forkUnavailable' };
    return false;
  }
  if (provider === 'pi' && fork) return branchNative(provider, bridge, id, snapshot.target, context, fork, false);
  return transitionNativeSession(provider, bridge, id, owner.workspaceId,
    () => provider === 'pi' ? bridge.command(id, context, '/new')
      : (bridge as CodexBridge).switchThread(id, snapshot.generation, action, fork),
    { previousConversation: context.conversation, target: snapshot.target });
}
