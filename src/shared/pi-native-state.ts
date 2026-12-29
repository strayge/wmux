/** Main and desktop share a projection, never a persisted RPC event log. */
import type { PiQuestion, PiQuestionAnswer } from './pi-questions';
import { reducePiSubagents, type PiChildAction, type PiSubagent } from './pi-native-subagents';
import { appendBtwText, type NativeBtw } from './native-agent';
import type { NativeActions, NativeBatch, NativeBlock, NativeContext, NativeEntry, NativeMessage, NativeSnapshot, NativeStart, NativeSubscription } from './native-agent';
export type { NativeTarget as PiNativeTarget, NativeLaunchContext as PiNativeLaunchContext } from './native-agent';
import type { NativeTarget as PiNativeTarget } from './native-agent';
export type PiNativeStart = NativeStart;
export interface PiNativeStartOptions { sessionFile?: string; restart?: boolean }
export type PiRecord = NativeBlock;
export type PiMessage = NativeMessage;
export type PiEntry = NativeEntry;
export type PiChildTranscript = string | PiEntry[];
export interface PiModel { id: string; provider: string; name?: string; [key: string]: unknown }
export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface PiSessionStats { cost?: number; contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } }
export interface PiProjection { btw?: NativeBtw; steerByTurn?: boolean; steerBoundary?: string; hasCommandOutput?: boolean; queuedMessages?: string[]; steerRun?: string; steerFailure?: string; steerSettled?: string; conversation?: string; inputEpoch?: string; skipInputSeed?: boolean; questions?: PiQuestion[]; subagents?: PiSubagent[]; thinkingLevel?: PiThinkingLevel; thinkingLevels?: PiThinkingLevel[]; stats?: PiSessionStats; entries: PiEntry[]; active?: string; busy: boolean; compaction?: 'manual' | 'auto'; dialogs: PiRecord[]; notifications?: { id: string; message: string; kind: string; after?: string }[]; statuses?: { key: string; text: string }[]; model?: PiModel }
export interface PiNativeSnapshot extends NativeSnapshot<PiProjection> {
  /** Undefined preserves saved metadata; null explicitly clears it. */
  sessionFile?: string | null;
}
export type PiNativeBatch = NativeBatch<PiRecord>;
export type PiPromptDisposition = 'started' | 'queued' | 'handled';
export interface PiScreenshots { generation: string; conversation: string; images: Uint8Array[] }
export interface PiTurnDraft { text: string; images?: Uint8Array[]; more?: boolean }
export interface PiTurnResult { written: boolean; rejected?: boolean; error?: string; next?: string }
export interface PiNativeBridge extends NativeSubscription<PiNativeSnapshot, PiNativeBatch>, NativeActions {
  steerTurn?(id: string, context: NativeContext, token: string, draft?: PiTurnDraft): Promise<PiTurnResult>;
  start(id: string, target: PiNativeStart, options?: PiNativeStartOptions): Promise<PiNativeSnapshot>;
  prompt(id: string, message: string, screenshots?: PiScreenshots): Promise<PiPromptDisposition>;
  answerQuestions(id: string, generation: string, conversation: string, answers: PiQuestionAnswer[]): Promise<PiPromptDisposition>;
  discardQuestions(id: string, context: NativeContext, requestIds: string[]): Promise<void>;
  abort(id: string): Promise<void>;
  childAction(id: string, context: NativeContext, token: string, op: PiChildAction, message?: string): Promise<boolean>;
  inspectChild(id: string, context: NativeContext, token: string, imageId?: string): Promise<PiChildTranscript>;
  models(id: string): Promise<PiModel[]>;
  setModel(id: string, provider: string, modelId: string, context: NativeContext): Promise<PiModel>;
  setThinking(id: string, level: PiThinkingLevel, context: NativeContext): Promise<void>;
  dialog(id: string, generation: string, requestId: string, answer: { cancelled: true } | { value: string } | { confirmed: boolean }): Promise<void>;
}
export const emptyPiProjection = (): PiProjection => ({ entries: [], busy: false, dialogs: [] });

/** A gap requires reattachment; a late batch must never overwrite a replacement. */
export function applyPiNativeBatch(snapshot: PiNativeSnapshot, batch: PiNativeBatch): PiNativeSnapshot {
  if (batch.surfaceId !== snapshot.surfaceId || batch.generation !== snapshot.generation) return snapshot;
  let next = snapshot;
  for (const { seq, event } of batch.events) {
    if (seq <= next.seq) continue;
    if (seq !== next.seq + 1) throw new Error('Native Pi sequence gap; reattach');
    next = { ...next, seq, projection: reducePiEvent(next.projection, event, `${next.generation}:${seq}`) };
    if (event.type === 'session_metadata') next = { ...next, sessionFile: event.sessionFile as string | null };
    if (event.type === 'runtime_target') next = { ...next, target: event.target as PiNativeTarget };
    if (event.type === 'runtime_phase') next = { ...next, phase: event.phase as PiNativeSnapshot['phase'], error: event.error as string | undefined };
  }
  return next;
}

