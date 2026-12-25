/**
 * The roster the remote console is allowed to see (#254).
 *
 * `window.__wmux_remoteRoster()` hands main the sidebar's own agent rollup, so
 * the phone inherits every rule already settled there (#235, #253) instead of
 * re-deriving agent state a second way. But the roster entry carries more than
 * a phone should: `metadata` (model, token counts), `detectedState`, `paneId`,
 * `identitySource`, and each declared choice's `key`/`text` — the exact bytes
 * `answer_agent` would type into the PTY. Those payloads stay in main
 * (`deliverAnswer` looks them up by id); the wire only ever needs an id to send
 * back and a label to show.
 *
 * So this is an explicit field-by-field COPY, never a spread or a delete: a
 * field added to AgentRosterEntry later does not reach the network until
 * someone adds it here on purpose. Main validates the result again anyway —
 * it arrives through `executeJavaScript` and is trusted no further than that.
 */
import type { RemoteRosterSource } from '../../shared/remote-console-config';
import type { SurfaceId, WorkspaceInfo } from '../../shared/types';
import { surfaceAgentState, type AgentRosterEntry } from '../store/agent-rollup';
import type { AgentStateSlice } from '../store/agent-state-slice';
import { findSurfaceOwner } from '../store/split-utils';

// A whole mute/unmute can fit between phone polls. The next poll starts
// from the state at unmute, not the last one the phone saw before mute.
const unmuted = new Map<SurfaceId, RemoteRosterSource['state']>();

export function rememberRemoteUnmute(id: SurfaceId, store: { workspaces: WorkspaceInfo[] } & Partial<AgentStateSlice>): void {
  // There may be no paired phone to drain the map.
  for (const old of unmuted.keys()) if (!findSurfaceOwner(store.workspaces, old)) unmuted.delete(old);
  const state = surfaceAgentState(store.agentStates?.[id], store.agentDetections?.[id])?.state;
  unmuted.set(id, state === 'question' ? 'idle' : state ?? 'unknown');
}

export function remoteRosterSnapshot(entries: readonly AgentRosterEntry[]): RemoteRosterSource[] {
  const list = entries.map(toRemoteRosterSource);
  unmuted.clear();
  return list;
}

/** A declared choice may carry `isDefault`; AgentChoiceView does not type it. */
type ChoiceLike = { id: string; label: string; isDefault?: unknown };

export function toRemoteRosterSource(entry: AgentRosterEntry): RemoteRosterSource {
  // The phone protocol's state set is closed (RemoteRosterSource.state) and a
  // question is not on it. A question only ever refines a DECLARED idle, so it
  // goes back to being that idle, and the phone sees the pane exactly as it did
  // before question detection existed. Not `unknown`: main's roster marks a
  // turn done on working -> idle, and a turn that ended on a question lost its
  // "done" toast. Never `blocked`, which would arm the phone's answer path for
  // something that has no declared choices.
  const asked = entry.state === 'question';
  return {
    surfaceId: entry.surfaceId,
    desktopOnly: entry.desktopOnly === true,
    notificationsMuted: entry.notificationsMuted === true,
    unmutedFrom: unmuted.get(entry.surfaceId),
    workspaceId: entry.workspaceId,
    workspaceTitle: entry.workspaceTitle,
    label: entry.label,
    kind: entry.kind,
    state: entry.state === 'question' ? 'idle' : entry.state,
    stateSource: asked ? 'declared' : entry.stateSource,
    blockedReason: entry.blockedReason,
    promptId: entry.desktopOnly ? null : entry.promptId,
    choices: (entry.desktopOnly ? [] : entry.choices as ChoiceLike[]).map((c) =>
      c.isDefault === true ? { id: c.id, label: c.label, isDefault: true } : { id: c.id, label: c.label },
    ),
    answerPending: !entry.desktopOnly && entry.answerPending,
    dwellMs: entry.dwellMs,
  };
}
