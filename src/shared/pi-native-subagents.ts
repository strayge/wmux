/** Parent observations and verified launch-local updates share one row per attempt. */
import type { PiEntry, PiRecord } from './pi-native-state';
import { agentStatus as status, childStatus, edxethResult, nicoResult } from './pi-child-results';

export type PiChildAction = 'stop' | 'steer' | 'resume';
export interface PiSubagent {
  /** A tool invocation is a distinct run, even when the extension reuses an agent ID. */
  id: string;
  /** Only a validated live bridge event can supply the opaque attempt reference. */
  token?: string;
  provider?: 'strayge' | 'tintinweb' | 'gotgenes' | 'edxeth' | 'nicobailon';
  actions?: PiChildAction[];
  inspect?: boolean;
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
  /** Completion entry identity prevents replay from settling a later resumed run. */
  completionId?: string;
  resumed?: boolean;
}

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const terminal = (status: PiSubagent['status']): boolean => ['completed', 'failed', 'stopped'].includes(status);
function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value.map(object).filter(part => part?.type === 'text' && typeof part.text === 'string');
  return parts.length ? parts.map(part => part!.text).join('\n') : undefined;
}
function put(agents: PiSubagent[], agent: PiSubagent): PiSubagent[] {
  return agents.some(a => a.id === agent.id) ? agents.map(a => a.id === agent.id ? agent : a) : [...agents, agent];
}
function live(agents: PiSubagent[], row: PiSubagent): PiSubagent[] {
  const previous = agents.find(a => a.token === row.token);
  const call = row.toolCallId && agents.find(a => !a.token && sameInvocation(a, row));
  const old = call || previous;
  // The provider can announce the child before its tool returns the correlation ID.
  const next = call && previous ? agents.filter(a => a !== previous) : agents;
  const merged = { ...previous, ...old, ...row, id: old?.id ?? row.id };
  // Queue time counts from submission, even when the provider later reports a worker start.
  merged.startedAt = old?.startedAt ?? merged.startedAt;
  if (row.truncated && old?.result && old.result.length > (row.result?.length ?? 0)) {
    merged.result = old.result; merged.truncated = false;
  }
  return put(next, merged);
}
function detailsFields(details: Record<string, unknown>): Partial<PiSubagent> {
  const fields: Partial<PiSubagent> = {};
  for (const [target, source] of [['agentId', 'agentId'], ['name', 'displayName'], ['description', 'description'], ['model', 'modelName'], ['tokens', 'tokens'], ['activity', 'activity']] as const) {
    const value = text(details[source]); if (value !== undefined) fields[target] = value;
  }
  for (const key of ['toolUses', 'durationMs'] as const) { const value = number(details[key]); if (value !== undefined) fields[key] = value; }
  return fields;
}
function tool(agents: PiSubagent[], event: PiRecord, args: Record<string, unknown> = {}, historical = false): PiSubagent[] {
  const callId = text(event.toolCallId);
  if (!callId) return agents;
  const old = agents.find(a => a.toolCallId === callId);
  if (event.toolName !== 'Agent' && (!old || old.token)) return agents;
  const result = object(event.result ?? event.partialResult);
  const details = object(result?.details) ?? {};
  const agentId = text(details.agentId) ?? old?.agentId ?? text(args.resume);
  const orphan = !args.resume && !old?.resumed && agentId ? agents.find(a => a.agentId === agentId && !a.toolCallId && a.completionId) : undefined;
  const next: PiSubagent = {
    id: 'tool:' + callId, toolCallId: callId,
    name: text(args.name) ?? text(args.subagent_type),
    description: text(args.description), prompt: text(args.prompt), model: text(args.model), status: historical ? 'unknown' : 'accepted',
    ...old, ...orphan, ...detailsFields(details), agentId,
    resumed: old?.resumed || typeof args.resume === 'string',
  };
  next.id = old?.id ?? orphan?.id ?? 'tool:' + callId; next.toolCallId = callId;
  if (details.status === 'background') next.background = true;
  else if (args.run_in_background === false) next.background = false;
  const observed = status(details.status);
  if (details.status === 'steered') next.turnLimit = true;
  if (!terminal(next.status)) next.status = event.isError === true ? 'failed' : observed ?? next.status;
  if (historical && !terminal(next.status)) next.status = 'unknown';
  if (event.type === 'tool_execution_end') {
    // A successful background launch is not a child completion or its final result.
    const output = contentText(result?.content);
    if (event.isError === true || observed === 'failed') next.error = next.completionId ? next.error ?? output : output ?? next.error;
    if (observed && terminal(observed) && !next.completionId) next.result = output ?? next.result;
    if (!observed && !terminal(next.status) && next.background !== true) next.status = 'unknown';
  }
  if (old?.token) {
    next.status = old.status;
    next.model = old.model ?? next.model;
    if (old.truncated && observed && terminal(observed) && next.result && next.result.length > (old.result?.length ?? 0)) next.truncated = false;
    else next.result = old.result ?? next.result;
    next.agentId = old.agentId;
    next.prompt ??= text(args.prompt);
  }
  return put(orphan ? agents.filter(a => a.id !== orphan.id) : agents, next);
}

