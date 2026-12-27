import type { CodexBridge } from '../../../shared/codex-native-state';
import { nativeSurfaceFields, type NativeAgent, type NativeBranchResult, type NativeContext, type NativeTarget } from '../../../shared/native-agent';
import type { PiNativeBridge } from '../../../shared/pi-native-state';
import type { PaneId, SurfaceId } from '../../../shared/types';
import { useStore } from '../../store';
import { findSurfaceOwner } from '../../store/split-utils';
import { isPaneLocked } from '../../store/pane-lock';
import { isCurrentPiPresentation, piPresentation, type PiPresentation } from '../../utils/pi-native-presentation';
import { refreshCodexMetadata } from '../CodexNative/open-codex';
import { refreshPiMetadata } from '../PiNative/open-pi';
import { nativeContext, sameNativeConversation } from './native-context';

/** Presentation work must settle before replacing a conversation or branching a message. */
export function nativeSessionIdle(p: PiPresentation): boolean {
  return !(p.branching || p.startPending || p.commandPending || p.promptPending || p.steers?.items.length
    || p.steers?.editing || p.subagents?.selected || p.questions?.pending || [...p.dialogs.values()].some(dialog => dialog.pending));
}

/** A chip can be restored only from a real image, never from a typed label alone. */
export function restoreBranchDraft(p: PiPresentation, result: NativeBranchResult) {
  const draft = result.draft;
  if (!draft) return;
  let text = draft.text, cursor = 0;
  const screenshots = draft.images?.map((bytes, index) => {
    const marker = `[Image #${index + 1}]`;
    const found = text.indexOf(marker, cursor);
    const offset = found < 0 ? text.length : found;
    if (found >= 0) text = text.slice(0, found) + text.slice(found + marker.length);
    cursor = offset;
    return { file: new File([new Uint8Array(bytes)], `image-${index + 1}`), offset };
  });
  p.draft = text;
  p.screenshots = screenshots?.length ? screenshots : undefined;
}

/** An explicit branch or BTW move uses the same right-hand split and lock checks. */
export function createNativeSibling(provider: NativeAgent, id: SurfaceId, target: NativeTarget) {
  const store = useStore.getState();
  const owner = findSurfaceOwner(store.workspaces, id);
  const workspace = store.workspaces.find(w => w.id === owner?.workspaceId);
  if (!owner || !workspace || owner.surface.type !== provider || isPaneLocked(workspace.splitTree, owner.paneId)) throw Error('Cannot split this pane');
  const { workspaceId, paneId } = owner;
  const created = store.addSurface(workspaceId, paneId, provider, {
    background: true, cwd: target.cwd, shell: owner.surface.shell,
    [nativeSurfaceFields[provider].target]: target,
  });
  if (!created) throw Error('Cannot create a fork pane');
  store.splitAndMoveSurface(workspaceId, paneId, paneId, created, 'right');
  const sibling = findSurfaceOwner(useStore.getState().workspaces, created);
  if (!sibling || sibling.paneId === paneId) {
    if (sibling) store.closeSurface(workspaceId, paneId, created);
    throw Error('Cannot split this pane');
  }
  return { id: created, pane: sibling.paneId, workspace: workspaceId };
}

/** Only the explicit menu action may allocate a sibling. A remount merely reattaches to it. */
export async function branchNative(
  provider: NativeAgent, bridge: PiNativeBridge | CodexBridge, id: SurfaceId, target: NativeTarget,
  context: NativeContext, entryId: string, adjacent: boolean, onForkPane?: (pane: PaneId) => void,
) {
  const source = piPresentation(id);
  if (!nativeSessionIdle(source)) return false;
  let destination = id;
  if (adjacent) {
    const sibling = createNativeSibling(provider, id, target);
    destination = sibling.id;
    onForkPane?.(sibling.pane);
  }
  const dest = piPresentation(destination);
  const keptImages = adjacent ? undefined : source.screenshots;
  source.branching = dest.branching = true;
  source.onPromptSettled?.(); dest.onPromptSettled?.();
  try {
    const result = await bridge.branch(id, { ...context, entryId, destination });
    if (!isCurrentPiPresentation(destination, dest)) return false;
    const current = await bridge.attach(destination);
    if (!isCurrentPiPresentation(destination, dest) || !current || current.phase !== 'live'
        || !sameNativeConversation(nativeContext(current), result)) throw Error('The forked conversation changed');
    dest.branchDraft = { ...result, keptImages: result.draft ? undefined : keptImages };
    dest.promptNotice = ''; dest.startError = ''; dest.follow = true;
    switch (provider) {
      case 'pi': await refreshPiMetadata(destination, bridge as PiNativeBridge); break;
      case 'codex': await refreshCodexMetadata(destination, bridge as CodexBridge); break;
      default: throw Error(`Unsupported native provider: ${provider satisfies never}`);
    }
    return true;
  } catch (error) {
    if (isCurrentPiPresentation(id, source)) source.promptNotice = String(error);
    if (adjacent && isCurrentPiPresentation(destination, dest)) dest.startError = String(error);
    return false;
  } finally {
    source.branching = dest.branching = false;
    dest.startRevision = (dest.startRevision ?? 0) + 1;
    source.onPromptSettled?.(); dest.onPromptSettled?.();
  }
}
