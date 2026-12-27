/** Display evidence only; provider-specific tokens and actions do not belong in shared rows. */
export interface NativeSubagent {
  /** A tool invocation is a distinct run, even when the provider reuses an agent ID. */
  id: string;
  truncated?: boolean;
  agentId?: string;
  toolCallId?: string;
  name?: string;
  description?: string;
  prompt?: string;
  status: 'accepted' | 'active' | 'completed' | 'failed' | 'stopped' | 'unknown';
  background?: boolean;
  activity?: string;
  /** Keep the observed terminal reason separate from provider-authored activity. */
  turnLimit?: boolean;
  result?: string;
  error?: string;
  model?: string;
  tokens?: string;
  toolUses?: number;
  durationMs?: number;
  startedAt?: number;
  finishedAt?: number;
  group?: number;
}

/** Overlapping launches share progress, including siblings in the same provider event. */
export function subagentGroup(agents: Iterable<NativeSubagent>): number {
  let latest = 0;
  for (const agent of agents) {
    if (agent.group === undefined) continue;
    if (agent.status === 'active' || agent.status === 'accepted') return agent.group;
    latest = Math.max(latest, agent.group);
  }
  return latest + 1;
}

export const terminal = (status: NativeSubagent['status']): boolean => ['completed', 'failed', 'stopped'].includes(status);

/** Later result updates must not restart the dismissal timer. */
export function timedSubagent<T extends NativeSubagent>(agent: T, group: number, now: number): T {
  const resumed = agent.finishedAt !== undefined && (agent.status === 'active' || agent.status === 'accepted');
  return { ...agent, group: resumed ? group : agent.group ?? group, startedAt: resumed ? now : agent.startedAt ?? now,
    finishedAt: terminal(agent.status) ? agent.finishedAt ?? now : undefined };
}
