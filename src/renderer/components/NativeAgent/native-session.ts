import type { CodexBridge, CodexSnapshot } from '../../../shared/codex-native-state';
import { nativeSurfaceFields, sameNativeTarget, type NativeAgent } from '../../../shared/native-agent';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import type { SurfaceId } from '../../../shared/types';
import { useStore } from '../../store';
import { findSurfaceOwner } from '../../store/split-utils';
import { isCurrentPiPresentation, piPresentation, type PiPresentation } from '../../utils/pi-native-presentation';
import { branchNative } from './native-branch';
import { nativeContext } from './native-steers';

export type SessionSnapshot = PiNativeSnapshot | CodexSnapshot;

/** A session transition never consumes a composer draft, queued steer or unfinished answer. */
export function nativeSessionReady(snapshot: SessionSnapshot | undefined, p: PiPresentation): snapshot is SessionSnapshot {
  if (!snapshot || snapshot.phase !== 'live' || p.branching || p.startPending || p.commandPending
    || p.promptPending || p.steers?.items.length || p.steers?.editing || p.subagents?.selected || p.questions?.pending
    || [...p.dialogs.values()].some(dialog => dialog.pending)) return false;
  const projection = snapshot.projection;
  return !('busy' in projection ? projection.busy || projection.dialogs.length || projection.questions?.length || projection.queuedMessages?.length
    : projection.turnId || projection.requests.length)
    && !projection.subagents?.some(child => child.status === 'accepted' || child.status === 'active');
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

/** Existing provider APIs retain their own authorization, persistence and wire semantics. */
export async function changeNativeSession(
  provider: NativeAgent, bridge: PiNativeBridge | CodexBridge, id: SurfaceId, snapshot: SessionSnapshot, action: 'new' | 'fork',
): Promise<void> {
  const p = piPresentation(id);
  if (!nativeSessionReady(snapshot, p) || !snapshot.target || !guardNativeSessionDraft(p)) return;
  const owner = findSurfaceOwner(useStore.getState().workspaces, id);
  if (!owner || owner.surface.type !== provider) return;
  const context = nativeContext(snapshot), fork = nativeSessionFork(snapshot);
  if (action === 'fork' && !fork) return;
  if (provider === 'pi' && action === 'fork') {
    await branchNative(provider, bridge, id, snapshot.target, context, fork!, false);
    return;
  }
  p.startPending = p.branching = true;
  p.startOwner = owner.workspaceId;
  p.metadataToken = (p.metadataToken ?? 0) + 1;
  p.promptNotice = '';
  p.onPromptSettled?.();
  try {
    if (provider === 'pi') await bridge.command(id, context, '/new');
    else await (bridge as CodexBridge).switchThread(id, snapshot.generation, action, action === 'fork' ? fork : undefined);
    const next = await bridge.attach(id);
    const store = useStore.getState(), found = findSurfaceOwner(store.workspaces, id);
    if (!isCurrentPiPresentation(id, p) || !found || found.workspaceId !== owner.workspaceId || found.surface.type !== provider) return;
    if (!next || next.surfaceId !== id || next.phase !== 'live' || !sameNativeTarget(next.target, snapshot.target)
      || nativeContext(next).conversation === context.conversation) throw Error('Conversation did not change');
    const fields = nativeSurfaceFields[provider];
    const session = 'sessionFile' in next ? next.sessionFile : 'sessionId' in next ? next.sessionId : undefined;
    p.requestTarget = next.target;
    p.startMode = session ? 'restore' : 'new';
    p.startError = ''; p.follow = true;
    store.updateSurface(found.workspaceId, found.paneId, id, {
      [fields.session]: session ?? undefined,
      [fields.target]: next.target,
    });
  } catch (error) {
    if (isCurrentPiPresentation(id, p)) p.promptNotice = String(error);
  } finally {
    p.startPending = p.branching = false;
    p.startRevision = (p.startRevision ?? 0) + 1;
    p.onPromptSettled?.();
  }
}
