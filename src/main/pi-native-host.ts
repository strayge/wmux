/**
 * Main-owned Pi RPC (Windows 1.6.0 / Linux 1.6.1 / macOS 1.10.0). Attach is read-only;
 * destructive store/window transitions own lifetime. No SDK or user-config writes.
 */
import { NativeHost, NativeJsonl, launchDeadline, promptScreenshots, type NativeRuntime, type NativeHostDeps, type NativeOwner as PiNativeOwner } from './native-host';
export type { NativeOwner as PiNativeOwner } from './native-host';
import type { PiQuestion, PiQuestionAnswer } from '../shared/pi-questions';
import { readPiQuestion, questionPrompt } from './pi-questions';
import { isPiSubagentRecord } from '../shared/pi-native-subagents';
import { randomUUID } from 'crypto';
import { realpathSync } from 'fs';
import { win32, posix } from 'path';
import { forceNative } from './native-launch';
import { emptyPiProjection, reducePiEvent, type PiRecord, type PiNativeTarget, type PiNativeStartOptions, type PiNativeStart, type PiNativeSnapshot, type PiPromptDisposition, type PiScreenshots, type PiModel, type PiThinkingLevel, type PiSessionStats } from '../shared/pi-native-state';
import {
  validatePiNativeSession, piNativeSessionExists, windowsPiInvocation, wslPiInvocation, darwinPiInvocation,
  bindPiSurface, spawnPiNative, parsePiNativeLinuxRoot, type PiNativeInvocation,
} from './pi-native-launch';

const thinkingLevels: PiThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const isThinkingLevel = (value: unknown): value is PiThinkingLevel => thinkingLevels.includes(value as PiThinkingLevel);
type DetailsState = { model?: PiModel; thinkingLevel?: unknown };
type SessionState = DetailsState & { sessionId?: unknown; sessionFile?: unknown; isStreaming?: boolean; isCompacting?: boolean };
class PiSessionIdentityError extends Error {}
class PiRpcRejection extends Error {}
interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; history?: 'pi' }
interface Runtime extends NativeRuntime<PiNativeSnapshot, PiRecord> {
  pending: Map<string, Pending>; dialogs: Map<string, ReturnType<typeof setTimeout>>;
  initialized?: boolean; refreshing?: boolean; metadataDirty?: boolean;
  conversation?: { id?: string; file?: string }; conversationVersion?: number; startupEvents?: PiRecord[];
  detailsVersion?: number; detailsRefresh?: Promise<void>; detailsDirty?: boolean; detailsState?: DetailsState;
  attention: Map<string, { answered: boolean; duringRun: boolean }>;
  ask?: { context: string; staged: Map<string, PiQuestion>; seen: Set<string>; sending?: boolean; rebinding: boolean };
  declared?: string; reportedAt?: number;
}
export interface PiNativeHostDeps extends NativeHostDeps<PiRecord> {
  invocation(target: PiNativeTarget, sessionFile?: string): Promise<PiNativeInvocation>;
  sessionExists?(target: PiNativeTarget, file: string): Promise<boolean>;
}
export const piNativeProcessDeps = {
  platform: process.platform,
  invocation: async (target: PiNativeTarget, sessionFile?: string) => {
    if (target.host === 'darwin') return darwinPiInvocation(target.cwd, sessionFile);
    if (target.host === 'windows') return windowsPiInvocation(target.cwd, sessionFile);
    return wslPiInvocation(target, sessionFile);
  },
  sessionExists: piNativeSessionExists,
  spawn: (invocation: PiNativeInvocation, surfaceId: string, target: PiNativeTarget) =>
    spawnPiNative(bindPiSurface(invocation, surfaceId, target.host)),
  force: forceNative,
};