/** Pi stores arguments on the assistant's call, not on the result card. Use a fresh map per history. */
export function withToolArgs(message: PiMessage, toolArgs: Map<string, unknown>): PiMessage {
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === 'toolCall' && typeof block.id === 'string') toolArgs.set(block.id, block.arguments);
    }
  } else if (message.role === 'toolResult' && message.toolCallId && message.args === undefined && toolArgs.has(message.toolCallId)) {
    return { ...message, args: toolArgs.get(message.toolCallId) };
  }
  return message;
}

export function reducePiEvent(state: PiProjection, event: PiRecord, entryId: string): PiProjection {
  if (event.type === 'btw') return { ...state, btw: event.btw as NativeBtw | undefined };
  if (event.type === 'btw_delta') return { ...state, btw: appendBtwText(state.btw, event.text as string) };
  if (event.type === 'steer_ready') return { ...state, steerByTurn: true };
  if (event.type === 'steer_boundary') return { ...state, steerBoundary: event.token as string | undefined };
  if (event.type === 'conversation_reset') return event.keepQuestions
    ? { ...emptyPiProjection(), steerByTurn: state.steerByTurn, inputEpoch: entryId, conversation: state.conversation, questions: state.questions, subagents: state.subagents, queuedMessages: state.queuedMessages }
    : { ...emptyPiProjection(), inputEpoch: entryId, conversation: entryId };
  if (event.type === 'queue_update') {
    // Pi publishes complete queues, not deltas. Equal text can represent separate sends.
    const previews = (items: unknown) => {
      if (!Array.isArray(items)) return [];
      const rows = items.slice(0, 32).filter((text): text is string => typeof text === 'string')
        .map(text => text.length > 4000 ? text.slice(0, 4000) + '…' : text);
      if (items.length > 32) rows.push(`… +${items.length - 32}`);
      return rows;
    };
    return { ...state, queuedMessages: [...previews(event.steering), ...previews(event.followUp)] };
  }
  // Only live host events can create questions. Transcript and restored tool results cannot.
  if (event.type === 'question_posted') return { ...state, questions: [...(state.questions ?? []), event.question as PiQuestion] };
  if (event.type === 'questions_discarded') return { ...state, questions: [] };
  if (event.type === 'questions_sent') return { ...state, questions: state.questions?.slice(event.count as number) };
  // Reload rotates the extension context, but unlike a branch switch it keeps typed history.
  if (event.type === 'questions_reset') return { ...state, btw: undefined, compaction: undefined, steerByTurn: false, steerBoundary: undefined, questions: [], subagents: undefined, queuedMessages: undefined,
    // A same-file tree switch retains transcript rows, but those prompts belong to the old branch.
    conversation: entryId, inputEpoch: event.reload ? state.inputEpoch : entryId,
    skipInputSeed: event.reload ? state.skipInputSeed : true };
  if (event.type === 'runtime_phase' && event.phase !== 'live' && state.questions?.length) state = { ...state, questions: [] };
  const subagents = reducePiSubagents(state.subagents, event, state.entries);
  if (subagents !== state.subagents) state = { ...state, subagents };
  if (event.type === 'initial_history') {
    const messages = event.messages as PiMessage[];
    const consumed = new Set<string>();
    const toolArgs = new Map<string, unknown>();
    const history = messages.map((message, index) => {
      message = withToolArgs(message, toolArgs);
      const sameBoundary = (candidate: PiMessage) => message.timestamp !== undefined && candidate.timestamp === message.timestamp && candidate.role === message.role;
      const existing = state.entries.find(e => !consumed.has(e.id) && (message.toolCallId
        ? e.message.toolCallId === message.toolCallId
        : sameBoundary(e.message) && (e.complete
          ? JSON.stringify(e.message) === JSON.stringify(message)
          // A partial active message belongs to the newest matching history boundary.
          : e.id === state.active && !messages.slice(index + 1).some(sameBoundary))));
      if (existing) consumed.add(existing.id);
      return existing ?? { id: message.toolCallId ? 'tool:' + message.toolCallId : `${entryId}:history:${index}`, message, complete: true };
    });
    return { ...state, entries: [...history, ...state.entries.filter(e => !consumed.has(e.id))] };
  }
  if (event.type === 'initial_state') return { ...state, busy: event.busy === true, model: event.model as PiModel | undefined };
  if (event.type === 'session_details') return { ...state, model: event.model as PiModel | undefined, thinkingLevel: event.thinkingLevel as PiThinkingLevel | undefined, thinkingLevels: event.thinkingLevels as PiThinkingLevel[] | undefined, stats: event.stats as PiSessionStats | undefined };
  if (event.type === 'thinking_level_changed') return { ...state, thinkingLevel: event.level as PiThinkingLevel };
  if (event.type === 'model_changed') return { ...state, model: event.model as PiModel };
  if (event.type === 'agent_start') return { ...state, busy: true, steerRun: state.steerRun ?? entryId };
  if (event.type === 'auto_retry_start') return { ...state, busy: true };
  if (event.type === 'compaction_start') return { ...state, busy: true, compaction: event.reason === 'manual' ? 'manual' : 'auto' };
  // Automatic compaction can resume the same run. Only manual compaction settles on its own.
  if (event.type === 'compaction_end' && event.reason !== 'manual') return { ...state, compaction: undefined };
  if (event.type === 'agent_settled' || event.type === 'compaction_end') return { ...state, busy: false, compaction: undefined, steerRun: undefined, steerBoundary: undefined,
    steerFailure: event.aborted === true ? entryId : state.steerFailure, steerSettled: entryId };
  if (event.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(String(event.method))) {
    return { ...state, dialogs: [...state.dialogs.filter(d => d.id !== event.id), event] };
  }
  if (event.type === 'extension_ui_request' && event.method === 'notify' && typeof event.message === 'string') {
    // A notice belongs beside the message it followed, not in Pi's branchable history.
    const kind = ['warning', 'error'].includes(String(event.notifyType)) ? String(event.notifyType) : 'info';
    const notice = { id: entryId, message: event.message.slice(0, 4000), kind, after: state.entries.at(-1)?.id };
    const hasCommandOutput = state.hasCommandOutput || (event.commandOutput === true && !!notice.message.trim());
    return { ...state, hasCommandOutput, notifications: [...(state.notifications ?? []), notice].slice(-20) };
  }
  if (event.type === 'extension_ui_request' && event.method === 'setStatus' && typeof event.statusKey === 'string') {
    const key = event.statusKey.slice(0, 200);
    const statuses = (state.statuses ?? []).filter(s => s.key !== key);
    if (typeof event.statusText === 'string') statuses.push({ key, text: event.statusText.slice(0, 1000) });
    return { ...state, statuses: statuses.slice(-20) };
  }
  if (event.type === 'dialog_closed') return { ...state, dialogs: state.dialogs.filter(d => d.id !== event.id) };
  if (event.type === 'runtime_closed') return { ...state, busy: false, compaction: undefined, dialogs: [], questions: [], statuses: [], active: undefined, queuedMessages: undefined };
  if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(event.type) && typeof event.toolCallId === 'string') {
    const id = 'tool:' + event.toolCallId;
    const old = state.entries.find(e => e.id === id);
    if (old?.complete && event.type !== 'tool_execution_end') return state;
    const result = (event.result ?? event.partialResult) as { content?: PiRecord[]; details?: unknown } | undefined;
    const message: PiMessage = { ...old?.message, role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName ?? old?.message.toolName, content: result?.content ?? old?.message.content ?? [], details: result?.details ?? old?.message.details, args: event.args ?? old?.message.args, isError: event.isError ?? old?.message.isError };
    const entry = { id, message, complete: event.type === 'tool_execution_end' || !!old?.complete };
    return { ...state, entries: old ? state.entries.map(e => e.id === id ? entry : e) : [...state.entries, entry] };
  }
  if (event.type === 'message_start' || event.type === 'message_end') {
    const message = event.message as PiMessage;
    if (!message || typeof message.role !== 'string') return state;
    if (event.type === 'message_end' && message.role === 'assistant' && (message.stopReason === 'error' || message.stopReason === 'aborted')) state = { ...state, steerFailure: entryId };
    const active = state.entries.find(e => e.id === state.active && e.message.role === message.role
      && (message.timestamp === undefined || e.message.timestamp === undefined || e.message.timestamp === message.timestamp));
    const id = message.toolCallId ? 'tool:' + message.toolCallId : (event.type === 'message_end' ? active?.id : undefined) ?? entryId;
    const old = state.entries.find(e => e.id === id);
    const entry = { id, message: { ...old?.message, ...message }, complete: event.type === 'message_end' };
    return { ...state, active: message.toolCallId ? state.active : event.type === 'message_start' ? id : state.active === id ? undefined : state.active, entries: old ? state.entries.map(e => e.id === id ? entry : e) : [...state.entries, entry] };
  }
  if (event.type !== 'message_update' || !state.active) return state;
  const delta = event.assistantMessageEvent as PiRecord;
  const index = delta?.contentIndex;
  if (typeof delta?.type !== 'string' || !/^(text|thinking|toolcall)_(start|delta|end)$/.test(delta.type) || !Number.isSafeInteger(index) || (index as number) < 0 || (index as number) > 10000) return state;
  return { ...state, entries: state.entries.map(entry => {
    if (entry.id !== state.active) return entry;
    const content = Array.isArray(entry.message.content) ? [...entry.message.content] : [];
    const i = index as number;
    const old = content[i];
    const kind = delta.type.split('_')[0];
    if (kind === 'text' || kind === 'thinking') {
      content[i] = { type: kind, [kind]: delta.type.endsWith('_delta') ? String(old?.[kind] ?? '') + String(delta.delta ?? '') : String(delta.content ?? '') };
    } else if (kind === 'toolcall') {
      content[i] = delta.type === 'toolcall_end' ? delta.toolCall as PiRecord : { ...old, type: 'toolCall', id: delta.id ?? old?.id, name: delta.toolName ?? old?.name, argumentsText: String(old?.argumentsText ?? '') + String(delta.delta ?? '') };
    } else return entry;
    return { ...entry, message: { ...entry.message, content } };
  }) };
}
