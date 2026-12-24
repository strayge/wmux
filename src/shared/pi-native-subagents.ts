/** Read-only observations from the parent's RPC, not live child sessions or control handles. */
import type { PiEntry, PiRecord } from './pi-native-state';

export interface PiSubagent {
  /** A tool invocation is a distinct run, even when the extension reuses an agent ID. */
  id: string;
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
  /** Completion entry identity prevents replay from settling a later resumed run. */
  completionId?: string;
  resumed?: boolean;
}

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const terminal = (status: PiSubagent['status']): boolean => ['completed', 'failed', 'stopped'].includes(status);
function status(value: unknown): PiSubagent['status'] | undefined {
  if (value === 'completed' || value === 'steered') return 'completed';
  if (value === 'error' || value === 'failed') return 'failed';
  if (value === 'stopped' || value === 'aborted' || value === 'cancelled') return 'stopped';
  if (value === 'running') return 'active';
  if (value === 'background' || value === 'queued') return 'accepted';
  return undefined;
}
function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value.map(object).filter(part => part?.type === 'text' && typeof part.text === 'string');
  return parts.length ? parts.map(part => part!.text).join('\n') : undefined;
}
function put(agents: PiSubagent[], agent: PiSubagent): PiSubagent[] {
  return agents.some(a => a.id === agent.id) ? agents.map(a => a.id === agent.id ? agent : a) : [...agents, agent];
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
  if (event.toolName !== 'Agent' && !old) return agents;
  const result = object(event.result ?? event.partialResult);
  const details = object(result?.details) ?? {};
  const agentId = text(details.agentId) ?? old?.agentId ?? text(args.resume);
  const orphan = !args.resume && !old?.resumed && agentId ? agents.find(a => a.agentId === agentId && !a.toolCallId && a.completionId) : undefined;
  const next: PiSubagent = {
    id: 'tool:' + callId, toolCallId: callId,
    name: text(args.name) ?? text(args.subagent_type),
    description: text(args.description), prompt: text(args.prompt), status: historical ? 'unknown' : 'accepted',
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
    if (candidates.length === 1 && old && !old.resumed) {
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
    for (const block of entry.message.content) if (block?.type === 'toolCall' && block.name === 'Agent' && typeof block.id === 'string') map.set(block.id, object(block.arguments) ?? {});
  }
  return map;
}
function mergeHistory(current: PiSubagent[], history: PiSubagent[]): PiSubagent[] {
  if (!history.length) return current;
  let next = current;
  for (const past of history) {
    const old = next.find(a => a.id === past.id || past.toolCallId && a.toolCallId === past.toolCallId)
      ?? next.find(a => past.completionId && a.completionId === past.completionId);
    if (!old) next = [...next, past];
    else if (!terminal(old.status) && terminal(past.status)) next = put(next, { ...old, ...past, id: old.id });
    else next = put(next, { ...past, ...Object.fromEntries(Object.entries(old).filter(([, value]) => value !== undefined)) } as PiSubagent);
  }
  return next.filter(a => a.toolCallId || !a.completionId || !next.some(b => b.toolCallId && b.completionId === a.completionId));
}

/** No inference from the parent's turn ending: detached children outlive that turn. */
export function reducePiSubagents(current: PiSubagent[] | undefined, event: PiRecord, entries: PiEntry[]): PiSubagent[] | undefined {
  const agents = current ?? [];
  let next = agents;
  if (event.type === 'subagent_record') next = completion(agents, event.entry);
  else if (event.type === 'initial_history' && Array.isArray(event.messages)) {
    const history = event.messages.map((message, index) => ({ id: String(index), complete: true, message })) as PiEntry[];
    const argumentsById = calls(history);
    let past: PiSubagent[] = [];
    for (const entry of history) {
      if (entry.message.role === 'toolResult') past = tool(past, { ...entry.message, type: 'tool_execution_end', result: entry.message }, argumentsById.get(entry.message.toolCallId!), true);
      else if (entry.message.customType === 'subagent-notification') past = notification(past, entry.message.details);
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
  return next === agents ? current : next;
}