export class PiJsonl extends NativeJsonl {
  constructor(accept: (record: PiRecord) => void, pending?: ReadonlyMap<string, Pending>) {
    super(value => {
      if (typeof value.type !== 'string') throw new Error('Invalid Pi RPC record');
      accept(value as PiRecord);
    }, pending);
  }
}

export class PiNativeHost extends NativeHost<PiNativeSnapshot, PiRecord, Runtime, PiNativeHostDeps> {
  constructor(deps: PiNativeHostDeps) { super(deps, 'Pi'); }
  protected empty = emptyPiProjection;
  protected parseRoot = parsePiNativeLinuxRoot;
  protected parser(r: Runtime): NativeJsonl { return new PiJsonl(event => this.receive(r, event), r.pending); }
  protected phase(r: Runtime): void { this.emit(r, { type: 'runtime_phase', phase: r.snapshot.phase, error: r.snapshot.error }); }
  protected clear(r: Runtime): void {
    for (const timer of r.dialogs.values()) clearTimeout(timer);
    r.dialogs.clear();
  }
  protected closed(r: Runtime): void { this.clear(r); this.emit(r, { type: 'runtime_closed' }); }
  protected async shutdown(r: Runtime): Promise<void> { await this.cancelDialogs(r); await this.request(r, 'abort', {}, 500); }
  start(id: string, owner: PiNativeOwner, input: PiNativeStart, authorize: () => Promise<void>, options: PiNativeStartOptions = {}): Promise<PiNativeSnapshot> {
    if (!options || typeof options !== 'object' || Array.isArray(options) || options.restart !== undefined && typeof options.restart !== 'boolean'
      || Object.hasOwn(options, 'sessionFile') && (typeof options.sessionFile !== 'string' || !options.sessionFile)) return Promise.reject(new Error('Invalid native Pi start options'));
    const r: Runtime = { controller: new AbortController(), owner, snapshot: { surfaceId: id, generation: randomUUID(), seq: 0, target: input?.host === 'context' ? undefined : input, phase: 'starting', projection: emptyPiProjection() }, pending: new Map(), attention: new Map(), writes: Promise.resolve(), closed: false, diagnostics: '', batch: [], dialogs: new Map(), writeTimers: new Set() };
    return this.launch(r, input, authorize, !!options.restart, () => {
      if (options.sessionFile !== undefined) {
        if (input?.host === 'context') throw new Error('Resume requires a captured native Pi target');
        this.validateTarget(input);
        validatePiNativeSession(input, options.sessionFile);
        if (input.host !== 'darwin') this.reserveSession(r, input, options.sessionFile);
      }
    }, async target => {
      if (options.sessionFile !== undefined && target.host === 'darwin') this.reserveSession(r, target, options.sessionFile);
      this.emit(r, { type: 'runtime_target', target });
      if (options.sessionFile !== undefined && target.host === 'windows' && !await launchDeadline((this.deps.sessionExists ?? piNativeSessionExists)(target, options.sessionFile), this.deps.requestMs ?? 30000)) throw new Error('Native Pi session missing, empty or not a regular file');
      this.checkStarting(r);
      return this.deps.invocation(target, options.sessionFile);
    }, async () => {
      const target = r.target!;
      const initialDetailsVersion = r.detailsVersion;
      const state = await this.request(r, 'get_state') as SessionState;
      if (options.sessionFile !== undefined && (typeof state?.sessionFile !== 'string'
        || this.sessionKey(target, state.sessionFile) !== this.sessionKey(target, options.sessionFile))) throw new PiSessionIdentityError('Native Pi restored a different or missing session');
      if (state?.sessionFile !== undefined && state.sessionFile !== null) this.checkedSessionFile(target, state.sessionFile);
      this.setConversation(r, state);
      this.emit(r, { type: 'initial_state', busy: !!state?.isStreaming || !!state?.isCompacting, model: state?.model });
      for (const event of r.startupEvents ?? []) this.receive(r, event);
      r.startupEvents = undefined;
      await this.loadHistory(r);
      this.checkStarting(r);
      r.snapshot.phase = 'live';
      this.emit(r, { type: 'runtime_phase', phase: 'live' });
      if (options.sessionFile === undefined) this.emit(r, { type: 'session_metadata', sessionFile: null });
      await this.updateMetadata(r, state?.sessionFile).catch(error => { if (error instanceof PiSessionIdentityError) throw error; /* An unavailable metadata probe is not a failed launch. */ });
      r.initialized = true;
      await this.refreshDetails(r, initialDetailsVersion === r.detailsVersion ? state as DetailsState : undefined);
      if (r.metadataDirty) this.refreshMetadata(r);
    });
  }
  private checkedSessionFile(target: PiNativeTarget, file: unknown): string {
    try { validatePiNativeSession(target, file); return file; }
    catch (error) { throw new PiSessionIdentityError(String(error)); }
  }
  private sessionKey(target: PiNativeTarget, file: string): string {
    if (target.host === 'windows') return 'windows:' + win32.normalize(file).toLowerCase();
    if (target.host === 'wsl') return 'wsl:' + target.distro.toLowerCase() + ':' + posix.normalize(file);
    // Real paths preserve case-sensitive volumes while coalescing existing symlink aliases.
    try { return 'darwin:' + realpathSync.native(file); } catch {
      try { return 'darwin:' + posix.join(realpathSync.native(posix.dirname(file)), posix.basename(file)); }
      catch { return 'darwin:' + posix.normalize(file); }
    }
  }
  private reserveSession(r: Runtime, target: PiNativeTarget, file: string): void {
    const key = this.sessionKey(target, file);
    for (const other of this.records.values()) {
      if (other !== r && other.sessionKey === key && (other.snapshot.phase === 'starting' || other.stopping || other.child && (!other.closed || !other.cleanupDone))) throw new PiSessionIdentityError('Native Pi session already has a writer');
    }
    r.sessionKey = key;
  }
  private setConversation(r: Runtime, state: SessionState): boolean {
    const next = { id: typeof state?.sessionId === 'string' ? state.sessionId : undefined, file: typeof state?.sessionFile === 'string' ? this.sessionKey(r.target!, state.sessionFile) : undefined };
    const old = r.conversation;
    if (old && old.id === next.id && old.file === next.file) return false;
    r.conversation = next; r.conversationVersion = (r.conversationVersion ?? 0) + 1;
    if (old) {
      for (const timer of r.dialogs.values()) clearTimeout(timer);
      r.dialogs.clear(); r.attention.clear();
      this.invalidateDetails(r);
      // The extension can announce a new conversation and post questions
      // before get_state confirms the session switch. Don't clear them twice.
      if (!r.ask?.rebinding) r.ask?.staged.clear();
      this.emit(r, { type: 'conversation_reset', keepQuestions: r.ask?.rebinding });
      if (old.file !== next.file) this.emit(r, { type: 'session_metadata', sessionFile: null });
      this.reportStatus(r);
    }
    return true;
  }
  private async loadHistory(r: Runtime): Promise<void> {
    const version = r.conversationVersion;
    const data = await this.request(r, 'get_messages') as { messages?: unknown };
    if (this.records.get(r.snapshot.surfaceId) !== r || r.closed || r.stopping || version !== r.conversationVersion) return;
    if (!Array.isArray(data?.messages) || !data.messages.every(m => m && typeof m.role === 'string')) throw new Error('Invalid Pi message history');
    this.emit(r, { type: 'initial_history', messages: data.messages });
  }
  private async updateMetadata(r: Runtime, file: unknown): Promise<void> {
    if (!this.currentLive(r)) return;
    if (file === undefined || file === null) {
      r.sessionKey = undefined;
      if (r.snapshot.sessionFile !== null) this.emit(r, { type: 'session_metadata', sessionFile: null });
      return;
    }
    const sessionFile = this.checkedSessionFile(r.target!, file);
    // Reserve synchronously before the filesystem probe can yield to another start.
    this.reserveSession(r, r.target!, sessionFile);
    // Persistence proof survives transient filesystem/WSL unavailability.
    if (typeof r.snapshot.sessionFile === 'string' && this.sessionKey(r.target!, sessionFile) === this.sessionKey(r.target!, r.snapshot.sessionFile)) return;
    const version = r.conversationVersion;
    const exists = await launchDeadline((this.deps.sessionExists ?? piNativeSessionExists)(r.target!, sessionFile), this.deps.requestMs ?? 30000);
    if (!this.currentLive(r) || version !== r.conversationVersion) return;
    const value = exists ? sessionFile : null;
    if (r.snapshot.sessionFile !== value) this.emit(r, { type: 'session_metadata', sessionFile: value });
  }
  private refreshMetadata(r: Runtime): void {
    r.metadataDirty = true;
    if (!r.initialized || r.refreshing || !this.currentLive(r)) return;
    r.refreshing = true;
    void (async () => {
      do {
        r.metadataDirty = false;
        const version = r.detailsVersion;
        const state = await this.request(r, 'get_state') as SessionState;
        if (!this.currentLive(r)) return;
        // A later boundary may already have switched sessions while this state was in flight.
        if (r.metadataDirty) continue;
        if (state?.sessionFile !== undefined && state.sessionFile !== null) {
          const file = this.checkedSessionFile(r.target!, state.sessionFile);
          this.reserveSession(r, r.target!, file);
        }
        const changed = this.setConversation(r, state);
        if (r.ask) r.ask.rebinding = false;
        if (changed) {
          this.emit(r, { type: 'initial_state', busy: !!state?.isStreaming || !!state?.isCompacting, model: state?.model });
          // Queue the history read before details probes, so subsequent live events merge normally.
          const conversation = r.conversationVersion;
          void this.loadHistory(r).catch(error => {
            if (!this.currentLive(r) || conversation !== r.conversationVersion) return;
            this.fail(r, error);
            void this.stop(r.snapshot.surfaceId, r.owner, false).catch(() => {});
          });
        }
        if (changed || version === r.detailsVersion) void this.refreshDetails(r, state);
        await this.updateMetadata(r, state?.sessionFile);
      } while (r.metadataDirty && this.currentLive(r));
    })().catch(error => {
      if (error instanceof PiSessionIdentityError) { this.fail(r, error); void this.stop(r.snapshot.surfaceId, r.owner, false).catch(() => {}); }
      // Transient metadata probes never invent a saved handle.
    }).finally(() => { r.refreshing = false; });
  }
  private invalidateDetails(r: Runtime): void {
    r.detailsVersion = (r.detailsVersion ?? 0) + 1;
    if (this.currentLive(r)) this.emit(r, { type: 'session_details', model: r.snapshot.projection.model, thinkingLevel: r.snapshot.projection.thinkingLevel });
  }
  private refreshDetails(r: Runtime, state?: DetailsState): Promise<void> {
    this.invalidateDetails(r);
    if (!this.currentLive(r)) return Promise.resolve();
    r.detailsDirty = true; r.detailsState = state;
    if (r.detailsRefresh) return r.detailsRefresh;
    r.detailsRefresh = (async () => {
      do {
        r.detailsDirty = false;
        const version = r.detailsVersion;
        const seed = r.detailsState; r.detailsState = undefined;
        // Unsupported old RPCs are unknown details, never a failed conversation.
        const safe = (type: string) => this.request(r, type).catch(() => undefined);
        const [actual, available, rawStats] = await Promise.all([
          seed ? Promise.resolve(seed) : safe('get_state') as Promise<DetailsState | undefined>,
          safe('get_available_thinking_levels') as Promise<{ levels?: unknown } | undefined>,
          safe('get_session_stats') as Promise<PiSessionStats | undefined>,
        ]);
        if (!this.currentLive(r)) return;
        if (version !== r.detailsVersion) continue;
        const levels = Array.isArray(available?.levels) && available.levels.every(isThinkingLevel) ? available.levels : undefined;
        const stats: PiSessionStats = {};
        if (typeof rawStats?.cost === 'number' && Number.isFinite(rawStats.cost)) stats.cost = rawStats.cost;
        const usage = rawStats?.contextUsage;
        const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
        if (usage && finite(usage.contextWindow) && usage.contextWindow > 0
          && (usage.tokens === null || finite(usage.tokens)) && (usage.percent === null || finite(usage.percent))) stats.contextUsage = { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
        this.emit(r, { type: 'session_details', model: actual?.model, thinkingLevel: isThinkingLevel(actual?.thinkingLevel) ? actual.thinkingLevel : undefined, thinkingLevels: levels, stats: Object.keys(stats).length ? stats : undefined });
      } while (r.detailsDirty && this.currentLive(r));
    })().finally(() => { r.detailsRefresh = undefined; });
    return r.detailsRefresh;
  }
  private emit(r: Runtime, event: PiRecord): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    const seq = ++r.snapshot.seq;
    if (event.type === 'session_metadata') r.snapshot.sessionFile = event.sessionFile as string | null;
    r.snapshot.projection = reducePiEvent(r.snapshot.projection, event, `${r.snapshot.generation}:${seq}`);
    this.declare(r, event);
    this.queue(r, seq, event);
  }
  private declare(r: Runtime, event: PiRecord): void {
    const closed = event.type === 'runtime_closed' || event.type === 'runtime_phase' && ['failed', 'stopped', 'stopping'].includes(String(event.phase));
    const progress = /^(agent_start|auto_retry_start|compaction_start|message_(start|update|end)|tool_execution_(start|update|end)|summarization_retry_attempt_start)$/.test(event.type);
    const settled = event.type === 'agent_settled' || event.type === 'compaction_end' && event.reason === 'manual';
    if (closed) {
      r.attention.clear();
      if (r.declared !== 'closed') this.deps.report?.(r.snapshot.surfaceId);
      r.declared = 'closed';
      return;
    }
    if (r.snapshot.phase === 'failed' || r.closed || r.stopping) return;
    if (event.type === 'extension_ui_request' && r.snapshot.projection.dialogs.some(d => d.id === event.id)) {
      r.attention.set(String(event.id), { answered: false, duringRun: r.snapshot.projection.busy });
    } else if (event.type === 'dialog_closed') {
      if (event.expired === true) r.attention.delete(String(event.id));
      else {
        // A settled run may have retired this still-visible unanswered form.
        // Claiming it must block again until its own write succeeds.
        r.attention.set(String(event.id), { answered: true, duringRun: r.snapshot.projection.busy });
      }
    } else if (settled) {
      for (const [id, attention] of r.attention) {
        if (!attention.answered && event.type === 'agent_settled' && attention.duringRun) r.attention.delete(id);
      }
    } else if (!progress && event.type !== 'initial_state') return;
    this.reportStatus(r);
  }
  private reportStatus(r: Runtime): void {
    if (r.snapshot.phase === 'failed' || r.snapshot.phase === 'stopped' || r.closed || r.stopping) return;
    const signature = `${r.attention.size ? 'blocked' : 'unblocked'}:${r.snapshot.projection.busy ? 'working' : 'idle'}`;
    // Streaming is evidence of freshness, not a reason to broadcast each token.
    if (signature === r.declared && Date.now() - (r.reportedAt ?? 0) < 60000) return;
    r.declared = signature; r.reportedAt = Date.now();
    this.deps.report?.(r.snapshot.surfaceId, { awaitingHuman: r.attention.size > 0, runDepth: r.snapshot.projection.busy ? 1 : 0, reason: r.attention.size ? 'Answer in the native Pi pane' : undefined, choices: [] });
  }
  private receive(r: Runtime, event: PiRecord): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    if (event.type === 'response') {
      // An extension command can finish after its caller's deadline, without a run.
      if (event.command === 'prompt' && event.success === true) { this.invalidateDetails(r); this.refreshMetadata(r); }
      const p = r.pending.get(String(event.id));
      if (!p) return;
      r.pending.delete(String(event.id)); clearTimeout(p.timer);
      if (event.success === true) {
        p.resolve(event.data);
      } else p.reject(new PiRpcRejection(String(event.error ?? 'Pi RPC failed')));
    } else {
      if (!r.conversation && /^(message_|tool_execution_|entry_appended$)/.test(event.type)) {
        (r.startupEvents ??= []).push(event);
        return;
      }
      if (event.type === 'entry_appended') {
        if (isPiSubagentRecord(event.entry)) {
          const { id, type, description, status, result, error, startedAt, completedAt } = event.entry.data;
          this.emit(r, { type: 'subagent_record', entry: { type: 'custom', customType: 'subagents:record', id: event.entry.id, data: { id, type, description, status, result, error, startedAt, completedAt } } });
        }
        return;
      }
      // Unknown additive records never become a second transcript or IPC flood.
      if (!/^(agent_(start|end|settled)|message_(start|update|end)|tool_execution_(start|update|end)|auto_retry_(start|end)|compaction_(start|end)|summarization_retry_(scheduled|attempt_start|finished)|queue_update|extension_ui_request|extension_error|thinking_level_changed)$/.test(event.type)) return;
      if (event.type === 'thinking_level_changed' && !isThinkingLevel(event.level)) return;
      if (event.type === 'extension_ui_request' && event.method === 'setStatus' && event.statusKey === 'wmux:ask:context') {
        // Tree navigation can replace the active branch without changing the session file.
        const context = event.statusText;
        if (context === r.ask?.context) return;
        const rebinding = !!r.ask;
        if (rebinding) this.emit(r, { type: 'questions_reset' });
        r.ask = typeof context === 'string' && /^[a-f0-9-]{36}$/i.test(context)
          ? { context, staged: new Map(), seen: new Set(), rebinding } : undefined;
        if (rebinding) this.refreshMetadata(r);
        return;
      }
      if (event.toolName === 'wmux_ask' && typeof event.toolCallId === 'string') {
        const ask = r.ask, id = event.toolCallId;
        if (event.type === 'tool_execution_update') {
          // Attachment bytes travel only in a live partial result, never in Pi history.
          const details = (event.partialResult as { details?: { wmuxAsk?: number; question?: unknown } })?.details;
          if (ask && details?.wmuxAsk === 1 && !ask.seen.has(id)) {
            const question = readPiQuestion(id, details.question);
            if (question) ask.staged.set(id, question);
          }
          return;
        }
        if (ask && event.type === 'tool_execution_end') {
          const question = ask.staged.get(id);
          ask.staged.delete(id);
          if (question && event.isError === false && (event.result as { details?: { wmuxAsk?: number } })?.details?.wmuxAsk === 1) {
            ask.seen.add(id);
            this.emit(r, { type: 'question_posted', question });
          }
        }
      }
      this.emit(r, event);
      if (event.type === 'thinking_level_changed') void this.refreshDetails(r);
      if (event.type === 'agent_settled' || event.type === 'compaction_end' || event.type === 'message_end' && (event.message as { role?: string })?.role === 'assistant') this.refreshMetadata(r);
      if (event.type === 'extension_ui_request' && r.snapshot.projection.dialogs.some(d => d.id === event.id) && typeof event.timeout === 'number' && event.timeout > 0) {
        const id = String(event.id);
        clearTimeout(r.dialogs.get(id));
        r.dialogs.set(id, setTimeout(() => { r.dialogs.delete(id); this.emit(r, { type: 'dialog_closed', id, expired: true }); }, Math.min(event.timeout, 2147483647)));
      }
    }
  }
  protected rejectPending(r: Runtime, error: Error): void {
    for (const p of r.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    r.pending.clear();
  }
  private write(r: Runtime, record: PiRecord, beforeWrite?: () => void): Promise<void> {
    const conversation = r.conversationVersion;
    return this.send(r, record, () => {
      if (record.type === 'extension_ui_response' && conversation !== r.conversationVersion) throw new Error('Stale Pi dialog');
      if (record.type !== 'extension_ui_response' && !r.pending.has(String(record.id))) return false;
      beforeWrite?.();
      return true;
    }, () => {
      // This is handoff to stdin, not acknowledgment that Pi consumed the answer.
      if (record.type === 'extension_ui_response' && conversation === r.conversationVersion && !r.closed && !r.stopping && r.snapshot.phase === 'live') {
        r.attention.delete(String(record.id));
        this.reportStatus(r);
      }
    });
  }
  private request(r: Runtime, type: string, fields: Record<string, unknown> = {}, ms = this.deps.requestMs ?? 30000, beforeWrite?: () => void): Promise<unknown> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { r.pending.delete(id); reject(new Error(`Native Pi ${type} deadline`)); }, ms);
      r.pending.set(id, { resolve, reject, timer, history: type === 'get_messages' ? 'pi' : undefined });
      void this.write(r, { ...fields, type, id }, beforeWrite).catch(error => { const p = r.pending.get(id); if (p) { clearTimeout(timer); r.pending.delete(id); reject(error); } });
    });
  }
  private live(id: string, owner: PiNativeOwner): Runtime { const r = this.owned(id, owner); if (r.snapshot.phase !== 'live') throw new Error('Native Pi is not live'); return r; }
  async prompt(id: string, owner: PiNativeOwner, message: string, screenshots?: PiScreenshots): Promise<PiPromptDisposition> {
    const r = this.live(id, owner);
    if (typeof message !== 'string' || (!message.trim() && screenshots === undefined) || message.length > 1000000) throw new Error('Invalid Pi prompt');
    if (screenshots === undefined) return this.sendPrompt(r, message);
    const check = () => {
      if (!this.currentLive(r) || screenshots?.generation !== r.snapshot.generation
        || screenshots.conversation !== (r.snapshot.projection.conversation ?? r.snapshot.generation)) throw new Error('Stale Pi conversation');
    };
    check();
    const images = promptScreenshots(screenshots.pngs).map(data => ({ type: 'image', data, mimeType: 'image/png' }));
    if (!images.length) throw new Error('Invalid screenshots');
    return this.sendPrompt(r, message, check, images);
  }
  private async sendPrompt(r: Runtime, message: string, beforeWrite?: () => void, images?: { type: string; data: string; mimeType: string }[]): Promise<PiPromptDisposition> {
    const data = await this.request(r, 'prompt', { message, streamingBehavior: 'steer', ...(images && { images }) }, undefined, beforeWrite) as { disposition?: PiPromptDisposition };
    const disposition = data?.disposition;
    if (disposition !== 'started' && disposition !== 'queued' && disposition !== 'handled') throw new Error('Invalid Pi prompt disposition');
    return disposition;
  }
  async answerQuestions(id: string, owner: PiNativeOwner, generation: string, conversation: string, answers: PiQuestionAnswer[]): Promise<PiPromptDisposition> {
    const r = this.live(id, owner);
    const ask = r.ask;
    const current = () => this.currentLive(r) && !this.quitting && ask === r.ask && generation === r.snapshot.generation
      && conversation === (r.snapshot.projection.conversation ?? generation);
    if (!ask || ask.sending || !current()) throw new Error('Stale Pi question batch');
    const questions = r.snapshot.projection.questions ?? [];
    const message = questionPrompt(questions, answers, ask.context);
    // Claim synchronously. An arrival after this click belongs to the next batch.
    ask.sending = true;
    let written = false;
    try {
      const disposition = await this.sendPrompt(r, message, () => {
        if (!current()) throw new Error('Stale Pi question batch');
        written = true;
      });
      if (disposition === 'handled') written = false;
      return disposition;
    } catch (error) {
      if (error instanceof PiRpcRejection) written = false;
      if (written) throw new Error('Pi answer delivery unknown. Check the conversation before replying manually.', { cause: error });
      throw error;
    } finally {
      ask.sending = false;
      // Never replay an ambiguous write, or retire questions from a replacement branch.
      if (written && current()) this.emit(r, { type: 'questions_sent', count: questions.length });
    }
  }
  async abort(id: string, owner: PiNativeOwner): Promise<void> {
    const r = this.live(id, owner); await this.cancelDialogs(r); await this.request(r, 'abort');
  }
  async models(id: string, owner: PiNativeOwner): Promise<PiModel[]> {
    const data = await this.request(this.live(id, owner), 'get_available_models') as { models: PiModel[] };
    if (!Array.isArray(data?.models)) throw new Error('Invalid Pi model list');
    return data.models;
  }
  async setModel(id: string, owner: PiNativeOwner, provider: string, modelId: string): Promise<PiModel> {
    if (typeof provider !== 'string' || typeof modelId !== 'string' || !provider || !modelId) throw new Error('Invalid model');
    const r = this.live(id, owner);
    this.invalidateDetails(r);
    const version = r.detailsVersion;
    try {
      const model = await this.request(r, 'set_model', { provider, modelId }) as PiModel;
      if (this.currentLive(r) && version === r.detailsVersion) this.emit(r, { type: 'model_changed', model });
      return model;
    } finally {
      if (this.currentLive(r)) await this.refreshDetails(r).catch(() => {});
    }
  }
  async setThinking(id: string, owner: PiNativeOwner, level: PiThinkingLevel): Promise<void> {
    const r = this.live(id, owner);
    if (!isThinkingLevel(level)) throw new Error('Invalid Pi thinking level');
    this.invalidateDetails(r);
    try {
      await this.request(r, 'set_thinking_level', { level });
    } finally {
      if (this.currentLive(r)) await this.refreshDetails(r).catch(() => {});
    }
  }
  async dialog(id: string, owner: PiNativeOwner, generation: string, requestId: string, answer: { cancelled?: boolean; value?: string; confirmed?: boolean }): Promise<void> {
    const r = this.live(id, owner);
    const dialog = r.snapshot.projection.dialogs.find(d => d.id === requestId);
    if (r.snapshot.generation !== generation || !dialog) throw new Error('Stale Pi dialog');
    const fields = answer?.cancelled === true ? { cancelled: true } : dialog.method === 'confirm' && typeof answer?.confirmed === 'boolean' ? { confirmed: answer.confirmed } : dialog.method !== 'confirm' && typeof answer?.value === 'string' ? { value: answer.value } : undefined;
    if (!fields) throw new Error('Invalid Pi dialog answer');
    clearTimeout(r.dialogs.get(requestId)); r.dialogs.delete(requestId);
    this.emit(r, { type: 'dialog_closed', id: requestId });
    await this.write(r, { type: 'extension_ui_response', id: requestId, ...fields });
  }
  private async cancelDialogs(r: Runtime): Promise<void> {
    const dialogs = [...r.snapshot.projection.dialogs];
    // Claim every target before the first write can yield to another answer.
    for (const d of dialogs) {
      clearTimeout(r.dialogs.get(String(d.id))); r.dialogs.delete(String(d.id));
      this.emit(r, { type: 'dialog_closed', id: d.id });
    }
    for (const d of dialogs) await this.write(r, { type: 'extension_ui_response', id: d.id, cancelled: true });
  }
}