/** Only this known custom-entry payload is admitted from the additive RPC entry stream. */
export function isPiSubagentRecord(value: unknown): value is { id: string; data: Record<string, unknown> } {
  const entry = object(value), data = object(entry?.data);
  return entry?.type === 'custom' && entry.customType === 'subagents:record' && typeof entry.id === 'string'
    && typeof data?.id === 'string' && !!status(data.status) && terminal(status(data.status)!);
}
function completion(agents: PiSubagent[], value: unknown): PiSubagent[] {
  if (!isPiSubagentRecord(value)) return agents;
  const entry = object(value)!, data = object(entry.data)!;
  if (agents.some(a => a.completionId === entry.id)) return agents;
  const candidates = agents.filter(a => a.agentId === data.id);
  const latest = candidates.at(-1);
  // A record carries no attempt token; a delayed completion cannot supersede the live owner.
  if (latest?.token) {
    const full = text(data.result);
    if (candidates.length !== 1 || latest.resumed || !latest.truncated || !latest.result || !full?.startsWith(latest.result)) return agents;
    return put(agents, { ...latest, result: full, truncated: false, completionId: String(entry.id) });
  }
  const old = latest?.completionId ? undefined : latest;
  const started = number(data.startedAt), ended = number(data.completedAt);
  return put(agents, {
    id: old?.id ?? 'record:' + entry.id, agentId: String(data.id),
    ...old, name: old?.name ?? text(data.type), status: status(data.status)!, completionId: String(entry.id),
    description: text(data.description) ?? old?.description,
    turnLimit: data.status === 'steered' || old?.turnLimit,
    result: text(data.result) ?? old?.result, error: text(data.error) ?? old?.error,
    durationMs: started !== undefined && ended !== undefined && ended >= started ? ended - started : old?.durationMs,
  });
}
function notification(agents: PiSubagent[], value: unknown): PiSubagent[] {
  const details = object(value);
  if (!details) return agents;
  let next = agents;
  const observed = status(details.status);
  if (typeof details.id === 'string' && observed && terminal(observed)) {
    const candidates = agents.filter(a => a.agentId === details.id);
    const old = candidates[0];
    // Notices can be grouped/delayed and carry no run identity. Never settle a resume with one.
    if (candidates.length === 1 && old && !old.token && !old.resumed) {
      next = put(next, { ...old,
        status: terminal(old.status) ? old.status : observed,
        result: old.result ?? text(details.resultPreview),
        toolUses: old.toolUses ?? number(details.toolUses), durationMs: old.durationMs ?? number(details.durationMs),
      });
    }
  }
  if (Array.isArray(details.others)) for (const other of details.others) {
    const item = object(other); if (item) next = notification(next, { ...item, others: undefined });
  }
  return next;
}
function calls(entries: PiEntry[]): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const entry of entries) if (entry.message.role === 'assistant' && Array.isArray(entry.message.content)) {
    for (const block of entry.message.content) if (block?.type === 'toolCall' && typeof block.name === 'string' && ['Agent', 'subagent', 'subagent_resume'].includes(block.name) && typeof block.id === 'string') map.set(block.id, object(block.arguments) ?? {});
  }
  return map;
}
/** Batch siblings share a tool call. Never merge them by name, array position or tool ID alone. */
function sameInvocation(past: PiSubagent, row: PiSubagent): boolean {
  return !!past.toolCallId && past.toolCallId === row.toolCallId
    && (!past.provider || past.provider === row.provider && past.agentId === row.agentId);
}

