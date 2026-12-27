import type { CodexBridge } from '../../../shared/codex-native-state';
import { nativeSurfaceFields, type NativeAgent, type NativeContext, type NativeHistoryItem } from '../../../shared/native-agent';
import type { PiNativeBridge } from '../../../shared/pi-native-state';
import type { PaneId, SurfaceId } from '../../../shared/types';
import { useStore } from '../../store';
import { focusAgentTarget } from '../../store/focus-agent';
import { isPaneLocked } from '../../store/pane-lock';
import { findSurfaceOwner } from '../../store/split-utils';
import { isCurrentPiPresentation, piPresentation } from '../../utils/pi-native-presentation';
import { guardNativeSessionDraft, nativeSessionReady } from './native-session';
import { nativeContext } from './native-steers';

/** A draft belongs to its original tab, even when the conversation has no saved messages yet. */
export async function resumeNative(
  provider: NativeAgent, bridge: PiNativeBridge | CodexBridge, id: SurfaceId, context: NativeContext,
  item: NativeHistoryItem, focusPane?: (pane: PaneId) => void,
): Promise<void> {
  const source = piPresentation(id);
  if (source.branching || source.startPending || source.commandPending || source.promptPending || source.steers?.items.length) return;
  const store = useStore.getState();
  const owner = findSurfaceOwner(store.workspaces, id);
  if (!owner || owner.surface.type !== provider) return;
  const { session: field, target } = nativeSurfaceFields[provider];
  if (item.openSurfaceId) {
    const surfaceId = item.openSurfaceId as SurfaceId;
    const open = findSurfaceOwner(store.workspaces, surfaceId);
    if (!open || open.surface.type !== provider || open.surface[field] !== item.id) throw Error('Conversation no longer open');
    const pane = focusAgentTarget(store, { ...open, surfaceId });
    if (pane) focusPane?.(pane);
    return;
  }
  const observed = await bridge.attach(id);
  if (!isCurrentPiPresentation(id, source) || !nativeSessionReady(observed, source)
    || observed.generation !== context.generation || nativeContext(observed).conversation !== context.conversation
    || nativeContext(observed).turnId !== context.turnId) return;
  const occupied = !!owner.surface[field] || !!('sessionFile' in observed ? observed.sessionFile : 'sessionId' in observed ? observed.sessionId : undefined)
    || !!observed.projection.entries.length;
  if (occupied && !guardNativeSessionDraft(source)) return;
  let destination = id;
  if (!occupied && (source.draft || source.screenshots?.length)) {
    const workspace = store.workspaces.find(w => w.id === owner.workspaceId);
    if (!workspace || isPaneLocked(workspace.splitTree, owner.paneId)) throw Error('Cannot add a conversation tab');
    const created = store.addSurface(owner.workspaceId, owner.paneId, provider, { shell: owner.surface.shell });
    if (!created) throw Error('Cannot add a conversation tab');
    destination = created;
  }
  const dest = piPresentation(destination);
  // Hold metadata until the new generation has confirmed both its folder and session.
  dest.startPending = dest.branching = true;
  dest.startOwner = owner.workspaceId;
  dest.metadataToken = (dest.metadataToken ?? 0) + 1;
  dest.promptNotice = '';
  dest.onPromptSettled?.();
  try {
    await bridge.resumeRecent(id, context, item.id, destination);
    const next = await bridge.attach(destination);
    const current = useStore.getState();
    const found = findSurfaceOwner(current.workspaces, destination);
    if (!found || found.workspaceId !== owner.workspaceId || found.surface.type !== provider || !isCurrentPiPresentation(destination, dest)) return;
    const session = next && ('sessionFile' in next ? next.sessionFile : 'sessionId' in next ? next.sessionId : undefined);
    if (!next?.target || next.surfaceId !== destination || next.phase !== 'live' || session !== item.id) throw Error('Conversation changed');
    dest.requestTarget = next.target;
    dest.startMode = 'restore';
    dest.follow = true;
    current.updateSurface(found.workspaceId, found.paneId, destination, {
      cwd: next.target.cwd, [target]: next.target, [field]: session,
    });
  } catch {
    // Retry without a pinned handle would silently create a new conversation instead.
    dest.startMode = occupied && owner.surface[field] ? 'restore' : 'history';
    dest.promptNotice = { key: 'native.history.unavailable' };
  } finally {
    dest.startPending = dest.branching = false;
    dest.startRevision = (dest.startRevision ?? 0) + 1;
    dest.onPromptSettled?.();
  }
}
