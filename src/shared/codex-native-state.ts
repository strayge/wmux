import type { NativeActions, NativeBatch, NativeEntry, NativePhase, NativeSnapshot, NativeStart, NativeSubscription, NativeTarget } from './native-agent';
import type { NativeSubagent } from './native-subagents';

export interface CodexModel { id: string; name: string; efforts: string[]; defaultEffort?: string }
export interface CodexThread { id: string; title: string; updatedAt: number }
export interface CodexQuestion { id: string; header: string; question: string; options: { label: string; description: string }[]; other: boolean; secret: boolean }
export type CodexRequest = { token: string; threadId: string; turnId: string } & (
  | { kind: 'command' | 'file' | 'permissions' | 'mcp'; detail: string; summary?: string; reason?: string; canAllow: boolean }
  | { kind: 'questions'; questions: CodexQuestion[]; isBlocking: boolean }
);
export function blocksCodexTurn(request: CodexRequest): boolean {
  return request.kind !== 'questions' || request.isBlocking;
}
export type CodexAnswer = { decision: 'allow' | 'decline' } | { answers: { id: string; value: string }[] };
export interface CodexProjection {
  entries: NativeEntry[]; subagents: NativeSubagent[]; requests: CodexRequest[];
  steerFailure?: string; steerSettled?: string; turnId?: string; threadId?: string; model?: string; effort?: string;
  sandbox?: string; approvalPolicy?: string; reviewer?: string;
  usage?: { tokens: number; contextWindow?: number };
  limits?: { name: string; usedPercent: number; windowMinutes?: number; resetsAt?: number }[];
  plan?: { step: string; status: string }[];
  notice?: string;
}
export interface CodexSnapshot extends NativeSnapshot<CodexProjection> { sessionId?: string | null }
export type CodexEvent =
  | { type: 'runtime_target'; target: NativeTarget }
  | { type: 'runtime_phase'; phase: NativePhase; error?: string }
  | { type: 'session_metadata'; sessionId: string | null }
  | { type: 'state'; patch: Partial<Omit<CodexProjection, 'entries'>> }
  | { type: 'history'; entries: NativeEntry[] }
  | { type: 'entry'; entry: NativeEntry };
export type CodexBatch = NativeBatch<CodexEvent>;
export interface CodexStartOptions { sessionId?: string; restart?: boolean }
export interface CodexBridge extends NativeSubscription<CodexSnapshot, CodexBatch>, NativeActions {
  start(id: string, target: NativeStart, options?: CodexStartOptions): Promise<CodexSnapshot>;
  prompt(id: string, generation: string, text: string, expectedTurnId?: string, images?: Uint8Array[]): Promise<void>;
  abort(id: string, generation: string, turnId: string): Promise<void>;
  respond(id: string, generation: string, token: string, answer: CodexAnswer): Promise<void>;
  models(id: string, generation: string): Promise<CodexModel[]>;
  configure(id: string, generation: string, model: string, effort?: string): Promise<void>;
  threads(id: string, generation: string): Promise<CodexThread[]>;
  switchThread(id: string, generation: string, action: 'new' | 'resume' | 'fork', threadId?: string): Promise<void>;
}

export function reduceCodexEvent(snapshot: CodexSnapshot, event: CodexEvent): CodexSnapshot {
  const p = snapshot.projection;
  switch (event.type) {
    case 'runtime_target': return { ...snapshot, target: event.target };
    case 'runtime_phase': return { ...snapshot, phase: event.phase, error: event.error };
    case 'session_metadata': return { ...snapshot, sessionId: event.sessionId };
    case 'state': return { ...snapshot, projection: { ...p, ...event.patch } };
    case 'history': return { ...snapshot, projection: { ...p, entries: event.entries } };
    case 'entry': {
      const entries = p.entries.slice();
      const index = entries.findIndex(entry => entry.id === event.entry.id);
      if (index === -1) entries.push(event.entry);
      else entries[index] = event.entry;
      return { ...snapshot, projection: { ...p, entries } };
    }
  }
}
