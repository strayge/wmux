/** Codex app-server stdio, tested against the 0.180.0 v2 protocol. */
import { randomUUID } from 'node:crypto';
import type { NativeStart, NativeTarget } from '../shared/native-agent';
import { blocksCodexTurn, reduceCodexEvent, type CodexAnswer, type CodexEvent, type CodexModel, type CodexProjection, type CodexSnapshot, type CodexStartOptions, type CodexThread } from '../shared/codex-native-state';
import { NativeHost, NativeJsonl, promptScreenshots, type NativeRuntime, type NativeHostDeps, type NativeOwner } from './native-host';
import { forceNative, parseNativeLinuxRoot, spawnNative, type NativeInvocation } from './native-launch';
import { resolveNativeTarget } from './native-target';
import { bindCodexSurface, codexInvocation } from './codex-native-launch';
import { CodexItems } from './codex-native-items';
import { codexRequest } from './codex-native-requests';
import { isCodexThreadId, listCodexModels, listCodexThreads, openCodexThread, type CodexCall } from './codex-native-threads';

type Json = Record<string, unknown>;
type RequestId = string | number;
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const requestId = (v: unknown): v is RequestId => typeof v === 'string' || Number.isSafeInteger(v);
const empty = (): CodexProjection => ({ entries: [], requests: [], subagents: [] });
type Pending = { resolve(value: Json): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; history?: 'codex' };
type Incoming = NonNullable<ReturnType<typeof codexRequest>> & {
  claimed?: boolean; sent?: boolean; review?: { method: string; params: Json; current: () => boolean };
};
interface Runtime extends NativeRuntime<CodexSnapshot, CodexEvent> {
  items: CodexItems; call: CodexCall;
  pending: Map<string, Pending>; incoming: Map<RequestId, Incoming>;
  children: Map<string, { turnId: string; items: CodexItems }>; completed?: string; switchingTo?: string;
  sending?: boolean; switching?: boolean; interrupting?: string; declared?: string; reportedAt?: number;
  models?: CodexModel[]; threads?: CodexThread[]; selection?: { model: string; effort?: string };
}
interface Deps extends NativeHostDeps<CodexEvent> { invocation(target: NativeTarget): Promise<NativeInvocation> }
export const codexProcessDeps = {
  platform: process.platform, resolveTarget: resolveNativeTarget, invocation: codexInvocation, force: forceNative,
  spawn: (invocation: NativeInvocation, id: string, target: NativeTarget) => spawnNative(bindCodexSurface(invocation, id, target.host)),
};