/** History is display evidence only. In particular, never copy a session file, token or actions. */
function childHistory(message: PiEntry['message'], args?: Record<string, unknown>): PiSubagent[] {
  const toolCallId = text(message.toolCallId), details = object(message.details);
  if (!toolCallId || !details) return [];
  const base = { toolCallId, resumed: message.toolName === 'subagent_resume' || typeof args?.resume === 'string' };
  const prior = (s: PiSubagent['status']) => terminal(s) ? s : 'unknown';
  if (typeof details.agentId === 'string' && typeof details.subagentType === 'string' && status(details.status)) {
    const observed = prior(status(details.status)!);
    return [{ ...base, ...detailsFields(details), id: `tool:${toolCallId}`, provider: 'gotgenes', status: observed,
      prompt: text(args?.prompt), result: terminal(observed) ? contentText(message.content) : undefined }];
  }
  if (typeof details.runId === 'string' && Array.isArray(details.results) && details.mode !== 'management') {
    return details.results.flatMap(value => {
      const item = object(value), index = number(item?.index);
      if (!item || typeof item.agent !== 'string' || index === undefined || !Number.isSafeInteger(index)) return [];
      const agentId = `${text(item.runId) ?? details.runId}:${index}`;
      return [{ ...base, id: `tool:${toolCallId}:${agentId}`, provider: 'nicobailon', agentId, name: item.agent,
        description: text(item.sessionName), ...nicoResult(item) }];
    });
  }
  const children = Array.isArray(details.children) ? details.children : [details];
  return children.flatMap(value => {
    const item = object(value);
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.agent !== 'string') return [];
    const observed = childStatus(item.status);
    if (observed === 'unknown') return [];
    return [{ ...base, id: `tool:${toolCallId}:${item.id}`, provider: 'edxeth', agentId: item.id, name: item.name,
      status: prior(observed), ...edxethResult(item, args) }];
  });
}
function mergeHistory(current: PiSubagent[], history: PiSubagent[]): PiSubagent[] {
  if (!history.length) return current;
  let next = current;
  for (const past of history) {
    const old = next.find(a => a.id === past.id || sameInvocation(past, a))
      ?? next.find(a => past.completionId && a.completionId === past.completionId);
    if (!old) next = [...next, past];
    else if (!old.token && !terminal(old.status) && terminal(past.status)) next = put(next, { ...old, ...past, id: old.id });
    else next = put(next, { ...past, ...Object.fromEntries(Object.entries(old).filter(([, value]) => value !== undefined)) } as PiSubagent);
  }
  return next.filter(a => a.toolCallId || !a.completionId || !next.some(b => b.toolCallId && b.completionId === a.completionId));
}

/** No inference from the parent's turn ending: detached children outlive that turn. */
export function reducePiSubagents(current: PiSubagent[] | undefined, event: PiRecord, entries: PiEntry[]): PiSubagent[] | undefined {
  const agents = current ?? [];
  let next = agents;
  if (event.type === 'subagent_live') next = live(agents, event.row as PiSubagent);
  else if (event.type === 'subagent_record') next = completion(agents, event.entry);
  else if (event.type === 'initial_history' && Array.isArray(event.messages)) {
    const history = event.messages.map((message, index) => ({ id: String(index), complete: true, message })) as PiEntry[];
    const argumentsById = calls(history);
    let past: PiSubagent[] = [];
    for (const entry of history) {
      if (entry.message.role === 'toolResult') {
        const args = argumentsById.get(entry.message.toolCallId!);
        if (entry.message.toolName === 'subagent' || entry.message.toolName === 'subagent_resume') past.push(...childHistory(entry.message, args));
        else past = tool(past, { ...entry.message, type: 'tool_execution_end', result: entry.message }, args, true);
      } else if (entry.message.customType === 'subagent-notification') past = notification(past, entry.message.details);
    }
    next = mergeHistory(agents, past);
  } else if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(event.type)) {
    next = tool(agents, event, object(event.args) ?? calls(entries).get(String(event.toolCallId)));
  } else if (event.type === 'message_end') {
    const message = object(event.message);
    if (message?.role === 'toolResult') next = tool(agents, { ...message, type: 'tool_execution_end', result: message }, calls(entries).get(String(message.toolCallId)));
    else if (message?.customType === 'subagent-notification') next = notification(agents, message.details);
  } else if (event.type === 'runtime_closed' || event.type === 'runtime_phase' && ['failed', 'stopped', 'stopping'].includes(String(event.phase))) {
    if (agents.some(a => a.status === 'active' || a.status === 'accepted')) next = agents.map(a => terminal(a.status) ? a : { ...a, status: 'unknown' });
  }
  if (next === agents) return current;
  const now = number(event.observedAt);
  if (now === undefined || event.type === 'initial_history') return next;
  // Overlapping launches form one group. Terminal updates retain their original group.
  const running = agents.find(a => a.status === 'active' || a.status === 'accepted');
  const group = running?.group ?? agents.reduce((max, a) => Math.max(max, a.group ?? 0), 0) + 1;
  const unchanged = new Set(agents);
  return next.map(agent => {
    if (unchanged.has(agent)) return agent;
    return { ...agent, group: agent.group ?? group, startedAt: agent.startedAt ?? now,
      finishedAt: terminal(agent.status) ? agent.finishedAt ?? now : undefined };
  });
}
