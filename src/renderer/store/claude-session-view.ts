import type { SurfaceId, PaneId } from '../../shared/types';
import type { AgentPresenceState, AgentRosterEntry } from './agent-rollup';
import { runningBackgroundShells } from './agent-view';

/** One sidebar hook-activity entry — written by App.tsx from Claude Code hook events. */
export interface HookActivityEntry {
  lastTool: string;
  toolCount: number;
  lastSeen: number;
}

/** Observer shape (subset of ClaudeActivity from src/main/claude-observer.ts). */
interface ObserverActivity {
  agents: Array<{ name: string; toolUses: number; tokens: string; done: boolean; id?: string; kind?: 'shell'; touchedAt?: number }>;
  activeSkill: string | null;
  lastTool: string | null;
  lastUpdate: number;
  isDone: boolean;
}

/** Tool labels expire independently of the agent's declared run state. */
export const SESSION_ACTIVITY_TTL_MS = 5000;

/** An answer is only offerable when the agent explicitly declared it. */
export interface AgentChoiceView {
  id: string;
  label: string;
}

/** Sidebar details enrich roster membership; history cannot establish presence. */
export interface ClaudeSessionView {
  surfaceId: SurfaceId;
  paneId: PaneId;
  /** User-set tab title, else folder name of the pane's cwd — distinguishes sessions at a glance. */
  label: string;
  state: AgentPresenceState;
  working: boolean;
  /**
   * Shells the agent left running are independent of its own turn state: an
   * idle agent can still have tests running in the background.
   */
  backgroundShells: number;
  /** A blocked agent needs the human even when every activity signal is quiet. */
  blocked: boolean;
  /**
   * A finished turn asking a question is distinct from a blocked permission
   * prompt: nothing is parked behind it and there is nothing to approve here.
   */
  question: boolean;
  blockedReason: string | null;
  promptId: number | null;
  /** Only choices explicitly declared for a live block may be offered. */
  choices: AgentChoiceView[];
  /** Relaying an answer does not clear the block until the agent confirms. */
  answerPending: boolean;
  /** Raw tool name while working, null when idle or unknown. */
  tool: string | null;
  skill: string | null;
}

export interface WorkspaceSessionsView {
  /** Tree order — stable across renders. */
  sessions: ClaudeSessionView[];
  working: number;
  blocked: number;
  /**
   * A workspace represents several panes, so the oldest open block determines
   * how long it has needed the human. Null means nothing is currently blocked.
   */
  oldestBlockedSince: number | null;
}

/** Enrich one workspace's tree-ordered roster; retained activity cannot bring a released agent back. */
export function claudeSessionsForWorkspace(
  roster: readonly AgentRosterEntry[],
  claudeActivity: Record<string, ObserverActivity | undefined>,
  hookActivity: Record<string, HookActivityEntry | undefined>,
  now: number,
): WorkspaceSessionsView {
  const sessions: ClaudeSessionView[] = [];
  let working = 0;
  let blocked = 0;
  let oldestBlockedSince: number | null = null;

  for (const entry of roster) {
    const { surfaceId, paneId } = entry;
    const hook = hookActivity[surfaceId];
    const observed = claudeActivity[surfaceId];
    const hookFresh = !!hook && now - hook.lastSeen < SESSION_ACTIVITY_TTL_MS;
    const obsFresh = !!observed && !observed.isDone && !!observed.lastTool
      && now - observed.lastUpdate < SESSION_ACTIVITY_TTL_MS;
    // `unknown` is the absence of a claim, not a claim of idleness: a roster
    // member that has not said what it is doing falls back to fresh activity,
    // as the summary and tab dots do. Membership stays roster-gated above, so
    // history alone still cannot bring a released agent back.
    const state: AgentPresenceState = entry.state === 'unknown' && (hookFresh || obsFresh)
      ? 'working'
      : entry.state;
    const isWorking = state === 'working';
    const isBlocked = state === 'blocked';
    const declaredBlock = isBlocked && entry.stateSource === 'declared';

    sessions.push({
      surfaceId,
      paneId,
      label: entry.sidebarLabel,
      state,
      working: isWorking,
      blocked: isBlocked,
      question: state === 'question',
      blockedReason: declaredBlock ? entry.blockedReason : null,
      promptId: declaredBlock ? entry.promptId : null,
      choices: declaredBlock ? entry.choices : [],
      answerPending: declaredBlock && entry.answerPending,
      tool: isWorking ? (obsFresh ? observed.lastTool : hookFresh ? hook.lastTool : null) : null,
      backgroundShells: runningBackgroundShells(observed, now),
      skill: observed?.activeSkill ?? null,
    });
    if (isWorking) working++;
    if (isBlocked) {
      blocked++;
      const since = entry.blockedSince ?? now;
      if (oldestBlockedSince === null || since < oldestBlockedSince) oldestBlockedSince = since;
    }
  }

  return { sessions, working, blocked, oldestBlockedSince };
}