export class CodexNativeHost extends NativeHost<CodexSnapshot, CodexEvent, Runtime, Deps> {
  constructor(deps: Deps) { super(deps, 'Codex'); }
  protected empty = empty;
  protected parseRoot = parseNativeLinuxRoot;
  protected parser(r: Runtime): NativeJsonl { return new NativeJsonl(record => this.receive(r, record), r.pending); }
  protected clear(r: Runtime): void { r.incoming.clear(); r.children.clear(); }
  protected closed(r: Runtime): void { this.clear(r); }
  protected phase(r: Runtime): void {
    if (!this.currentLive(r)) {
      r.incoming.clear();
      if (r.snapshot.projection.requests.length) this.requestsChanged(r);
      if (r.declared) { this.deps.report?.(r.snapshot.surfaceId); r.declared = undefined; }
    }
    this.emit(r, { type: 'runtime_phase', phase: r.snapshot.phase, error: r.snapshot.error });
  }
  protected rejectPending(r: Runtime, error: Error): void {
    for (const p of r.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    r.pending.clear();
  }
  protected async shutdown(r: Runtime): Promise<void> {
    const { turnId, threadId } = r.snapshot.projection;
    // Even when interrupt fails, let app-server reap its separate command groups on EOF.
    if (turnId && !r.closed) await this.call(r, 'turn/interrupt', { threadId, turnId }, 500).catch(() => {});
  }
  private emit(r: Runtime, event: CodexEvent): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    r.snapshot = reduceCodexEvent(r.snapshot, event);
    this.queue(r, ++r.snapshot.seq, event);
    if (!this.currentLive(r)) return;
    const { requests, turnId } = r.snapshot.projection;
    const blocked = requests.some(blocksCodexTurn);
    const state = blocked ? 'blocked' : turnId ? 'working' : 'idle';
    if (r.declared === state && Date.now() - (r.reportedAt ?? 0) < 60000) return;
    r.declared = state; r.reportedAt = Date.now();
    this.deps.report?.(r.snapshot.surfaceId, { awaitingHuman: blocked, runDepth: turnId ? 1 : 0, choices: [], reason: blocked ? 'Native Codex' : undefined });
  }
  private writerKey(r: Runtime, target: NativeTarget, thread: string): string | undefined {
    const key = `${target.host === 'wsl' ? `wsl:${target.distro.toLowerCase()}` : target.host}:${thread.toLowerCase()}`;
    for (const other of this.records.values()) {
      if (other !== r && (other.switchingTo === key || other.sessionKey === key && (other.launch || other.stopping || other.child && (!other.closed || !other.cleanupDone)))) return;
    }
    return key;
  }
  private reserve(r: Runtime, target: NativeTarget, thread: string): string {
    const key = this.writerKey(r, target, thread);
    if (!key) throw new Error('Codex thread already has a writer');
    return key;
  }
  start(id: string, owner: NativeOwner, input: NativeStart, authorize: () => Promise<void>, options: CodexStartOptions = {}, fork?: string): Promise<CodexSnapshot> {
    if (!options || typeof options !== 'object' || Array.isArray(options) || options.restart !== undefined && typeof options.restart !== 'boolean'
      || Object.hasOwn(options, 'sessionId') && !isCodexThreadId(options.sessionId)) return Promise.reject(new Error('Invalid Native Codex start options'));
    const session = options.sessionId;
    const r: Runtime = {
      controller: new AbortController(), owner, closed: false, diagnostics: '', writes: Promise.resolve(), writeTimers: new Set(), batch: [],
      snapshot: { surfaceId: id, generation: randomUUID(), seq: 0, phase: 'starting', projection: empty() },
      pending: new Map(), incoming: new Map(), children: new Map(),
      call: (method, params) => this.call(r, method, params), items: new CodexItems(event => this.emit(r, event)),
    };
    return this.launch(r, input, authorize, !!options.restart, () => {
      if (session) {
        if (input?.host === 'context') throw new Error('Resume requires a captured Codex target');
        this.validateTarget(input);
        r.sessionKey = this.reserve(r, input, session);
      }
    }, target => {
      this.emit(r, { type: 'runtime_target', target });
      return this.deps.invocation(target);
    }, async () => {
      await r.call('initialize', { clientInfo: { name: 'wmux', title: 'wmux', version: '1.0.0' },
        capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false } });
      this.checkStarting(r);
      await this.send(r, { method: 'initialized' }, () => r.snapshot.phase === 'starting');
      const target = r.target!;
      const thread = await openCodexThread(r.call, target, fork ? 'fork' : session ? 'resume' : 'new', fork ?? session);
      this.checkStarting(r);
      r.sessionKey = this.reserve(r, target, thread.threadId);
      this.emit(r, { type: 'state', patch: { ...thread.settings, threadId: thread.threadId } });
      r.items.history(thread.turns);
      this.emit(r, { type: 'session_metadata', sessionId: thread.persisted ? thread.threadId : null });
      r.snapshot.phase = 'live'; this.phase(r);
      void r.call('account/rateLimits/read', {}).then(result => {
        if (this.currentLive(r)) r.items.notify('account/rateLimits/updated', result);
      }).catch(() => { /* API key and local profiles need not expose account limits. */ });
    });
  }
  private call(r: Runtime, method: string, params: Json, ms = this.deps.requestMs ?? 30000, check?: () => void): Promise<Json> {
    const id = randomUUID();
    if (r.pending.size >= 64) return Promise.reject(new Error('Too many pending Codex requests'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { r.pending.delete(id); reject(new Error(`Codex ${method} deadline; delivery unknown`)); }, ms);
      r.pending.set(id, { resolve, reject, timer, history: method === 'thread/turns/list' || method === 'thread/items/list' ? 'codex' : undefined });
      void this.send(r, { id, method, params }, () => {
        if (!r.pending.has(id)) return false;
        if (method !== 'turn/interrupt' && !this.currentLive(r)) this.checkStarting(r);
        check?.();
        return true;
      }).catch(error => { clearTimeout(timer); r.pending.delete(id); reject(error); });
    });
  }
  private receive(r: Runtime, record: Json): void {
    const { id, method, params, result, error } = record;
    if (typeof method !== 'string') {
      const p = typeof id === 'string' && r.pending.get(id);
      if (!p || typeof id !== 'string') return;
      r.pending.delete(id); clearTimeout(p.timer);
      if (object(error)) p.reject(new Error(typeof error.message === 'string' ? error.message : 'Codex RPC rejected'));
      else if (object(result)) p.resolve(result);
      else p.reject(new Error('Invalid Codex reply'));
      return;
    }
    if (Object.hasOwn(record, 'id')) {
      if (!requestId(id)) throw new Error('Invalid Codex request ID');
      this.request(r, id, method, object(params) ? params : {});
    } else if (object(params) && this.currentLive(r)) this.notify(r, method, params);
  }
  private requestsChanged(r: Runtime): void {
    this.emit(r, { type: 'state', patch: { requests: [...r.incoming.values()].filter(item => !item.claimed && !this.interrupted(r, item)).map(item => item.request) } });
  }
  private interrupted(r: Runtime, item: Incoming): boolean {
    return item.request.threadId === r.snapshot.projection.threadId && item.request.turnId === r.interrupting;
  }
  private request(r: Runtime, id: RequestId, method: string, params: Json): void {
    if (r.incoming.has(id)) throw new Error('Ambiguous Codex request ID');
    const p = r.snapshot.projection, main = params.threadId === p.threadId;
    const child = typeof params.threadId === 'string' ? r.children.get(params.threadId) : undefined;
    const turn = main ? p.turnId : child?.turnId;
    const items = child?.items ?? r.items;
    const tool = method === 'mcpServer/elicitation/request' ? items.matchingTool(params) : undefined;
    const incoming: Incoming | undefined = this.currentLive(r) && !r.switching && turn && turn === params.turnId && r.incoming.size < 32
      ? codexRequest(method, params, itemId => items.fileChanges(itemId), !!tool) : undefined;
    if (!incoming) {
      const message = 'Unsupported or inactive Codex request';
      if (this.currentLive(r)) this.emit(r, { type: 'state', patch: { notice: `${message}: ${method}` } });
      void this.send(r, { id, error: { code: -32601, message } }, () => !r.stopping).catch(() => {});
      return;
    }
    if (incoming.request.kind === 'file' && incoming.request.canAllow) {
      const itemId = params.itemId as string;
      const changes = items.fileChanges(itemId);
      incoming.review = { method, params, current: () => items.fileChanges(itemId) === changes };
    } else if (tool && incoming.request.kind === 'mcp' && incoming.request.canAllow) {
      incoming.review = { method, params, current: () => items.matchingTool(params) === tool };
    }
    r.incoming.set(id, incoming); this.requestsChanged(r);
  }
  /** An updated, evicted or completed action is not the one the user reviewed. */
  private invalidateReviews(r: Runtime): void {
    for (const [id, item] of r.incoming) {
      if (item.sent || !item.review || item.review.current()) continue;
      const replacement = codexRequest(item.review.method, item.review.params, () => undefined);
      if (replacement) r.incoming.set(id, replacement);
      else r.incoming.delete(id);
      this.requestsChanged(r);
    }
  }
  private notify(r: Runtime, method: string, params: Json): void {
    const { threadId, turn, requestId: resolved } = params;
    if (method === 'account/rateLimits/updated') { r.items.notify(method, params); return; }
    if (typeof threadId !== 'string') return;
    if (method === 'serverRequest/resolved') {
      if (requestId(resolved) && r.incoming.get(resolved)?.request.threadId === threadId) {
        r.incoming.delete(resolved); this.requestsChanged(r);
      }
      return;
    }
    const p = r.snapshot.projection, main = threadId === p.threadId;
    const child = r.children.get(threadId);
    // A spawn can identify its receiver after the child starts. Display correlation
    // must not grant an unconfirmed thread access to the request/approval path.
    if (!main && p.threadId && object(turn) && (!child || child.turnId === turn.id)) {
      if (method === 'turn/started') r.items.childTurn(threadId, turn.id, 'active');
      if (method === 'turn/completed') r.items.childTurn(threadId, turn.id,
        turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'stopped'
          : turn.status === 'completed' ? 'completed' : 'unknown');
    }
    if (!main && !child && !r.items.knowsChild(threadId)) return;
    const current = main ? p.turnId : child?.turnId;
    if (method === 'turn/started' && object(turn) && typeof turn.id === 'string' && turn.id) {
      if (current && current !== turn.id) throw new Error('Overlapping Codex turns');
      if (!main) {
        if (!child && r.children.size < 128) {
          const items = new CodexItems(() => {});
          items.notify(method, params);
          r.children.set(threadId, { turnId: turn.id, items });
        }
        return;
      }
      if (r.completed === turn.id) return;
      this.emit(r, { type: 'state', patch: { turnId: turn.id, notice: undefined, plan: undefined } });
      r.items.notify(method, params);
      return;
    }
    if (method === 'turn/completed' && object(turn)) {
      if (!current || turn.id !== current) return;
      for (const [id, { request }] of r.incoming) if (request.threadId === threadId && request.turnId === current) r.incoming.delete(id);
      if (main) {
        r.completed = current; r.interrupting = undefined;
        r.items.notify(method, params);
        this.recordSession(r, threadId);
        const notice = object(turn.error) && typeof turn.error.message === 'string' ? turn.error.message : p.notice;
        this.emit(r, { type: 'state', patch: { turnId: undefined, notice } });
      } else r.children.delete(threadId);
      this.requestsChanged(r);
      return;
    }
    if (params.turnId !== undefined && params.turnId !== current) return;
    if (!main) {
      // Only track the child's approval evidence. Its transcript belongs to its own thread.
      if (child && params.turnId === current && (method === 'item/fileChange/patchUpdated'
        || (method === 'item/started' || method === 'item/completed') && object(params.item) && ['mcpToolCall', 'fileChange'].includes(String(params.item.type)))) {
        child.items.notify(method, params);
        this.invalidateReviews(r);
      }
      return;
    }
    if (method === 'error' && object(params.error) && typeof params.error.message === 'string') {
      this.emit(r, { type: 'state', patch: { notice: params.error.message } });
    } else if (method === 'model/rerouted' && typeof params.toModel === 'string') {
      this.emit(r, { type: 'state', patch: { model: params.toModel } });
    } else {
      if (current && method === 'item/completed' && object(params.item) && params.item.type === 'userMessage') this.recordSession(r, threadId);
      r.items.notify(method, params);
      if (r.incoming.size && method.startsWith('item/')) this.invalidateReviews(r);
    }
  }
  private recordSession(r: Runtime, threadId: string): void {
    if (r.snapshot.sessionId !== threadId) this.emit(r, { type: 'session_metadata', sessionId: threadId });
  }
  private live(id: string, owner: NativeOwner, generation: string): Runtime {
    const r = this.owned(id, owner);
    if (!this.currentLive(r) || r.switching || generation !== r.snapshot.generation) throw new Error('Stale Codex session');
    return r;
  }
  async respond(id: string, owner: NativeOwner, generation: string, token: string, answer: CodexAnswer): Promise<void> {
    const r = this.live(id, owner, generation);
    const match = [...r.incoming].find(([, item]) => item.request.token === token);
    if (!match || match[1].claimed || this.interrupted(r, match[1])) throw new Error('Stale Codex request');
    const [requestId, item] = match;
    const result = item.answer(answer);
    item.claimed = true;
    try {
      await this.send(r, { id: requestId, result }, () => {
        if (!this.currentLive(r) || this.interrupted(r, item) || item.request.token !== token
          || r.incoming.get(requestId) !== item || item.review && !item.review.current()) throw new Error('Stale Codex request');
        item.sent = true;
        return true;
      });
    } finally {
      if (r.incoming.get(requestId) === item) {
        if (item.sent) r.incoming.delete(requestId);
        else item.claimed = false;
        this.requestsChanged(r);
      }
    }
  }
  async prompt(id: string, owner: NativeOwner, generation: string, text: string, expectedTurnId?: string, images?: Uint8Array[]): Promise<void> {
    const r = this.live(id, owner, generation);
    if (typeof text !== 'string' || (!text.trim() && images === undefined) || text.length > 1000000) throw new Error('Invalid Codex prompt');
    const check = () => {
      if (expectedTurnId !== r.snapshot.projection.turnId || r.switching || r.interrupting) throw new Error('Stale Codex turn');
    };
    check();
    if (r.sending) throw new Error('Codex prompt already pending');
    const input = [
      ...(text.trim() ? [{ type: 'text', text, text_elements: [] }] : []),
      ...promptScreenshots(images).map(({ mimeType, data }) => ({ type: 'image', url: `data:${mimeType};base64,${data}` })),
    ];
    r.sending = true;
    const params = { threadId: r.snapshot.projection.threadId, input };
    try {
      if (expectedTurnId) {
        const data = await this.call(r, 'turn/steer', { ...params, expectedTurnId }, undefined, check);
        if (data.turnId !== expectedTurnId) throw new Error('Unexpected Codex steer reply');
      } else {
        const { turn } = await this.call(r, 'turn/start', { ...params, ...r.selection }, undefined, check);
        if (!object(turn) || typeof turn.id !== 'string' || !turn.id) throw new Error('Invalid Codex turn');
        if (this.currentLive(r) && r.completed !== turn.id && !r.snapshot.projection.turnId) this.notify(r, 'turn/started', { threadId: params.threadId, turn });
      }
    } finally { r.sending = false; }
  }
  async abort(id: string, owner: NativeOwner, generation: string, turnId: string): Promise<void> {
    const r = this.live(id, owner, generation);
    if (!turnId || turnId !== r.snapshot.projection.turnId || r.interrupting) throw new Error('Stale Codex turn');
    r.interrupting = turnId;
    this.requestsChanged(r);
    try { await r.call('turn/interrupt', { threadId: r.snapshot.projection.threadId, turnId }); }
    catch (error) {
      if (this.currentLive(r) && r.interrupting === turnId) {
        // A new human action is required after a rejected interrupt, never replay a queued approval.
        for (const item of r.incoming.values()) {
          if (!item.sent && this.interrupted(r, item)) item.request = { ...item.request, token: randomUUID() };
        }
        r.interrupting = undefined;
        this.requestsChanged(r);
      }
      throw error;
    }
  }
  async models(id: string, owner: NativeOwner, generation: string): Promise<CodexModel[]> {
    const r = this.live(id, owner, generation);
    return r.models = await listCodexModels(r.call);
  }
  configure(id: string, owner: NativeOwner, generation: string, model: string, effort?: string): void {
    const r = this.live(id, owner, generation);
    const selected = r.models?.find(item => item.id === model);
    if (!selected || effort !== undefined && !selected.efforts.includes(effort) || r.sending || r.snapshot.projection.turnId) throw new Error('Invalid Codex model or reasoning effort');
    r.selection = { model, effort: effort ?? selected.defaultEffort };
    this.emit(r, { type: 'state', patch: r.selection });
  }
  async threads(id: string, owner: NativeOwner, generation: string): Promise<CodexThread[]> {
    const r = this.live(id, owner, generation);
    const recent = await listCodexThreads(r.call, r.target!);
    return r.threads = recent.filter(thread => this.writerKey(r, r.target!, thread.id));
  }
  async switchThread(id: string, owner: NativeOwner, generation: string, action: 'new' | 'resume' | 'fork', thread: string | undefined, authorize: () => Promise<void>): Promise<void> {
    const r = this.live(id, owner, generation);
    if (r.sending || r.incoming.size || r.snapshot.projection.turnId || r.children.size || r.launch) throw new Error('Codex is busy');
    const source = r.snapshot.sessionId;
    if (!(action === 'new' && thread === undefined || action === 'resume' && thread && r.threads?.some(t => t.id === thread)
      || action === 'fork' && source && (thread === undefined || thread === source))) throw new Error('Invalid Codex thread selection');
    // Reserve the destination before releasing the source, including races after opening the picker.
    if (action === 'resume') r.switchingTo = this.reserve(r, r.target!, thread!);
    r.switching = true;
    try {
      // A new process generation fences every in-flight operation and releases the previous writer.
      await this.stop(id, owner, false);
      if (r.destructive || this.records.get(id) !== r) throw new Error('Codex tab closed');
      await this.start(id, owner, r.target!, authorize, { restart: true, ...(action === 'resume' ? { sessionId: thread } : {}) }, action === 'fork' ? source! : undefined);
    } finally { r.switchingTo = undefined; }
  }
}
