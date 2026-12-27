import { appendBtwText, type NativeBtw, type NativeBtwEvent } from './native-agent';
import type { NativeActions, NativeBatch, NativeEntry, NativeContext, NativePhase, NativeSnapshot, NativeStart, NativeSubscription, NativeTarget } from './native-agent';
import type { NativeSubagent } from './native-subagents';

export interface CodexModel { id: string; name: string; efforts: string[]; defaultEffort?: string }
export interface CodexQuestion { id: string; header: string; question: string; options: { label: string; description: string }[]; other: boolean; secret: boolean }
export type CodexRequest = { token: string; threadId: string; turnId: string } & (
  | { kind: 'command' | 'file' | 'permissions' | 'mcp'; detail: string; summary?: string; reason?: string; canAllow: boolean }
  | { kind: 'questions'; questions: CodexQuestion[]; isBlocking: boolean }
);
export function blocksCodexTurn(request: CodexRequest): boolean {
  return request.kind !== 'questions' || request.isBlocking;
}
export type CodexAnswer = { decision: 'allow' | 'decline' } | { answers: { id: string; value: string }[] };
export type CodexChildAction = 'steer' | 'stop';
export interface CodexSubagent extends NativeSubagent {
  /** Live observations mint display and one-shot action references independently. */
  token?: string;
  inspect?: boolean;
  actionToken?: string;
  actions?: CodexChildAction[];
}
export interface CodexProjection {
  btw?: NativeBtw;
  entries: NativeEntry[]; subagents: CodexSubagent[]; requests: CodexRequest[];
  steerFailure?: string; steerSettled?: string; turnId?: string; threadId?: string; model?: string; effort?: string;
  sandbox?: string; approvalPolicy?: string; reviewer?: string;
  usage?: { tokens: number; contextWindow?: number };
  limits?: { name: string; usedPercent: number; windowMinutes?: number; resetsAt?: number }[];
  plan?: { step: string; status: string }[];
  notice?: string;
}
export interface CodexSnapshot extends NativeSnapshot<CodexProjection> { sessionId?: string | null }
export type CodexEvent =
  | NativeBtwEvent
  | { type: 'runtime_target'; target: NativeTarget }
  | { type: 'runtime_phase'; phase: NativePhase; error?: string }
  | { type: 'session_metadata'; sessionId: string | null }
  | { type: 'state'; patch: Partial<Omit<CodexProjection, 'entries'>> }
  | { type: 'history'; entries: NativeEntry[] }
  | { type: 'entry'; entry: NativeEntry; removed?: string[] };
export type CodexBatch = NativeBatch<CodexEvent>;
export interface CodexStartOptions { sessionId?: string; restart?: boolean }
export interface CodexBridge extends NativeSubscription<CodexSnapshot, CodexBatch>, NativeActions {
  start(id: string, target: NativeStart, options?: CodexStartOptions): Promise<CodexSnapshot>;
  prompt(id: string, generation: string, text: string, expectedTurnId?: string, images?: Uint8Array[]): Promise<void>;
  abort(id: string, generation: string, turnId: string): Promise<void>;
  respond(id: string, generation: string, token: string, answer: CodexAnswer): Promise<void>;
  inspectChild(id: string, context: NativeContext, token: string): Promise<NativeEntry[]>;
  childAction(id: string, context: NativeContext, token: string, op: CodexChildAction, message?: string): Promise<boolean>;
  models(id: string, generation: string): Promise<CodexModel[]>;
  configure(id: string, generation: string, model: string, effort?: string): Promise<void>;
  switchThread(id: string, generation: string, action: 'new' | 'fork', threadId?: string): Promise<void>;
}

export function reduceCodexEvent(snapshot: CodexSnapshot, event: CodexEvent): CodexSnapshot {
  const p = snapshot.projection;
  switch (event.type) {
    case 'btw': return { ...snapshot, projection: { ...p, btw: event.btw } };
    case 'btw_delta': return { ...snapshot, projection: { ...p, btw: appendBtwText(p.btw, event.text) } };
    case 'runtime_target': return { ...snapshot, target: event.target };
    case 'runtime_phase': return { ...snapshot, phase: event.phase, error: event.error };
    case 'session_metadata': return { ...snapshot, sessionId: event.sessionId };
    case 'state': return { ...snapshot, projection: { ...p, ...event.patch } };
    case 'history': return { ...snapshot, projection: { ...p, entries: event.entries } };
    case 'entry': {
      const removed = new Set(event.removed);
      const entries = removed.size ? p.entries.filter(entry => !removed.has(entry.id)) : p.entries.slice();
      let index = entries.length - 1;
      while (index >= 0 && entries[index].id !== event.entry.id) index--;
      if (removed.has(event.entry.id)) return { ...snapshot, projection: { ...p, entries } };
      if (index === -1) entries.push(event.entry);
      else entries[index] = event.entry;
      return { ...snapshot, projection: { ...p, entries } };
    }
  }
}
