/**
 * Main-owned Pi RPC (Windows 1.10.0 forks/commands; Linux 1.6.1 / macOS 1.10.0 launch). Attach is read-only;
 * destructive store/window transitions own lifetime. Pi 1.10.0 RPC model/thinking setters
 * default to session-only persistence; no SDK or user-config writes.
 */
import { NativeHost, NativeJsonl, NativeRpcRejection, launchDeadline, promptScreenshots, type NativeRuntime, type NativeHostDeps, type NativeOwner as PiNativeOwner } from './native-host';
export type { NativeOwner as PiNativeOwner } from './native-host';
import type { PiQuestion, PiQuestionAnswer } from '../shared/pi-questions';
import { readPiQuestion, questionPrompt } from './pi-questions';
import { PiChildren } from './pi-native-children';
import { beginBtw, checkBtw } from './native-btw';
import { PiBtw, piBtwSeed } from './pi-native-btw';
import { nativeHistoryRecord } from './native-image';
import { listPiHistory, validatePiHistory, type PiHistoryItem } from './pi-native-history';
import { isPiSubagentRecord, isThinkingLevel, type PiChildAction } from '../shared/pi-native-subagents';
import { nativeModelKey } from '../shared/native-model-preferences';
import { randomUUID } from 'crypto';
import { sameNativeTarget, type NativeBtwRequest, type NativeContext, type NativeHistoryItem, type NativeCommand, type NativeBranchRequest, type NativeBranchResult } from '../shared/native-agent';
import { piActiveChain, piBranchBoundary, samePiEntries, assertPiBranchRetained } from './pi-native-branches';
import { realpathSync } from 'fs';
import { win32, posix } from 'path';
import { forceNative } from './native-launch';
import { emptyPiProjection, reducePiEvent, type PiChildTranscript, type PiRecord, type PiNativeTarget, type PiNativeStartOptions, type PiNativeStart, type PiNativeSnapshot, type PiPromptDisposition, type PiTurnDraft, type PiTurnResult, type PiScreenshots, type PiModel, type PiThinkingLevel, type PiSessionStats } from '../shared/pi-native-state';
import {
  validatePiNativeSession, piNativeSessionExists, windowsPiInvocation, wslPiInvocation, darwinPiInvocation,
  bindPiSurface, spawnPiNative, parsePiNativeLinuxRoot, type PiNativeInvocation,
} from './pi-native-launch';

const reloadCommand = 'wmux-native-reload';
const builtins: NativeCommand[] = [
  { name: 'compact', description: 'Compact this conversation', source: 'builtin' },
  { name: 'session', description: 'Show session ID and file path', source: 'builtin' },
  { name: 'new', description: 'Start a new session in this tab', source: 'builtin' },
  { name: 'reload', description: 'Reload Pi extensions, skills and prompts', source: 'builtin' },
];
const modelKey = (model?: PiModel): string | undefined => typeof model?.provider === 'string' && typeof model.id === 'string' ? nativeModelKey(model.provider, model.id) : undefined;
type DetailsState = { model?: PiModel; thinkingLevel?: unknown };
type SessionState = DetailsState & { sessionId?: unknown; sessionFile?: unknown; isStreaming?: boolean; isCompacting?: boolean; pendingMessageCount?: number; messageCount?: number };
class PiSessionIdentityError extends Error {}
interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout>; history?: 'pi'; command: string }
interface Runtime extends NativeRuntime<PiNativeSnapshot, PiRecord> {
  children: PiChildren;
  btw?: PiBtw;
  privateBtw?: PiBtw;
  steerKey?: string;
  boundary?: { input: string; token?: string; run: string; deadline: number; timer: ReturnType<typeof setTimeout>; count: number; writing?: boolean };
  abortingRun?: string;
  pending: Map<string, Pending>; dialogs: Map<string, ReturnType<typeof setTimeout>>;
  initialized?: boolean; refreshing?: boolean; metadataDirty?: boolean; resetting?: boolean;
  conversation?: { id?: string; file?: string }; conversationVersion?: number; startupEvents?: PiRecord[];
  detailsVersion?: number; detailsRefresh?: Promise<void>; detailsDirty?: boolean; detailsState?: DetailsState; modelVersion?: number;
  attention: Map<string, { answered: boolean; duringRun: boolean }>;
  notifications: { userRun?: boolean; settled?: boolean; queued?: boolean; timer?: ReturnType<typeof setTimeout> };
  ask?: { context: string; staged: Map<string, PiQuestion>; seen: Set<string>; sending?: boolean; claimedQuestions?: number; rebinding: boolean };
  declared?: string; reportedAt?: number; action?: symbol; historyVersion?: number; branching?: boolean;
  commandFailure?: { name: string; error?: string }; stagedSession?: string | null;
  recent?: { conversation: string; history?: number; items: PiHistoryItem[] };
  switchingTo?: string;
}
export interface PiNativeHostDeps extends NativeHostDeps<PiRecord> {
  invocation(target: PiNativeTarget, sessionFile?: string, fork?: boolean): Promise<PiNativeInvocation>;
  sessionExists?(target: PiNativeTarget, file: string): Promise<boolean>;
  notify?(owner: PiNativeOwner, event: { event: 'PiInput' | 'PiFinished'; surfaceId: string }): void;
}
export const piNativeProcessDeps = {
  platform: process.platform,
  invocation: async (target: PiNativeTarget, sessionFile?: string, fork = false) => {
    if (target.host === 'darwin') return darwinPiInvocation(target.cwd, sessionFile, undefined, fork);
    if (target.host === 'windows') return windowsPiInvocation(target.cwd, sessionFile, undefined, fork);
    return wslPiInvocation(target, sessionFile, undefined, fork);
  },
  sessionExists: piNativeSessionExists,
  spawn: (invocation: PiNativeInvocation, surfaceId: string, target: PiNativeTarget) =>
    spawnPiNative(bindPiSurface(invocation, surfaceId, target.host)),
  force: forceNative,
};

export class PiJsonl extends NativeJsonl {
  /** Drop only Pi's exact optional snapshot frame, even when the request already timed out. */
  protected oversized(prefix: string): void {
    const id = /^\{"id":"(btw-[a-f0-9-]{36})","type":"response","command":"get_messages","success":true,"data":/.exec(prefix)?.[1];
    if (!id) return super.oversized(prefix);
    this.accept({ id, type: 'response', command: 'get_messages', success: false, error: 'Pi history is too large for BTW' });
  }
  constructor(accept: (record: PiRecord) => void, pending?: ReadonlyMap<string, Pending>) {
    super(value => {
      if (typeof value.type !== 'string') throw new Error('Invalid Pi RPC record');
      accept(value as PiRecord);
    }, pending);
  }
}

export class PiNativeHost extends NativeHost<PiNativeSnapshot, PiRecord, Runtime, PiNativeHostDeps> {
  private branchDestinations = new Set<string>();
  constructor(deps: PiNativeHostDeps) { super(deps, 'Pi'); }
  protected empty = emptyPiProjection;
  protected conversation(r: Runtime): string { return r.snapshot.projection.conversation ?? r.snapshot.generation; }
  protected parseRoot = parsePiNativeLinuxRoot;
  protected parser(r: Runtime): NativeJsonl { return new PiJsonl(event => this.receive(r, event), r.pending); }
  protected phase(r: Runtime): void {
    if (r.privateBtw) {
      if (r.snapshot.phase === 'failed') r.privateBtw.fail(r.snapshot.error ?? 'Pi BTW exited');
      return;
    }
    if (!this.currentLive(r)) this.discardBtw(r);
    this.emit(r, { type: 'runtime_phase', phase: r.snapshot.phase, error: r.snapshot.error });
  }
  protected clear(r: Runtime): void {
    this.resetNotifications(r);
    this.releaseTurn(r);
    for (const timer of r.dialogs.values()) clearTimeout(timer);
    r.dialogs.clear();
    r.children.reset();
  }
  protected closed(r: Runtime): void { this.clear(r); this.emit(r, { type: 'runtime_closed' }); }
  protected async shutdown(r: Runtime): Promise<void> { await this.cancelDialogs(r); await this.request(r, 'abort', {}, 500); }
  start(id: string, owner: PiNativeOwner, input: PiNativeStart, authorize: () => Promise<void>, options: PiNativeStartOptions = {}): Promise<PiNativeSnapshot> {
    if (this.branchDestinations.has(id)) return Promise.reject(new Error('Native Pi branch destination is reserved'));
    return this.startRuntime(id, owner, input, authorize, options);
  }
  private runtime(id: string, owner: PiNativeOwner, input: PiNativeStart): Runtime {
    return { children: new PiChildren(), controller: new AbortController(), owner, snapshot: { surfaceId: id, generation: randomUUID(), seq: 0, target: input?.host === 'context' ? undefined : input, phase: 'starting', projection: emptyPiProjection() }, pending: new Map(), attention: new Map(), notifications: {}, writes: Promise.resolve(), closed: false, diagnostics: '', batch: [], dialogs: new Map(), writeTimers: new Set() };
  }
  private startRuntime(id: string, owner: PiNativeOwner, input: PiNativeStart, authorize: () => Promise<void>, options: PiNativeStartOptions,
    fork?: { check(): void; action: symbol }, history?: { item: PiHistoryItem; check(): void }): Promise<PiNativeSnapshot> {
    if (!options || typeof options !== 'object' || Array.isArray(options) || options.restart !== undefined && typeof options.restart !== 'boolean'
      || Object.hasOwn(options, 'sessionFile') && (typeof options.sessionFile !== 'string' || !options.sessionFile)) return Promise.reject(new Error('Invalid native Pi start options'));
    const r = this.runtime(id, owner, input);
    r.action = fork?.action;
    r.branching = !!fork;
    return this.launch(r, input, authorize, !!options.restart, () => {
      if (options.sessionFile !== undefined) {
        if (input?.host === 'context') throw new Error('Resume requires a captured native Pi target');
        this.validateTarget(input);
        validatePiNativeSession(input, options.sessionFile);
        if (!fork && input.host !== 'darwin') this.reserveSession(r, input, options.sessionFile);
      }
    }, async target => {
      if (!fork && options.sessionFile !== undefined && target.host === 'darwin') this.reserveSession(r, target, options.sessionFile);
      this.emit(r, { type: 'runtime_target', target });
      if (options.sessionFile !== undefined && target.host === 'windows' && !await launchDeadline((this.deps.sessionExists ?? piNativeSessionExists)(target, options.sessionFile), this.deps.requestMs ?? 30000)) throw new Error('Native Pi session missing, empty or not a regular file');
      this.checkStarting(r);
      const invocation = await (fork ? this.deps.invocation(target, options.sessionFile, true) : this.deps.invocation(target, options.sessionFile));
      fork?.check();
      if (history) {
        await validatePiHistory(target, history.item, r.controller.signal);
        history.check();
      }
      invocation.env.WMUX_NATIVE_SUBAGENTS = r.children.nonce;
      invocation.env.WMUX_NATIVE_STEER = randomUUID();
      r.steerKey = `wmux:steer:${invocation.env.WMUX_NATIVE_STEER}`;
      return invocation;
    }, async () => {
      const target = r.target!;
      const initialDetailsVersion = r.detailsVersion;
      let state = await this.request(r, 'get_state') as SessionState;
      history?.check();
      if (history && state?.sessionId !== history.item.sessionId) throw new PiSessionIdentityError('Pi session identity changed');
      if (options.sessionFile !== undefined && (typeof state?.sessionFile !== 'string'
        || (this.sessionKey(target, state.sessionFile) === this.sessionKey(target, options.sessionFile)) === !!fork)) throw new PiSessionIdentityError('Native Pi restored a different or missing session');
      if (state?.sessionFile !== undefined && state.sessionFile !== null) {
        const file = this.checkedSessionFile(target, state.sessionFile);
        this.reserveSession(r, target, file);
      }
      this.setConversation(r, state);
      if (!fork && options.sessionFile === undefined && this.deps.modelPreferences) {
        state = await this.applyModelPreferences(r, state);
      }
      this.emit(r, { type: 'initial_state', busy: !!state?.isStreaming || !!state?.isCompacting, model: state?.model });
      for (const event of r.startupEvents ?? []) this.receive(r, event);
      r.startupEvents = undefined;
      await this.loadHistory(r);
      this.checkStarting(r);
      history?.check();
      if (history && !r.snapshot.projection.entries.length) throw new PiSessionIdentityError('Pi restored an empty session');
      r.snapshot.phase = 'live';
      this.emit(r, { type: 'runtime_phase', phase: 'live' });
      if (options.sessionFile === undefined) this.emit(r, { type: 'session_metadata', sessionFile: null });
      await this.updateMetadata(r, state?.sessionFile).catch(error => { if (error instanceof PiSessionIdentityError) throw error; /* An unavailable metadata probe is not a failed launch. */ });
      r.initialized = true;
      await this.refreshDetails(r, initialDetailsVersion === r.detailsVersion ? state as DetailsState : undefined);
      if (r.metadataDirty) this.refreshMetadata(r);
    });
  }
  private async applyModelPreferences(r: Runtime, initial: SessionState, branch?: { source: DetailsState; check(): void }): Promise<SessionState> {
    // Pi rebuilds the runtime on fork, potentially restoring an earlier model. Use the source
    // selection, not the current wmux default, only after the new branch has been verified.
    const preferences = branch ? undefined : this.deps.modelPreferences?.();
    const desired = branch ? modelKey(branch.source.model) : preferences?.defaultModel;
    if (!desired && !preferences?.remember) return initial;
    const conversation = r.conversationVersion, context = r.snapshot.projection.conversation;
    const check = () => {
      if (branch) branch.check(); else this.checkStarting(r);
      if (r.closed || r.stopping || this.records.get(r.snapshot.surfaceId) !== r
        || conversation !== r.conversationVersion || context !== r.snapshot.projection.conversation) throw new Error('Stale Pi conversation');
    };
    let state = initial, dirty = false;
    const readState = async () => {
      const actual = await this.request(r, 'get_state') as SessionState;
      check();
      if (actual?.sessionId !== initial?.sessionId || actual?.sessionFile !== initial?.sessionFile) throw new PiSessionIdentityError('Native Pi model selection changed the session');
      return actual;
    };
    try {
      if (desired && desired !== modelKey(state.model)) {
        const data = await this.request(r, 'get_available_models', {}, Math.min(this.deps.requestMs ?? 30000, 5000)) as { models?: PiModel[] };
        check();
        const preferred = Array.isArray(data?.models) ? data.models.find(model => modelKey(model) === desired) : undefined;
        if (preferred) {
          await this.request(r, 'set_model', { provider: preferred.provider, modelId: preferred.id }, undefined, () => { check(); dirty = true; });
          state = await readState();
          dirty = false;
        }
      }
      const key = modelKey(state.model);
      const level = branch ? key === desired && branch.source.thinkingLevel : key && preferences?.remember && preferences.levels[key];
      if (isThinkingLevel(level) && level !== state.thinkingLevel) {
        const available = await this.request(r, 'get_available_thinking_levels') as { levels?: unknown };
        check();
        if (Array.isArray(available?.levels) && available.levels.includes(level)) {
          await this.request(r, 'set_thinking_level', { level }, undefined, () => { check(); dirty = true; });
        }
      }
    } catch (error) {
      if (error instanceof PiSessionIdentityError) throw error;
      // Optional preferences never turn provider defaults into a failed launch.
    }
    check();
    // Observe clamps and extension changes, including failures after a provider mutation.
    if (dirty) state = await readState();
    if (branch && (modelKey(state.model) !== desired || isThinkingLevel(branch.source.thinkingLevel) && state.thinkingLevel !== branch.source.thinkingLevel)) {
      throw new Error('Pi could not preserve the source model and thinking level on this branch');
    }
    return state;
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
  /** A jump may focus a tab launched through a cwd alias; it never replaces its saved target. */
  private matchesHistoryTarget(target: PiNativeTarget, writer: PiNativeTarget): boolean {
    if (sameNativeTarget(target, writer)) return true;
    if (target.host !== 'darwin' || writer.host !== 'darwin') return false;
    try { return realpathSync.native(writer.cwd) === target.cwd; }
    catch { return false; }
  }
  /** Resolve terminal aliases once per listing, but recheck live writers before every takeover. */
  private terminalWriters(target: PiNativeTarget): Set<string> {
    return new Set(this.deps.terminalSessions?.().map(file => this.sessionKey(target, file)));
  }
  private writer(r: Runtime, key: string): Runtime | undefined {
    for (const other of this.records.values()) {
      if (other !== r && (other.switchingTo === key || other.sessionKey === key && (other.snapshot.phase === 'starting'
        || other.stopping || other.child && (!other.closed || !other.cleanupDone)))) return other;
    }
  }
  private reserveSession(r: Runtime, target: PiNativeTarget, file: string): void {
    const key = this.sessionKey(target, file);
    if (this.writer(r, key) || this.terminalWriters(target).has(key)) throw new PiSessionIdentityError('Native Pi session already has a writer');
    r.sessionKey = key;
  }
  private setConversation(r: Runtime, state: SessionState): boolean {
    const next = { id: typeof state?.sessionId === 'string' ? state.sessionId : undefined, file: typeof state?.sessionFile === 'string' ? this.sessionKey(r.target!, state.sessionFile) : undefined };
    const old = r.conversation;
    if (old && old.id === next.id && old.file === next.file) return false;
    r.conversation = next; r.conversationVersion = (r.conversationVersion ?? 0) + 1;
    if (old) {
      // Both transitions start idle, so any open dialog belongs to the new session.
      const replacing = r.branching || r.resetting;
      const dialogs = replacing ? [...r.snapshot.projection.dialogs] : [];
      if (!replacing) { for (const timer of r.dialogs.values()) clearTimeout(timer); r.dialogs.clear(); }
      r.attention.clear();
      this.invalidateDetails(r);
      // The extension can announce a new conversation and post questions
      // before get_state confirms the session switch. Don't clear them twice.
      if (!r.ask?.rebinding) { r.ask?.staged.clear(); r.children.reset(); }
      this.emit(r, { type: 'conversation_reset', keepQuestions: r.ask?.rebinding });
      for (const dialog of dialogs) this.emit(r, dialog);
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
    // new_session announces a new extension context before its response. The command
    // verifies and publishes that session itself, never a concurrent metadata probe.
    if (r.resetting) return;
    r.metadataDirty = true;
    if (!r.initialized || r.refreshing || !this.currentLive(r)) return;
    r.refreshing = true;
    void (async () => {
      do {
        r.metadataDirty = false;
        const version = r.detailsVersion, conversation = r.conversationVersion;
        const state = await this.request(r, 'get_state') as SessionState;
        if (!this.currentLive(r) || r.resetting) return;
        if (conversation !== r.conversationVersion) continue;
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
    if (r.privateBtw || this.records.get(r.snapshot.surfaceId) !== r) return;
    if (event.type === 'questions_reset' || event.type === 'conversation_reset') this.discardBtw(r);
    if (event.type === 'initial_history' && Array.isArray(event.messages)) {
      event = { ...event, messages: event.messages.map(nativeHistoryRecord) };
    } else if (/^(message_|tool_execution_)/.test(event.type)) {
      event = { ...event };
      for (const key of ['message', 'result', 'partialResult']) {
        if (event[key]) event[key] = nativeHistoryRecord(event[key]);
      }
      const delta = event.assistantMessageEvent as PiRecord | undefined;
      if (delta) event.assistantMessageEvent = { ...delta, partial: nativeHistoryRecord(delta.partial), message: nativeHistoryRecord(delta.message) };
    }
    if (event.type === 'agent_settled' || event.type === 'questions_reset' || event.type === 'conversation_reset') this.releaseTurn(r);
    // Attach and subscribers must never persist an intermediate --fork copy or an
    // unverified RPC branch, including metadata discovered by background refreshes.
    if (event.type === 'session_metadata' && r.branching) { r.stagedSession = event.sessionFile as string | null; return; }
    if (/^(message_|tool_execution_|agent_start|auto_retry_start|compaction_start|thinking_level_changed|queue_update)/.test(event.type)) r.historyVersion = (r.historyVersion ?? 0) + 1;
    // Attach and replay must agree on when an observed child started or settled.
    const message = event.type === 'message_end' ? event.message as PiRecord : undefined;
    if (event.toolName === 'Agent' || event.type === 'subagent_live' || event.type === 'subagent_record'
      || message?.toolName === 'Agent' || message?.customType === 'subagent-notification') {
      event = { ...event, observedAt: Date.now() };
    }
    const seq = ++r.snapshot.seq;
    if (event.type === 'session_metadata') r.snapshot.sessionFile = event.sessionFile as string | null;
    const previous = r.snapshot.projection;
    r.snapshot.projection = reducePiEvent(previous, event, `${r.snapshot.generation}:${seq}`);
    if (event.type === 'btw' || event.type === 'btw_delta') { this.queue(r, seq, event); return; }
    this.declare(r, event);
    this.queue(r, seq, event);
    // Publish the first command output before its reply can reopen the empty-pane picker.
    if (!previous.hasCommandOutput && r.snapshot.projection.hasCommandOutput) this.flush(r);
    this.notify(r, event, previous);
  }
  private resetNotifications(r: Runtime): void {
    this.clearNotificationTimer(r.notifications);
    r.notifications = {};
  }
  private notify(r: Runtime, event: PiRecord, previous: PiNativeSnapshot['projection']): void {
    // Startup/history, replacement branches and private child traffic are not user runs.
    if (!this.deps.notify || !this.currentLive(r) || this.quitting || r.branching || r.ask?.rebinding
      || event.type === 'conversation_reset' || event.type === 'questions_reset') {
      this.resetNotifications(r);
      return;
    }
    const n = r.notifications, projection = r.snapshot.projection;
    const dialog = event.type === 'extension_ui_request' && typeof event.id === 'string'
      && projection.dialogs.some(d => d.id === event.id) && !previous.dialogs.some(d => d.id === event.id);
    const question = event.type === 'question_posted'
      && (previous.questions?.length ?? 0) === (r.ask?.claimedQuestions ?? 0);
    if (dialog || question) this.sendNotification(r, 'Input');
    const progress = /^(agent_(start|end)|auto_retry_start|compaction_start|message_(start|update|end)|tool_execution_(start|update|end)|summarization_retry_attempt_start)$/.test(event.type);
    if (progress) {
      n.settled = false;
      if (event.type === 'message_start' && (event.message as { role?: string })?.role === 'user') n.userRun = true;
    } else if (event.type === 'agent_settled') {
      if (event.aborted === true) { this.resetNotifications(r); return; }
      n.settled = true;
    } else if (event.type === 'queue_update') {
      n.queued = !Array.isArray(event.steering) || !Array.isArray(event.followUp) || event.steering.length > 0 || event.followUp.length > 0;
    } else if (!dialog && !question && !['subagent_live', 'subagent_record', 'dialog_closed', 'questions_sent'].includes(event.type)) return;
    this.clearNotificationTimer(n);
    const ready = () => n.userRun && n.settled && !n.queued && !r.snapshot.projection.busy;
    if (!ready()) return;
    this.scheduleNotification(r, n, () => {
      const current = r.snapshot.projection;
      if (r.branching || r.ask?.rebinding || r.action || r.ask?.sending
        || !ready() || current.dialogs.length || current.questions?.length || r.attention.size
        || current.subagents?.some(child => child.status === 'accepted' || child.status === 'active')
        || [...r.pending.values()].some(p => !p.command.startsWith('get_'))) return;
      n.userRun = false;
      this.sendNotification(r, 'Finished');
    });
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
    if (r.privateBtw && event.type !== 'response') {
      r.privateBtw.receive(event, reply => this.write(r, reply));
      return;
    }
    if (event.type === 'response') {
      // An extension command can finish after its caller's deadline, without a run.
      if (!r.privateBtw && event.command === 'prompt' && event.success === true) { this.invalidateDetails(r); this.refreshMetadata(r); }
      const p = r.pending.get(String(event.id));
      if (!p || p.command === 'steer' && event.command !== p.command) return;
      r.pending.delete(String(event.id)); clearTimeout(p.timer);
      if (event.command !== p.command || typeof event.success !== 'boolean') p.reject(new Error('Invalid Pi RPC reply'));
      else if (event.success) p.resolve(event.data);
      else p.reject(new NativeRpcRejection(String(event.error ?? 'Pi RPC failed')));
    } else {
      if (event.type === 'extension_error' && r.commandFailure && (event.event === 'command' && event.extensionPath === `command:${r.commandFailure.name}`
        || event.event === 'skill_expansion' && r.commandFailure.name.startsWith('skill:'))) {
        r.commandFailure.error = typeof event.error === 'string' ? event.error.slice(0, 10000) : 'Pi command extension failed';
      }
      if (!r.conversation && /^(message_|tool_execution_|entry_appended$)/.test(event.type)) {
        (r.startupEvents ??= []).push(event);
        return;
      }
      if (event.type === 'entry_appended') {
        r.historyVersion = (r.historyVersion ?? 0) + 1;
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
        r.children.reset();
        const rebinding = !!r.ask;
        if (rebinding) this.emit(r, { type: 'questions_reset', reload: r.commandFailure?.name === reloadCommand });
        r.ask = typeof context === 'string' && /^[a-f0-9-]{36}$/i.test(context)
          ? { context, staged: new Map(), seen: new Set(), rebinding } : undefined;
        if (rebinding) this.refreshMetadata(r);
        return;
      }
      if (event.type === 'extension_ui_request' && r.steerKey) {
        if (event.method === 'setStatus' && event.statusKey === r.steerKey) {
          if (r.ask && event.statusText === r.ask.context) this.emit(r, { type: 'steer_ready' });
          return;
        }
        if (event.method === 'input' && event.title === r.steerKey) {
          this.openTurn(r, event);
          return;
        }
      }
      if (event.type === 'extension_ui_request' && r.children.receive(event, r.ask?.context, row => {
        if (!r.closed && !r.stopping) this.emit(r, { type: 'subagent_live', row });
      })) return;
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
      // Pi awaits extension command handlers before replying, but startup hooks also use notify.
      if (event.type === 'extension_ui_request' && event.method === 'notify') {
        event = { ...event, commandOutput: !!r.commandFailure && r.commandFailure.name !== reloadCommand };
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
    r.children.reset();
  }
  private write(r: Runtime, record: PiRecord, beforeWrite?: () => void): Promise<void> {
    const conversation = r.conversationVersion;
    return this.send(r, record, () => {
      if (record.type === 'extension_ui_response' && conversation !== r.conversationVersion) throw new Error('Stale Pi dialog');
      if (record.type !== 'extension_ui_response' && !r.pending.has(String(record.id))) return false;
      beforeWrite?.();
      if (record.type === 'prompt') {
        const n = r.notifications;
        this.clearNotificationTimer(n);
        r.notifications = { userRun: r.snapshot.projection.busy && n.userRun, queued: n.queued };
      } else if (record.type === 'abort' || record.type === 'compact') this.resetNotifications(r);
      return true;
    }, () => {
      // This is handoff to stdin, not acknowledgment that Pi consumed the answer.
      if (!r.privateBtw && record.type === 'extension_ui_response' && conversation === r.conversationVersion && !r.closed && !r.stopping && r.snapshot.phase === 'live') {
        r.attention.delete(String(record.id));
        this.reportStatus(r);
      }
    });
  }
  private request(r: Runtime, type: string, fields: Record<string, unknown> = {}, ms: number | null = this.deps.requestMs ?? 30000, beforeWrite?: () => void, id: string = randomUUID()): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = ms === null ? undefined : setTimeout(() => {
        r.pending.delete(id);
        // Pi can await a startup dialog before reading stdin. Even a submitted answer may still be unread.
        const startupDialog = type === 'get_state' && !r.conversation && r.attention.size > 0;
        reject(new Error(startupDialog ? 'Native Pi startup timed out after an extension dialog' : `Native Pi ${type} deadline`));
      }, ms);
      r.pending.set(id, { resolve, reject, timer, command: type, history: type === 'get_messages' || type === 'get_entries' ? 'pi' : undefined });
      void this.write(r, { ...fields, type, id }, beforeWrite).catch(error => { const p = r.pending.get(id); if (p) { clearTimeout(timer); r.pending.delete(id); reject(error); } });
    });
  }
  private live(id: string, owner: PiNativeOwner): Runtime { const r = this.owned(id, owner); if (r.snapshot.phase !== 'live') throw new Error('Native Pi is not live'); return r; }
  private checkContext(r: Runtime, owner: PiNativeOwner, context: NativeContext): void {
    if (!context || this.owned(r.snapshot.surfaceId, owner) !== r || !this.currentLive(r) || this.quitting
      || context.generation !== r.snapshot.generation || context.conversation !== this.conversation(r)) throw new Error('Stale Pi conversation');
  }
  private discardBtw(r: Runtime): void {
    const side = r.btw;
    if (!side) return;
    r.btw = undefined;
    side.close();
    this.emit(r, { type: 'btw' });
  }

  /** A private runtime uses the same process ledger and shutdown path, but has no renderer surface. */
  async btw(id: string, owner: PiNativeOwner, context: NativeContext, request: NativeBtwRequest, authorize: () => Promise<void>): Promise<NativeBranchResult | void> {
    const parent = this.live(id, owner);
    this.checkContext(parent, owner, context);
    const current = parent.snapshot.projection.btw;
    checkBtw(current, request);
    if (parent.privateBtw || parent.btw?.moving || parent.branching || parent.resetting || parent.ask?.rebinding) throw Error('Pi conversation is changing');
    if (request.op === 'discard') { this.discardBtw(parent); return; }
    const target = parent.target!;
    let side = parent.btw;
    if (side?.stopped) throw Error('Discard the stopped BTW session to start again');
    if (!side) {
      const { model, thinkingLevel } = parent.snapshot.projection;
      if (request.op !== 'ask' || current || !model?.provider || !model.id || !thinkingLevel || !parent.conversation?.id) throw Error('Pi is not ready for BTW');
      const session: PiBtw = new PiBtw(model, thinkingLevel,
        () => parent.btw === session ? parent.snapshot.projection.btw : undefined,
        event => { if (parent.btw === session) this.emit(parent, event); },
        () => { if (this.records.has(session.surface)) void this.stop(session.surface, owner).catch(() => {}); });
      side = parent.btw = session;
    }
    if (request.op === 'stop' && !side.ready) { side.fail('Stopped while opening BTW'); return; }
    const child = current ? this.records.get(side.surface) : this.runtime(side.surface, owner, target);
    if (!child) throw Error('Pi BTW session is not running');
    const check = () => {
      this.checkContext(parent, owner, context);
      if (parent.btw !== side || side.stopped || !sameNativeTarget(parent.target, target)) throw Error('Stale BTW session');
    };
    const rpc = (type: string, fields?: Record<string, unknown>, guard?: () => void) => this.request(child, type, fields, undefined, guard ?? check);
    if (request.op === 'stop') {
      await rpc('abort', {}, () => { check(); checkBtw(parent.snapshot.projection.btw, request); });
      return;
    }
    if (request.op === 'move') {
      const destination = request.destination;
      if (destination === id || this.branchDestinations.has(destination) || this.attachIfPresent(destination, owner)) throw Error('Pi destination is occupied');
      this.branchDestinations.add(destination);
      side.moving = true;
      try {
        await launchDeadline(authorize(), this.deps.requestMs ?? 30000); check();
        const item = { ...await side.save(rpc, check), cwd: target.cwd };
        check();
        const result = await this.startRuntime(destination, owner, target, async () => { check(); await authorize(); check(); },
          { sessionFile: item.id }, undefined, { item, check });
        check();
        const live = this.live(destination, owner);
        if (result.generation !== live.snapshot.generation || live.conversation?.id !== item.sessionId || !sameNativeTarget(live.target, target)) throw Error('Pi BTW destination changed');
        this.discardBtw(parent);
        return { generation: result.generation, conversation: this.conversation(live) };
      } finally { side.moving = false; this.branchDestinations.delete(destination); }
    }
    if (request.op !== 'ask') throw Error('Invalid BTW action');
    const chat = beginBtw(current, request.text);
    this.emit(parent, { type: 'btw', btw: chat });
    this.flush(parent);
    const active = () => {
      check();
      const state = parent.snapshot.projection.btw;
      if (state?.run !== chat.run || !state.busy) throw Error('Stale BTW request');
    };
    try {
      if (!current) {
        // Pi's current model context excludes inactive branches and pre-compaction history.
        const history = await this.request(parent, 'get_messages', {}, undefined, active, `btw-${chat.run}`);
        active();
        const seed = piBtwSeed(history, parent.conversation!.id!);
        child.privateBtw = side;
        child.transient = true;
        await this.launch(child, target, async () => { active(); await authorize(); active(); }, false, active, async folder => {
          const invocation = await this.deps.invocation(folder);
          active();
          Object.assign(invocation.env, { WMUX_NATIVE_BTW: side.nonce, WMUX_BTW_MODEL: `${side.model.provider}/${side.model.id}`, WMUX_BTW_EFFORT: side.effort });
          return invocation;
        }, async () => {
          await side.initialize(rpc, seed, active);
          this.checkStarting(child);
          child.snapshot.phase = 'live';
        });
      }
      await side.ask(rpc, chat, request.text, active);
    } catch (error) {
      if (parent.snapshot.projection.btw?.run === chat.run) side.fail(error);
    }
  }

  private checkSessionIdle(r: Runtime, owner: PiNativeOwner, context: NativeContext): void {
    this.checkContext(r, owner, context);
    const p = r.snapshot.projection;
    if (p.busy || p.dialogs.length || p.questions?.length || r.ask?.rebinding || r.branching || r.children.pendingMutation
      || r.ask?.sending || r.notifications.queued || p.subagents?.some(child => child.status === 'accepted' || child.status === 'active')
      || [...r.pending.values()].some(request => !request.command.startsWith('get_'))) throw new Error('Pi session requires an idle conversation');
  }
  async recent(id: string, owner: PiNativeOwner, context: NativeContext, allFolders: boolean): Promise<NativeHistoryItem[]> {
    const r = this.live(id, owner);
    this.checkSessionIdle(r, owner, context);
    if (typeof allFolders !== 'boolean' || r.action) throw new Error('Invalid Pi history request');
    const listing: NonNullable<Runtime['recent']> = { conversation: context.conversation, history: r.historyVersion, items: [] };
    r.recent = listing;
    const items = await listPiHistory(r.target!, allFolders, r.controller.signal);
    this.checkSessionIdle(r, owner, context);
    if (r.recent !== listing || listing.history !== r.historyVersion) throw new Error('Stale Pi history');
    const terminals = this.terminalWriters(r.target!);
    for (const item of items) {
      const key = this.sessionKey(r.target!, item.id);
      if (key === r.sessionKey) continue;
      const writer = this.writer(r, key);
      if (writer) {
        if (writer.owner.windowId === owner.windowId && writer.owner.webContentsId === owner.webContentsId && this.currentLive(writer)
          && writer.sessionKey === key && writer.target && this.matchesHistoryTarget({ ...r.target!, cwd: item.cwd }, writer.target)) {
          listing.items.push({ ...item, openSurfaceId: writer.snapshot.surfaceId });
        }
      } else if (!terminals.has(key)) listing.items.push(item);
    }
    return listing.items.map(({ id, title, cwd, updatedAt, openSurfaceId }) => ({ id, title, cwd, updatedAt, openSurfaceId }));
  }
  /** Only a main-listed selection may change the captured folder; an idle saved source remains in history. */
  async resumeRecent(id: string, owner: PiNativeOwner, context: NativeContext, session: string, authorize: () => Promise<void>, destination = id): Promise<void> {
    const r = this.live(id, owner);
    this.checkSessionIdle(r, owner, context);
    const listing = r.recent, item = listing?.items.find(row => row.id === session);
    if (!item || item.openSurfaceId || listing?.conversation !== context.conversation || r.action || r.launch || !destination || typeof destination !== 'string'
      || this.branchDestinations.has(destination) || destination !== id && this.attachIfPresent(destination, owner)) throw new Error('Invalid Pi session selection');
    const target = { ...r.target!, cwd: item.cwd };
    this.validateTarget(target);
    validatePiNativeSession(target, session);
    const key = this.sessionKey(target, session);
    const checkSource = () => {
      this.checkSessionIdle(r, owner, context);
      if (r.recent !== listing || listing.history !== r.historyVersion) throw new Error('Stale Pi history');
    };
    const check = () => {
      if (destination !== id) checkSource();
      if (this.terminalWriters(target).has(key)) throw new PiSessionIdentityError('Pi session is active in a terminal');
    };
    check();
    if (this.writer(r, key)) throw new PiSessionIdentityError('Native Pi session already has a writer');
    r.switchingTo = key;
    const action = r.action = Symbol('resume');
    this.branchDestinations.add(destination);
    try {
      await launchDeadline(authorize(), this.deps.requestMs ?? 30000);
      checkSource();
      if (destination === id) await validatePiHistory(target, item, r.controller.signal);
      const state = await this.request(r, 'get_state') as SessionState;
      checkSource();
      const file = state.sessionFile == null ? undefined : this.sessionKey(r.target!, this.checkedSessionFile(r.target!, state.sessionFile));
      if (state.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0
        || !Number.isSafeInteger(state.messageCount) || state.messageCount! < 0
        || !state.sessionId || state.sessionId !== r.conversation?.id || file !== r.conversation.file) throw new Error('Pi conversation changed');
      if (destination === id && (state.messageCount! > 0 || r.snapshot.projection.entries.length)) {
        if (typeof state.sessionFile !== 'string' || !await launchDeadline((this.deps.sessionExists ?? piNativeSessionExists)(r.target!, state.sessionFile), this.deps.requestMs ?? 30000)) {
          throw new Error('Pi conversation changed or is not persisted');
        }
        checkSource();
      }
      check();
      if (destination === id) {
        await this.stop(id, owner, false);
        if (r.destructive || this.records.get(id) !== r) throw new Error('Pi tab closed');
      }
      // Transfer the reservation into the destination launch without yielding to another writer.
      r.switchingTo = undefined;
      const next = await this.startRuntime(destination, owner, target, async () => { await authorize(); check(); },
        { sessionFile: session, restart: destination === id }, undefined, { item, check });
      try {
        check();
        if (next.phase !== 'live' || !next.sessionFile || this.sessionKey(target, next.sessionFile) !== key || !sameNativeTarget(next.target, target)) {
          throw new PiSessionIdentityError('Native Pi restored a different or missing session');
        }
      } catch (error) {
        await this.stop(destination, owner, false).catch(() => {});
        throw error;
      }
    } finally {
      this.branchDestinations.delete(destination);
      r.switchingTo = undefined;
      if (r.action === action) r.action = undefined;
    }
  }
  async inspectChild(id: string, owner: PiNativeOwner, context: NativeContext, token: string, imageId?: string): Promise<PiChildTranscript> {
    const result = await this.childRequest(id, owner, context, token, 'inspect', undefined, imageId);
    if (typeof result === 'boolean') throw new Error('Invalid child transcript');
    return result;
  }
  async childAction(id: string, owner: PiNativeOwner, context: NativeContext, token: string, op: PiChildAction, message?: string): Promise<boolean> {
    if (!['stop', 'steer', 'resume'].includes(op) || (op === 'stop' ? message !== undefined : typeof message !== 'string' || !message.trim() || message.length > 16384)) throw new Error('Invalid Pi child action');
    return await this.childRequest(id, owner, context, token, op, message) === true;
  }
  private async childRequest(id: string, owner: PiNativeOwner, context: NativeContext, token: string, op: PiChildAction | 'inspect', message?: string, imageId?: string) {
    const r = this.live(id, owner), ask = r.ask;
    if (!ask) throw new Error('Missing Pi child channel');
    const check = (requireAction = true) => {
      this.checkContext(r, owner, context);
      if (requireAction && op !== 'inspect' && r.action) throw new Error('Native Pi action already in progress');
      const row = r.snapshot.projection.subagents?.find(a => a.token === token);
      if (r.ask !== ask || ask.rebinding || r.branching || typeof token !== 'string' || !row
        || requireAction && !(op === 'inspect' ? row.inspect : row.actions?.includes(op))) throw new Error('Stale Pi child');
    };
    check();
    const result = await r.children.request(ask.context, token, op, message, (event, claim) => this.write(r, event, () => { check(); claim(); }), imageId);
    // An accepted stop or resume can retire its own capability before the reply arrives.
    check(op === 'inspect');
    return result;
  }
  /** The private Pi input holds only the steering poll, never a user dialog or Stop. */
  private openTurn(r: Runtime, event: PiRecord): void {
    const input = event.id, { steerRun: run, steerByTurn } = r.snapshot.projection;
    if (typeof input !== 'string' || !/^[a-f0-9-]{36}$/i.test(input) || r.boundary?.input === input) return;
    if (!this.currentLive(r) || !steerByTurn || !run || run === r.abortingRun || !r.ask || event.placeholder !== r.ask.context || r.boundary) {
      void this.write(r, { type: 'extension_ui_response', id: input, cancelled: true }).catch(() => {});
      return;
    }
    const token = randomUUID();
    // Keep an unresponsive renderer off the critical path. A claim may take
    // longer to write than to receive, especially with several large images.
    const timer = setTimeout(() => this.releaseTurn(r), 500);
    r.boundary = { input, token, run, timer, deadline: Date.now() + 2500, count: 0 };
    this.emit(r, { type: 'steer_boundary', token });
    this.flush(r);
  }
  private releaseTurn(r: Runtime): void {
    const boundary = r.boundary;
    if (!boundary || boundary.writing) return;
    clearTimeout(boundary.timer);
    r.boundary = undefined;
    this.emit(r, { type: 'steer_boundary' });
    if (this.currentLive(r)) void this.write(r, { type: 'extension_ui_response', id: boundary.input, cancelled: true }).catch(() => {});
  }
  async steerTurn(id: string, owner: PiNativeOwner, context: NativeContext, token: string, draft: PiTurnDraft | undefined, authorize: () => void): Promise<PiTurnResult> {
    const r = this.owned(id, owner), boundary = r.boundary;
    if (!boundary || !token || boundary.token !== token) return { written: false };
    boundary.token = undefined;
    const missed = new Error('Missed Pi steering poll');
    let written = false;
    try {
      if (!draft) return { written };
      const check = () => {
        this.checkContext(r, owner, context);
        const p = r.snapshot.projection;
        if (r.boundary !== boundary || r.abortingRun === boundary.run || Date.now() >= boundary.deadline || context.turnId !== boundary.run || p.steerRun !== boundary.run
          || r.action || r.ask?.rebinding || r.ask?.sending || p.dialogs.length) throw missed;
        authorize();
      };
      check();
      const { text } = draft;
      if (typeof text !== 'string' || (!text.trim() && !draft.images) || text.length > 1_000_000 || /^\/[^\s/\\]+(?:\s|$)/.test(text)) throw Error('Invalid Pi steer');
      const images = draft.images === undefined ? undefined : promptScreenshots(draft.images).map(image => ({ type: 'image', ...image }));
      // Unlike prompt, steer cannot start a fresh run if an asynchronous input
      // handler finishes after the poll has timed out. Never replay a lost ACK.
      const reply = this.request(r, 'steer', { message: text, images }, null, () => {
        check(); boundary.writing = written = true;
      });
      // A third-party input hook can wait for a human. Time out the caller,
      // not the RPC: keep the branch fenced until Pi actually replies or exits.
      let expired = false, timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(Error('Native Pi steer deadline')); }, this.deps.requestMs ?? 30000);
      });
      const result = await Promise.race([deadline, reply.finally(() => {
        clearTimeout(timer);
        boundary.writing = false;
        if (expired && r.boundary === boundary) this.releaseTurn(r);
      })]) as { disposition?: unknown };
      if (result?.disposition !== 'queued' && result?.disposition !== 'handled') throw Error('Invalid Pi steering reply');
      if (draft.more && ++boundary.count < 32 && r.boundary === boundary && Date.now() < boundary.deadline) {
        // Only ask about the drain mode when another draft can share this poll.
        const all = boundary.count > 1 || await this.request(r, 'get_state', {}, 500).then(s => (s as { steeringMode?: string })?.steeringMode === 'all', () => false);
        if (all && r.boundary === boundary && Date.now() < boundary.deadline && r.snapshot.projection.steerRun === boundary.run) {
          clearTimeout(boundary.timer);
          boundary.timer = setTimeout(() => this.releaseTurn(r), Math.min(500, boundary.deadline - Date.now()));
          boundary.token = randomUUID();
          return { written, next: boundary.token };
        }
      }
      return { written };
    } catch (error) {
      if (error === missed) return { written: false };
      return { written, rejected: error instanceof NativeRpcRejection, error: String(error) };
    } finally {
      if (r.boundary === boundary && !boundary.token) this.releaseTurn(r);
    }
  }
  async prompt(id: string, owner: PiNativeOwner, message: string, screenshots?: PiScreenshots, context?: NativeContext, onWrite?: () => void): Promise<PiPromptDisposition> {
    const r = this.live(id, owner);
    if (typeof message !== 'string' || (!message.trim() && screenshots === undefined) || message.length > 1000000) throw new Error('Invalid Pi prompt');
    const check = () => {
      if (context) {
        this.checkContext(r, owner, context);
        if (context.turnId !== r.snapshot.projection.steerRun) throw new Error('Stale Pi run');
      }
      if (screenshots) this.checkContext(r, owner, screenshots);
    };
    check();
    const images = screenshots === undefined ? undefined : promptScreenshots(screenshots.images).map(image => ({ type: 'image', ...image }));
    if (images && !images.length) throw new Error('Invalid screenshots');
    return this.sendPrompt(r, message, () => { check(); onWrite?.(); }, images);
  }
  private async sendPrompt(r: Runtime, message: string, beforeWrite?: () => void, images?: { type: string; data: string; mimeType: string }[]): Promise<PiPromptDisposition> {
    if (r.action) throw new Error('Native Pi action already in progress');
    const data = await this.request(r, 'prompt', { message, streamingBehavior: 'steer', ...(images && { images }) }, undefined, () => {
      if (r.action) throw new Error('Native Pi action already in progress');
      beforeWrite?.();
    }) as { disposition?: PiPromptDisposition };
    const disposition = data?.disposition;
    if (disposition !== 'started' && disposition !== 'queued' && disposition !== 'handled') throw new Error('Invalid Pi prompt disposition');
    return disposition;
  }
  async commands(id: string, owner: PiNativeOwner, context: NativeContext): Promise<NativeCommand[]> {
    const commands = await this.catalog(this.live(id, owner), owner, context);
    return [...builtins, ...commands.filter(c => c.name !== reloadCommand && !builtins.some(b => b.name === c.name))];
  }
  private async catalog(r: Runtime, owner: PiNativeOwner, context: NativeContext): Promise<NativeCommand[]> {
    this.checkContext(r, owner, context);
    const data = await this.request(r, 'get_commands') as { commands?: unknown };
    this.checkContext(r, owner, context);
    if (!Array.isArray(data?.commands)) throw new Error('Invalid Pi command catalog');
    const commands: NativeCommand[] = [];
    const seen = new Set<string>(), ambiguous = new Set<string>();
    for (const raw of data.commands) {
      if (!raw || typeof raw.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(raw.name)
        || raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 10000)
        || !['extension', 'prompt', 'skill'].includes(raw.source)) continue;
      if (seen.has(raw.name)) ambiguous.add(raw.name);
      seen.add(raw.name);
      commands.push({ name: raw.name, description: raw.description ?? '', source: raw.source });
    }
    return commands.filter(command => !ambiguous.has(command.name));
  }
  private currentSession(r: Runtime, state: SessionState) {
    const file = state?.sessionFile == null ? undefined : this.checkedSessionFile(r.target!, state.sessionFile);
    if (typeof state?.sessionId !== 'string' || !state.sessionId || state.sessionId !== r.conversation?.id
      || (file && this.sessionKey(r.target!, file)) !== r.conversation.file) throw new Error('Stale Pi session');
    return { id: state.sessionId, file };
  }
  async command(id: string, owner: PiNativeOwner, context: NativeContext, text: string): Promise<void> {
    const r = this.live(id, owner);
    this.checkContext(r, owner, context);
    if (typeof text !== 'string' || text.length > 1000000) throw new Error('Invalid Pi command');
    const parsed = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!parsed) throw new Error('Invalid Pi command');
    if (r.action || r.commandFailure) throw new Error('Native Pi action already in progress');
    const action = r.action = Symbol('command');
    const check = () => {
      this.checkContext(r, owner, context);
      if (r.action !== action || context.turnId !== r.snapshot.projection.steerRun) throw new Error('Stale Pi command');
    };
    const handoff = () => { check(); r.action = undefined; };
    try {
      const name = parsed[1];
      const builtin = builtins.find(item => item.name === name);
      if (builtin && name !== 'compact' && parsed[2]) throw new Error(`Usage: /${name}`);
      if (name === 'session') {
        const state = await this.request(r, 'get_state') as SessionState;
        check();
        const session = this.currentSession(r, state);
        this.emit(r, { type: 'extension_ui_request', method: 'notify', notifyType: 'info', commandOutput: true, message: [session.id, session.file].filter(Boolean).join('\n') });
        return;
      }
      if (name === 'new' || name === 'reload') {
        const idle = () => {
          check();
          const p = r.snapshot.projection;
          if (p.busy || p.dialogs.length || p.questions?.length || r.ask?.sending || r.ask?.rebinding || r.notifications.queued || r.children.pendingMutation
            || p.subagents?.some(child => child.status === 'accepted' || child.status === 'active')) throw new Error(`/${name} requires an idle conversation`);
        };
        idle();
        if ([...r.pending.values()].some(p => !p.command.startsWith('get_'))) throw new Error(`/${name} requires an idle conversation`);
        if (name === 'reload' && !(await this.catalog(r, owner, context)).some(c => c.source === 'extension' && c.name === reloadCommand)) throw new Error('Native Pi reload is unavailable');
        const state = await this.request(r, 'get_state') as SessionState;
        idle();
        this.currentSession(r, state);
        if (state.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0) throw new Error(`/${name} requires an idle conversation`);
        return await this.transition(r, name, idle);
      }
      const command = builtin ?? (await this.commands(id, owner, context)).find(item => item.name === name);
      check();
      if (!command) throw new Error('Unsupported Pi command');
      if (command.name === 'compact') {
        this.branchIdle(r);
        if ([...r.pending.values()].some(p => !p.command.startsWith('get_'))) throw new Error('Pi compaction requires an idle conversation');
        const state = await this.request(r, 'get_state') as SessionState;
        check(); this.branchIdle(r);
        if (state?.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0) throw new Error('Pi compaction requires an idle conversation');
      }
      r.commandFailure = { name: command.name };
      // Extension preflight may wait on an interactive dialog indefinitely. Only
      // explicit catalog commands waive the RPC response deadline; stdin stays bounded.
      if (command.name === 'compact') await this.request(r, 'compact', parsed[2] ? { customInstructions: parsed[2] } : {}, null, () => { this.branchIdle(r); handoff(); });
      else {
        const data = await this.request(r, 'prompt', { message: '/' + parsed[1] + (parsed[2] ? ' ' + parsed[2] : ''), streamingBehavior: 'steer' }, null, handoff) as { disposition?: unknown };
        if (!['started', 'queued', 'handled'].includes(String(data?.disposition))) throw new Error('Invalid Pi prompt disposition');
      }
      if (r.commandFailure.error) throw new Error(r.commandFailure.error);
    } finally { if (r.action === action) r.action = undefined; r.commandFailure = undefined; }
  }
  private async transition(r: Runtime, name: 'new' | 'reload', idle: () => void): Promise<void> {
    const previous = r.conversation!;
    const before = r.snapshot.projection;
    let written = false;
    const beforeWrite = () => { idle(); written = true; r.resetting = name === 'new'; };
    const deadline = this.deps.requestMs ?? 120000;
    try {
      if (name === 'reload') {
        r.commandFailure = { name: reloadCommand };
        const data = await this.request(r, 'prompt', { message: '/' + reloadCommand }, deadline, beforeWrite) as { disposition?: unknown };
        if (data?.disposition !== 'handled') throw new Error('Pi did not handle reload');
        written = false;
        if (r.commandFailure.error) throw new Error(r.commandFailure.error);
        return;
      }
      const result = await this.request(r, 'new_session', {}, deadline, beforeWrite) as { cancelled?: unknown };
      if (result?.cancelled === true) { written = false; throw new Error('New Pi session cancelled'); }
      if (result?.cancelled !== false) throw new Error('Invalid Pi new_session response');
      const state = await this.request(r, 'get_state') as SessionState;
      if (!this.currentLive(r) || typeof state?.sessionId !== 'string' || !state.sessionId || state.sessionId === previous.id
        || !Number.isSafeInteger(state.messageCount) || state.messageCount! < 0) throw new Error('Pi did not start a new session');
      if (state.sessionFile != null) {
        const file = this.checkedSessionFile(r.target!, state.sessionFile);
        if (this.sessionKey(r.target!, file) === previous.file) throw new Error('Pi reused the previous session file');
        this.reserveSession(r, r.target!, file);
      } else r.sessionKey = undefined;
      r.recent = undefined;
      const started = r.snapshot.projection;
      this.setConversation(r, state);
      if (r.ask) r.ask.rebinding = false;
      this.emit(r, { type: 'initial_state', busy: !!state.isStreaming || !!state.isCompacting, model: state.model });
      // A session_start hook can publish UI before new_session returns. Keep only
      // updates made during this transition, not the previous conversation's notices.
      for (const s of started.statuses ?? []) if (!before.statuses?.includes(s)) {
        this.emit(r, { type: 'extension_ui_request', method: 'setStatus', statusKey: s.key, statusText: s.text });
      }
      for (const n of started.notifications ?? []) if (!before.notifications?.includes(n)) {
        this.emit(r, { type: 'extension_ui_request', method: 'notify', notifyType: n.kind, message: n.message });
      }
      if (state.messageCount) {
        await this.loadHistory(r);
        await this.updateMetadata(r, state.sessionFile);
      }
      void this.refreshDetails(r, state);
    } catch (error) {
      // A timed-out transition may still be running. Never interleave a second prompt.
      if (written && this.currentLive(r)) { this.fail(r, error); await this.stop(r.snapshot.surfaceId, r.owner, false).catch(() => {}); }
      throw error;
    } finally {
      r.resetting = false;
      if (name === 'new' && !written && this.currentLive(r)) this.refreshMetadata(r);
    }
  }
  private commitBranchMetadata(r: Runtime): void {
    const sessionFile = r.stagedSession;
    r.stagedSession = undefined; r.branching = false;
    if (sessionFile !== undefined) this.emit(r, { type: 'session_metadata', sessionFile });
  }
  private branchIdle(r: Runtime): void {
    if (!this.currentLive(r) || this.quitting || r.snapshot.projection.busy || r.snapshot.projection.dialogs.length || r.snapshot.projection.questions?.length || r.ask?.sending) throw new Error('Pi branching requires an idle conversation');
  }
  private branchState(r: Runtime, state: SessionState): { id: string; file: string } {
    if (state?.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0
      || typeof state.sessionId !== 'string' || !state.sessionId || typeof state.sessionFile !== 'string') throw new Error('Pi branching requires a saved idle session');
    const file = this.checkedSessionFile(r.target!, state.sessionFile);
    if (r.conversation?.id !== state.sessionId || r.conversation.file !== this.sessionKey(r.target!, file)) throw new Error('Stale Pi session');
    return { id: state.sessionId, file };
  }
  async branch(id: string, owner: PiNativeOwner, request: NativeBranchRequest, authorize: () => Promise<void>): Promise<NativeBranchResult> {
    const source = this.live(id, owner);
    this.checkContext(source, owner, request);
    if (!request || typeof request.entryId !== 'string' || !request.entryId || typeof request.destination !== 'string' || !request.destination) throw new Error('Invalid Pi branch request');
    this.branchIdle(source);
    if (source.action || [...source.pending.values()].some(p => !p.command.startsWith('get_'))) throw new Error('Native Pi action already in progress');
    const adjacent = request.destination !== id;
    if (adjacent && (this.branchDestinations.has(request.destination) || this.attachIfPresent(request.destination, owner))) throw new Error('Native Pi branch destination is occupied');
    const action = source.action = Symbol('branch'); source.branching = true;
    this.resetNotifications(source);
    if (adjacent) this.branchDestinations.add(request.destination);
    const version = source.conversationVersion, history = source.historyVersion, target = structuredClone(source.target!);
    const checkSource = () => {
      this.checkContext(source, owner, request); this.branchIdle(source);
      if (source.action !== action || version !== source.conversationVersion || history !== source.historyVersion || !sameNativeTarget(target, source.target)) throw new Error('Stale Pi branch source');
    };
    let destination = source, created = false, written = false;
    let copiedVersion: number | undefined, copiedHistory: number | undefined, copiedContext: string | undefined;
    try {
      await launchDeadline(authorize(), this.deps.requestMs ?? 30000); checkSource();
      const sourceState = await this.request(source, 'get_state') as SessionState;
      const original = this.branchState(source, sourceState);
      checkSource();
      const chain = piActiveChain(await this.request(source, 'get_entries'));
      checkSource();
      const boundary = piBranchBoundary(chain, source.snapshot.projection.entries, request.entryId);
      if (boundary.retained.some(entry => entry.type === 'label')) throw new Error('Pi cannot safely preserve labeled branch boundaries');
      // Draft images pass the same byte/type limits as an ordinary composer upload.
      if (boundary.draft?.images) promptScreenshots(boundary.draft.images);
      const revalidateState = async () => {
        const state = this.branchState(source, await this.request(source, 'get_state') as SessionState);
        checkSource();
        if (state.id !== original.id || this.sessionKey(target, state.file) !== this.sessionKey(target, original.file)) throw new Error('Stale Pi session');
      };
      await revalidateState();
      if (!await launchDeadline((this.deps.sessionExists ?? piNativeSessionExists)(target, original.file), this.deps.requestMs ?? 30000)) throw new Error('Native Pi branch source is not persisted');
      checkSource();
      if (adjacent) {
        await this.startRuntime(request.destination, owner, target, async () => { checkSource(); await authorize(); checkSource(); }, { sessionFile: original.file }, { check: checkSource, action });
        destination = this.live(request.destination, owner); created = true;
        checkSource();
        if (!sameNativeTarget(target, destination.target) || destination.conversation?.id === original.id) throw new Error('Pi fork did not create an independent session');
        copiedVersion = destination.conversationVersion; copiedHistory = destination.historyVersion; copiedContext = destination.snapshot.projection.conversation;
        if (!samePiEntries(chain, piActiveChain(await this.request(destination, 'get_entries')))) throw new Error('Pi fork did not preserve the active branch IDs');
        await revalidateState();
      }
      const beforeState = await this.request(destination, 'get_state') as SessionState;
      const before = this.branchState(destination, beforeState);
      const inherit = (state: SessionState) => this.applyModelPreferences(destination, state, { source: sourceState, check: () => {
        if (adjacent) checkSource();
        if (!this.currentLive(destination) || destination.action !== action || !sameNativeTarget(target, destination.target)
          || destination.conversation?.id !== state.sessionId) throw new Error('Stale Pi branch destination');
      } });
      if (adjacent && (copiedVersion !== destination.conversationVersion || copiedHistory !== destination.historyVersion
        || copiedContext !== destination.snapshot.projection.conversation)) throw new Error('Pi copied branch changed during validation');
      if (adjacent && boundary.type === 'clone') {
        // --fork already copied the validated active tip to its own file; cloning
        // that child again would create a redundant intermediate session.
        checkSource();
        if (!this.currentLive(destination) || destination.action !== action || !sameNativeTarget(target, destination.target)) throw new Error('Stale Pi branch destination');
        const inherited = await inherit(beforeState);
        if (inherited !== beforeState) await this.refreshDetails(destination, inherited);
        checkSource();
        if (!this.currentLive(destination) || destination.action !== action || destination.conversation?.id !== before.id) throw new Error('Stale Pi branch destination');
        this.commitBranchMetadata(destination);
        return { generation: destination.snapshot.generation, conversation: destination.snapshot.projection.conversation ?? destination.snapshot.generation };
      }
      const destinationVersion = destination.conversationVersion, destinationHistory = destination.historyVersion, destinationContext = destination.snapshot.projection.conversation;
      const check = () => {
        if (adjacent) checkSource();
        else this.checkContext(destination, owner, request);
        this.branchIdle(destination);
        if (this.owned(request.destination, owner) !== destination || destination.action !== action
          || destinationVersion !== destination.conversationVersion || destinationHistory !== destination.historyVersion || destinationContext !== destination.snapshot.projection.conversation
          || !sameNativeTarget(target, destination.target)) throw new Error('Stale Pi branch destination');
      };
      check();
      const result = await this.request(destination, boundary.type, boundary.entryId ? { entryId: boundary.entryId } : {}, undefined, () => { check(); written = true; }) as { cancelled?: unknown };
      if (result?.cancelled === true) { written = false; throw new Error('Pi branch was cancelled'); }
      if (result?.cancelled !== false) throw new Error('Invalid Pi branch response');
      const state = await this.request(destination, 'get_state') as SessionState;
      if (!this.currentLive(destination) || this.owned(request.destination, owner) !== destination || destination.action !== action
        || !sameNativeTarget(target, destination.target) || typeof state.sessionId !== 'string' || state.sessionId === before.id
        || typeof state.sessionFile !== 'string' || this.sessionKey(target, this.checkedSessionFile(target, state.sessionFile)) === this.sessionKey(target, before.file)
        || state.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0) throw new Error('Pi did not create a new idle branch');
      assertPiBranchRetained(boundary.retained, piActiveChain(await this.request(destination, 'get_entries')));
      const confirmed = await this.request(destination, 'get_state') as SessionState;
      if (confirmed?.sessionId !== state.sessionId || confirmed.sessionFile !== state.sessionFile) throw new Error('Pi branch changed during validation');
      if (adjacent) checkSource();
      if (!this.currentLive(destination) || destination.action !== action) throw new Error('Stale Pi branch destination');
      this.reserveSession(destination, target, state.sessionFile);
      this.setConversation(destination, state);
      const inherited = await inherit(confirmed);
      this.emit(destination, { type: 'initial_state', busy: false, model: inherited.model });
      await this.loadHistory(destination);
      await this.updateMetadata(destination, state.sessionFile);
      await this.refreshDetails(destination, inherited);
      if (!this.currentLive(destination) || this.owned(request.destination, owner) !== destination || destination.action !== action
        || destination.conversation?.id !== state.sessionId || destination.conversation.file !== this.sessionKey(target, state.sessionFile)) throw new Error('Stale Pi branch destination');
      this.commitBranchMetadata(destination);
      return { generation: destination.snapshot.generation, conversation: destination.snapshot.projection.conversation ?? destination.snapshot.generation, ...(boundary.draft && { draft: boundary.draft }) };
    } catch (error) {
      // A sent fork with an ambiguous outcome must not leave a writable pane at an
      // unverified conversation. The original session file remains Pi-owned and untouched.
      if (written) { this.fail(destination, error); await this.stop(destination.snapshot.surfaceId, owner, false).catch(() => {}); }
      else if (created) await this.stop(request.destination, owner).catch(() => {});
      throw error;
    } finally {
      if (source.action === action) {
        source.action = undefined;
        if (adjacent || !written) this.commitBranchMetadata(source);
        else { source.branching = false; source.stagedSession = undefined; }
      }
      if (destination.action === action) { destination.action = undefined; destination.branching = false; destination.stagedSession = undefined; }
      if (adjacent) this.branchDestinations.delete(request.destination);
    }
  }
  /** Retire only the observed questions. Dismissing a nonblocking form never writes to Pi. */
  discardQuestions(id: string, owner: PiNativeOwner, context: NativeContext, requestIds: string[]): void {
    const r = this.live(id, owner);
    this.checkContext(r, owner, context);
    const questions = r.snapshot.projection.questions;
    if (!r.ask || r.ask.sending || r.ask.rebinding || !questions?.length || !Array.isArray(requestIds)
      || questions.length !== requestIds.length || questions.some((q, i) => q.id !== requestIds[i])) throw new Error('Stale Pi question batch');
    this.emit(r, { type: 'questions_discarded' });
  }
  async answerQuestions(id: string, owner: PiNativeOwner, generation: string, conversation: string, answers: PiQuestionAnswer[]): Promise<PiPromptDisposition> {
    const r = this.live(id, owner);
    const ask = r.ask;
    const current = () => this.currentLive(r) && !this.quitting && ask === r.ask && generation === r.snapshot.generation
      && conversation === (r.snapshot.projection.conversation ?? generation);
    if (!ask || ask.sending || !current()) throw new Error('Stale Pi question batch');
    const questions = r.snapshot.projection.questions ?? [];
    const { message, images } = questionPrompt(questions, answers, ask.context);
    const attachments = images.length ? promptScreenshots(images).map(image => ({ type: 'image', ...image })) : undefined;
    // Claim synchronously. An arrival after this click belongs to the next batch.
    ask.sending = true;
    ask.claimedQuestions = questions.length;
    let written = false;
    try {
      const disposition = await this.sendPrompt(r, message, () => {
        if (!current()) throw new Error('Stale Pi question batch');
        written = true;
      }, attachments);
      if (disposition === 'handled') written = false;
      return disposition;
    } catch (error) {
      if (error instanceof NativeRpcRejection) written = false;
      if (written) throw new Error('Pi answer delivery unknown. Check the conversation before replying manually.', { cause: error });
      throw error;
    } finally {
      ask.sending = false;
      ask.claimedQuestions = undefined;
      // Never replay an ambiguous write, or retire questions from a replacement branch.
      if (written && current()) this.emit(r, { type: 'questions_sent', count: questions.length });
    }
  }
  async abort(id: string, owner: PiNativeOwner): Promise<void> {
    const r = this.live(id, owner);
    const run = r.abortingRun = r.snapshot.projection.steerRun;
    this.resetNotifications(r);
    try { await this.cancelDialogs(r); await this.request(r, 'abort'); }
    catch (error) { if (r.abortingRun === run) r.abortingRun = undefined; throw error; }
  }
  async models(id: string, owner: PiNativeOwner): Promise<PiModel[]> {
    const data = await this.request(this.live(id, owner), 'get_available_models') as { models: PiModel[] };
    if (!Array.isArray(data?.models)) throw new Error('Invalid Pi model list');
    return data.models;
  }
  private modelGuard(r: Runtime, context?: NativeContext): (expected?: string) => void {
    if (context) this.checkContext(r, r.owner, context);
    const version = r.modelVersion = (r.modelVersion ?? 0) + 1;
    const conversation = r.conversationVersion, observedContext = r.snapshot.projection.conversation;
    return expected => {
      if (context) this.checkContext(r, r.owner, context);
      if (!this.currentLive(r) || this.quitting || r.action || version !== r.modelVersion
        || conversation !== r.conversationVersion || observedContext !== r.snapshot.projection.conversation
        || expected !== undefined && expected !== modelKey(r.snapshot.projection.model)) throw new Error('Stale Pi model selection');
    };
  }
  private recordModel(r: Runtime): void {
    const { model, thinkingLevel, thinkingLevels } = r.snapshot.projection;
    const key = modelKey(model);
    if (key) this.deps.recordModel?.(key, isThinkingLevel(thinkingLevel) && thinkingLevels?.includes(thinkingLevel) ? thinkingLevel : undefined);
  }
  async setModel(id: string, owner: PiNativeOwner, provider: string, modelId: string, context?: NativeContext): Promise<PiModel> {
    if (typeof provider !== 'string' || typeof modelId !== 'string' || !provider || !modelId) throw new Error('Invalid model');
    const r = this.live(id, owner);
    if (r.action) throw new Error('Native Pi action already in progress');
    const check = this.modelGuard(r, context), previous = modelKey(r.snapshot.projection.model), key = nativeModelKey(provider, modelId);
    this.invalidateDetails(r);
    let model: PiModel;
    try {
      model = await this.request(r, 'set_model', { provider, modelId }, undefined, () => check(previous)) as PiModel;
      check();
      if (modelKey(model) !== key) throw new Error('Invalid Pi model selection');
      this.emit(r, { type: 'model_changed', model });
    } finally {
      if (this.currentLive(r)) await this.refreshDetails(r).catch(() => {});
    }
    check(key);
    const preferences = this.deps.modelPreferences?.(), projection = r.snapshot.projection;
    const level = preferences?.remember ? preferences.levels[key] : undefined;
    if (isThinkingLevel(level) && projection.thinkingLevels?.includes(level) && projection.thinkingLevel !== level) {
      try {
        await this.request(r, 'set_thinking_level', { level }, undefined, () => check(key));
      } catch { /* A remembered level is optional; the explicit model selection still succeeded. */ }
      finally { if (this.currentLive(r)) await this.refreshDetails(r).catch(() => {}); }
      check(key);
    }
    this.deps.recordModel?.(key);
    return model;
  }
  async setThinking(id: string, owner: PiNativeOwner, level: PiThinkingLevel, context?: NativeContext): Promise<void> {
    const r = this.live(id, owner);
    if (!isThinkingLevel(level)) throw new Error('Invalid Pi thinking level');
    if (r.action) throw new Error('Native Pi action already in progress');
    const check = this.modelGuard(r, context), key = modelKey(r.snapshot.projection.model);
    this.invalidateDetails(r);
    try {
      await this.request(r, 'set_thinking_level', { level }, undefined, () => check(key));
      check(key);
    } finally {
      if (this.currentLive(r)) await this.refreshDetails(r).catch(() => {});
    }
    check(key);
    if (key) this.recordModel(r);
  }
  async dialog(id: string, owner: PiNativeOwner, generation: string, requestId: string, answer: { cancelled?: boolean; value?: string; confirmed?: boolean }): Promise<void> {
    const r = this.owned(id, owner);
    const dialog = r.snapshot.projection.dialogs.find(d => d.id === requestId);
    if (r.closed || r.stopping || this.quitting || !['starting', 'live'].includes(r.snapshot.phase)
      || r.snapshot.generation !== generation || !dialog) throw new Error('Stale Pi dialog');
    const fields = answer?.cancelled === true ? { cancelled: true } : dialog.method === 'confirm' && typeof answer?.confirmed === 'boolean' ? { confirmed: answer.confirmed } : dialog.method !== 'confirm' && typeof answer?.value === 'string' ? { value: answer.value } : undefined;
    if (!fields) throw new Error('Invalid Pi dialog answer');
    clearTimeout(r.dialogs.get(requestId)); r.dialogs.delete(requestId);
    this.emit(r, { type: 'dialog_closed', id: requestId });
    await this.write(r, { type: 'extension_ui_response', id: requestId, ...fields }, () => {
      if (r.closed || r.stopping || this.quitting || !['starting', 'live'].includes(r.snapshot.phase)) throw new Error('Stale Pi dialog');
    });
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
