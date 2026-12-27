/** Codex app-server stdio; native actions verified against the installed 0.166.0 v2 protocol. */
import { randomUUID } from 'node:crypto';
import { sameNativeTarget, type NativeStart, type NativeTarget, type NativeContext, type NativeCommand, type NativeBranchRequest, type NativeBranchResult, type NativeHistoryItem, type NativeBtwRequest } from '../shared/native-agent';
import { blocksCodexTurn, reduceCodexEvent, type CodexAnswer, type CodexChildAction, type CodexEvent, type CodexModel, type CodexProjection, type CodexSnapshot, type CodexStartOptions } from '../shared/codex-native-state';
import { NativeHost, NativeJsonl, NativeRpcRejection, launchDeadline, promptScreenshots, type NativeRuntime, type NativeHostDeps, type NativeOwner } from './native-host';
import { forceNative, parseNativeLinuxRoot, spawnNative, type NativeInvocation } from './native-launch';
import { resolveNativeTarget } from './native-target';
import { bindCodexSurface, codexInvocation } from './codex-native-launch';
import { CodexItems } from './codex-native-items';
import { codexRequest } from './codex-native-requests';
import { CODEX_HISTORY_LIMIT, isCodexThreadId, listCodexModels, listCodexHistory, checkCodexRecent, codexThreadFolder, openCodexThread, openCodexBranch, readCodexBranch, type CodexCall } from './codex-native-threads';
import type { CodexBranchPlan } from './codex-native-branch';
import { codexCompact, listCodexSkills } from './codex-native-commands';
import { nativeModelKey } from '../shared/native-model-preferences';
import { CodexBtw } from './codex-native-btw';

type Json = Record<string, unknown>;
type RequestId = string | number;
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const requestId = (v: unknown): v is RequestId => typeof v === 'string' || Number.isSafeInteger(v);
const empty = (): CodexProjection => ({ entries: [], requests: [], subagents: [] });
type Pending = { resolve(value: Json): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; history?: 'codex' };
type Incoming = NonNullable<ReturnType<typeof codexRequest>> & {
  claimed?: boolean; sent?: boolean; review?: { method: string; params: Json; current: () => boolean };
};
type Child = { turnId?: string; approvalTurn?: string; items: CodexItems; token: string; actionToken?: string; actionPending?: boolean; interrupting?: string; seenTurns: Set<string> };
const hasActiveChildren = (r: Runtime): boolean => [...r.children].some(([thread, child]) => !!child.turnId && r.items.knowsChild(thread));
type Notifications = { threadId: string; turnId?: string; completed?: string; requests: Set<RequestId>; timer?: ReturnType<typeof setTimeout> };
interface Runtime extends NativeRuntime<CodexSnapshot, CodexEvent> {
  notifications?: Notifications;
  btw?: CodexBtw;
  items: CodexItems; call: CodexCall;
  pending: Map<string, Pending>; incoming: Map<RequestId, Incoming>;
  children: Map<string, Child>; childActionsSupported?: boolean; completed?: string; switchingTo?: string;
  sending?: boolean; switching?: boolean; interrupting?: string; declared?: string; reportedAt?: number;
  models?: CodexModel[]; selection?: { model: string; effort?: string };
  heldThreads: Set<string>; launchGuard?: () => void;
  recent?: { items: NativeHistoryItem[]; target: NativeTarget; entries: CodexProjection['entries']; completed?: string };
}
interface Deps extends NativeHostDeps<CodexEvent> {
  invocation(target: NativeTarget): Promise<NativeInvocation>;
  notify?(owner: NativeOwner, event: { event: 'CodexInput' | 'CodexFinished'; surfaceId: string }): void;
}
export const codexProcessDeps = {
  platform: process.platform, resolveTarget: resolveNativeTarget, invocation: codexInvocation, force: forceNative,
  spawn: (invocation: NativeInvocation, id: string, target: NativeTarget) => spawnNative(bindCodexSurface(invocation, id, target.host)),
};

export class CodexNativeHost extends NativeHost<CodexSnapshot, CodexEvent, Runtime, Deps> {
  constructor(deps: Deps) { super(deps, 'Codex'); }
  protected empty = empty;
  protected conversation(r: Runtime): string | undefined { return r.snapshot.projection.threadId; }
  protected parseRoot = parseNativeLinuxRoot;
  protected parser(r: Runtime): NativeJsonl { return new NativeJsonl(record => this.receive(r, record), r.pending); }
  protected clear(r: Runtime): void { this.resetNotifications(r); r.incoming.clear(); r.children.clear(); void r.btw?.clear(); }
  protected closed(r: Runtime): void { r.btw?.invalidate(); this.clear(r); r.heldThreads.clear(); }
  protected phase(r: Runtime): void {
    if (!this.currentLive(r)) {
      r.btw?.invalidate();
      this.resetNotifications(r);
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
    await r.btw?.clear(false);
    const { turnId, threadId } = r.snapshot.projection;
    // Even when interrupt fails, let app-server reap its separate command groups on EOF.
    if (turnId && !r.closed) await this.call(r, 'turn/interrupt', { threadId, turnId }, 500).catch(() => {});
  }
  private emit(r: Runtime, event: CodexEvent): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    if (event.type === 'state' && event.patch.subagents) {
      event = { ...event, patch: { ...event.patch, subagents: event.patch.subagents.filter(agent => !r.btw?.owns(agent.agentId)).map(agent => {
        const child = agent.agentId && r.children.get(agent.agentId);
        if (!child || !r.items.knowsLiveChild(agent.agentId!, r.snapshot.projection.threadId!)) {
          return { ...agent, token: undefined, inspect: undefined, actionToken: undefined, actions: undefined };
        }
        return { ...agent, token: child.token, inspect: true, actionToken: child.actionToken,
          actions: child.turnId && child.actionToken && !child.actionPending && !child.interrupting && r.childActionsSupported ? ['steer', 'stop'] : [] };
      }) } };
    }
    r.snapshot = reduceCodexEvent(r.snapshot, event);
    this.queue(r, ++r.snapshot.seq, event);
    if (event.type === 'btw' || event.type === 'btw_delta' || !this.currentLive(r)) return;
    const { requests, turnId } = r.snapshot.projection;
    const blocked = requests.some(blocksCodexTurn);
    const state = blocked ? 'blocked' : turnId ? 'working' : 'idle';
    if (r.declared === state && Date.now() - (r.reportedAt ?? 0) < 60000) return;
    r.declared = state; r.reportedAt = Date.now();
    this.deps.report?.(r.snapshot.surfaceId, { awaitingHuman: blocked, runDepth: turnId ? 1 : 0, choices: [], reason: blocked ? 'Native Codex' : undefined });
  }
  private resetNotifications(r: Runtime): void {
    this.clearNotificationTimer(r.notifications);
    r.notifications = undefined;
  }
  /** A checked user write may produce events before its turn ID is acknowledged. */
  private beginNotifications(r: Runtime, turnId?: string): Notifications {
    if (turnId && r.notifications?.turnId === turnId) return r.notifications;
    this.resetNotifications(r);
    return r.notifications = { threadId: r.snapshot.projection.threadId!, requests: new Set() };
  }
  private confirmNotifications(r: Runtime, n: Notifications | undefined, turnId: string): void {
    if (!n || r.notifications !== n || r.snapshot.projection.threadId !== n.threadId) return;
    n.turnId = turnId;
    this.updateNotifications(r);
  }
  private updateNotifications(r: Runtime): void {
    const n = r.notifications;
    if (!n || !this.deps.notify) return;
    this.clearNotificationTimer(n);
    if (!this.currentLive(r) || this.quitting || r.switching || r.interrupting || !n.turnId
      || r.snapshot.projection.threadId !== n.threadId) return;
    for (const [id, item] of r.incoming) {
      if (item.claimed || n.requests.has(id) || this.interrupted(r, item)) continue;
      if (item.request.threadId === n.threadId && item.request.turnId !== n.turnId) continue;
      n.requests.add(id);
      this.sendNotification(r, 'Input');
    }
    const ready = () => n.completed === n.turnId && !r.snapshot.projection.turnId && !r.sending
      && !r.incoming.size && !hasActiveChildren(r)
      && !r.snapshot.projection.subagents.some(child => child.status === 'accepted' || child.status === 'active');
    if (!ready()) return;
    this.scheduleNotification(r, n, () => {
      if (r.switching || r.interrupting || !ready()) return;
      this.resetNotifications(r);
      this.sendNotification(r, 'Finished');
    });
  }
  private writerKey(r: Runtime, target: NativeTarget, thread: string): string | undefined {
    const key = `${target.host === 'wsl' ? `wsl:${target.distro.toLowerCase()}` : target.host}:${thread.toLowerCase()}`;
    for (const other of this.records.values()) {
      if (other !== r && (other.switchingTo === key || (other.sessionKey === key || other.heldThreads.has(key)) && (other.launch || other.stopping || other.child && (!other.closed || !other.cleanupDone)))) return;
    }
    return key;
  }
  private terminalWriters(): Set<string> {
    return new Set(this.deps.terminalSessions?.().map(id => id.toLowerCase()));
  }
  private reserve(r: Runtime, target: NativeTarget, thread: string): string {
    if (this.terminalWriters().has(thread.toLowerCase())) throw new Error('Codex thread is active in a terminal');
    const key = this.writerKey(r, target, thread);
    if (!key) throw new Error('Codex thread already has a writer');
    return key;
  }
  start(id: string, owner: NativeOwner, input: NativeStart, authorize: () => Promise<void>, options: CodexStartOptions = {}, fork?: string): Promise<CodexSnapshot> {
    return this.startWith(id, owner, input, authorize, options, { fork });
  }
  private startWith(id: string, owner: NativeOwner, input: NativeStart, authorize: () => Promise<void>, options: CodexStartOptions,
    { fork, branch, selection, history }: { fork?: string; branch?: { plan: CodexBranchPlan; check: () => void }; selection?: Runtime['selection'];
      history?: { check: () => void; choice: NativeHistoryItem; reservation?: Runtime } }): Promise<CodexSnapshot> {
    if (!options || typeof options !== 'object' || Array.isArray(options) || options.restart !== undefined && typeof options.restart !== 'boolean'
      || Object.hasOwn(options, 'sessionId') && !isCodexThreadId(options.sessionId)) return Promise.reject(new Error('Invalid Native Codex start options'));
    const session = options.sessionId;
    const r: Runtime = {
      controller: new AbortController(), owner, closed: false, diagnostics: '', writes: Promise.resolve(), writeTimers: new Set(), batch: [],
      snapshot: { surfaceId: id, generation: randomUUID(), seq: 0, phase: 'starting', projection: empty() },
      pending: new Map(), incoming: new Map(), children: new Map(), heldThreads: new Set(), launchGuard: branch?.check ?? history?.check, selection,
      call: (method, params) => this.call(r, method, params), items: new CodexItems(event => this.emit(r, event), 50_000, true),
    };
    r.btw = new CodexBtw({
      current: () => this.currentLive(r) && !this.quitting,
      value: () => r.snapshot.projection.btw, emit: event => this.emit(r, event),
      call: (method, params, check) => this.call(r, method, params, method === 'turn/interrupt' || method === 'thread/unsubscribe' ? 500 : undefined, check),
      target: () => r.target!, conversation: () => this.conversation(r)!, selection: () => this.sourceSelection(r),
      available: thread => !r.items.knowsLiveChild(thread, this.conversation(r)!),
      quarantine: thread => {
        const turn = r.children.get(thread)?.turnId;
        r.children.delete(thread);
        if (r.snapshot.projection.subagents.some(agent => agent.agentId === thread)) {
          this.emit(r, { type: 'state', patch: { subagents: r.snapshot.projection.subagents } });
        }
        return turn;
      },
    });
    return this.launch(r, input, authorize, !!options.restart, () => {
      if (session) {
        if (input?.host === 'context') throw new Error('Resume requires a captured Codex target');
        this.validateTarget(input);
        history?.check();
        if (history?.reservation) {
          if (history.reservation.switchingTo !== this.reserve(history.reservation, input, session)) throw new Error('Stale Codex reservation');
          history.reservation.switchingTo = undefined;
        }
        r.sessionKey = this.reserve(r, input, session);
      }
    }, async target => {
      this.emit(r, { type: 'runtime_target', target });
      const invocation = await this.deps.invocation(target);
      if (history && await codexThreadFolder(target, target.cwd) !== target.cwd) throw new Error('Codex history folder changed');
      history?.check();
      return invocation;
    }, async () => {
      const initialized = await r.call('initialize', { clientInfo: { name: 'wmux', title: 'wmux', version: '1.0.0' },
        capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false } });
      // Synthetic 0.166.0 runs verified both operations reject mismatched active turns on children.
      r.childActionsSupported = typeof initialized.userAgent === 'string' && /\/0\.166\.0(?:\s|$)/.test(initialized.userAgent);
      this.checkStarting(r);
      await this.send(r, { method: 'initialized' }, () => { r.launchGuard?.(); return r.snapshot.phase === 'starting'; });
      const target = r.target!;
      const thread = branch ? await openCodexBranch(r.call, target, branch.plan)
        : await openCodexThread(r.call, target, fork ? 'fork' : session ? 'resume' : 'new', fork ?? session, history?.choice);
      this.checkStarting(r); r.launchGuard?.();
      r.sessionKey = this.reserve(r, target, thread.threadId);
      if (!branch && !fork && !session) await this.defaultSelection(r, thread.settings);
      this.checkStarting(r); r.launchGuard?.();
      this.emit(r, { type: 'state', patch: { ...thread.settings, ...r.selection, threadId: thread.threadId } });
      r.items.history(thread.turns);
      this.emit(r, { type: 'session_metadata', sessionId: thread.persisted ? thread.threadId : null });
      r.snapshot.phase = 'live'; this.phase(r);
      void r.call('account/rateLimits/read', {}).then(result => {
        if (this.currentLive(r)) r.items.notify('account/rateLimits/updated', result);
      }).catch(() => { /* API key and local profiles need not expose account limits. */ });
    }).finally(() => { r.launchGuard = undefined; });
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
        r.launchGuard?.(); check?.();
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
      if (object(error)) p.reject(new NativeRpcRejection(typeof error.message === 'string' ? error.message : 'Codex RPC rejected'));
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
    this.updateNotifications(r);
  }
  private interrupted(r: Runtime, item: Incoming): boolean {
    return item.request.threadId === r.snapshot.projection.threadId ? item.request.turnId === r.interrupting
      : item.request.turnId === r.children.get(item.request.threadId)?.interrupting;
  }
  private request(r: Runtime, id: RequestId, method: string, params: Json): void {
    if (r.incoming.has(id)) {
      if (r.btw?.owns(params.threadId)) return;
      throw new Error('Ambiguous Codex request ID');
    }
    if (r.btw?.owns(params.threadId)) {
      const denied = codexRequest(method, params, () => undefined);
      const reply = denied && denied.request.kind !== 'questions' ? { result: denied.answer({ decision: 'decline' }) }
        : { error: { code: -32601, message: 'Unsupported Codex BTW request' } };
      r.btw.decline(params);
      void this.send(r, { id, ...reply }, () => !r.stopping).catch(() => {});
      return;
    }
    const p = r.snapshot.projection, main = params.threadId === p.threadId;
    const child = typeof params.threadId === 'string' ? r.children.get(params.threadId) : undefined;
    const turn = main ? p.turnId : child?.interrupting || child?.approvalTurn !== child?.turnId ? undefined : child?.turnId;
    const items = child?.items ?? r.items;
    const tool = method === 'mcpServer/elicitation/request' ? items.matchingTool(params) : undefined;
    const incoming: Incoming | undefined = this.currentLive(r) && !r.switching && (main || r.items.knowsChild(String(params.threadId))) && turn && turn === params.turnId && r.incoming.size < 32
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
    if (r.btw?.notify(method, params)) return;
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
    if (!main && p.threadId && object(turn) && (!child || child.turnId === turn.id || method === 'turn/started' && !child.seenTurns.has(String(turn.id)))) {
      if (method === 'turn/started') r.items.childTurn(threadId, turn.id, 'active');
      if (method === 'turn/completed') r.items.childTurn(threadId, turn.id,
        turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'stopped'
          : turn.status === 'completed' ? 'completed' : 'unknown');
    }
    if (!main && !isCodexThreadId(threadId)) return;
    if (!main && !child && !r.items.knowsChild(threadId) && method !== 'turn/started') return;
    const current = main ? p.turnId : child?.turnId;
    if (method === 'turn/started' && object(turn) && typeof turn.id === 'string' && turn.id) {
      if (current && current !== turn.id) throw new Error('Overlapping Codex turns');
      if (!main) {
        if (child?.seenTurns.has(turn.id)) return;
        if (!child && r.children.size >= 128) {
          const retired = [...r.children].find(([, value]) => !value.turnId);
          if (retired) r.children.delete(retired[0]);
        }
        if (child || r.children.size < 128) {
          const next: Child = child ?? { items: new CodexItems(() => {}, 64, false, 256 * 1024), token: randomUUID(), seenTurns: new Set<string>() };
          next.turnId = turn.id; next.approvalTurn = r.items.knowsChild(threadId) ? turn.id : undefined; next.actionToken = randomUUID(); next.actionPending = false; next.interrupting = undefined;
          next.seenTurns.add(turn.id);
          while (next.seenTurns.size > 128) next.seenTurns.delete(next.seenTurns.values().next().value!);
          next.items.notify(method, params);
          r.children.set(threadId, next);
          this.childrenChanged(r, threadId);
        }
        return;
      }
      if (r.completed === turn.id) return;
      if (r.notifications?.turnId && r.notifications.turnId !== turn.id) this.resetNotifications(r);
      this.clearNotificationTimer(r.notifications);
      this.emit(r, { type: 'state', patch: { turnId: turn.id, notice: undefined, plan: undefined } });
      r.items.notify(method, params);
      return;
    }
    if (method === 'turn/completed' && object(turn)) {
      if (!current || turn.id !== current) return;
      for (const [id, { request }] of r.incoming) if (request.threadId === threadId && request.turnId === current) r.incoming.delete(id);
      if (main) {
        if (r.interrupting || turn.status !== 'completed' || turn.error) this.resetNotifications(r);
        else if (r.notifications) r.notifications.completed = current;
        r.completed = current; r.interrupting = undefined;
        r.items.notify(method, params);
        this.recordSession(r, threadId);
        const notice = object(turn.error) && typeof turn.error.message === 'string' ? turn.error.message : p.notice;
        this.emit(r, { type: 'state', patch: { turnId: undefined, steerSettled: current, notice,
          ...(turn.status === 'failed' || turn.status === 'interrupted' || turn.error ? { steerFailure: current } : {}) } });
      } else if (child) {
        child.items.notify(method, params);
        child.turnId = undefined; child.approvalTurn = undefined; child.actionToken = undefined; child.actionPending = false; child.interrupting = undefined;
        this.childrenChanged(r, threadId);
      }
      if (main || r.items.knowsChild(threadId)) this.requestsChanged(r);
      return;
    }
    if (params.turnId !== undefined && params.turnId !== current) return;
    if (!main) {
      // Passive notifications feed the bounded display and the same private approval evidence.
      // Inspection never resumes, subscribes to or reads another thread's disk history.
      if (child && current && params.turnId === current) {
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
  private childrenChanged(r: Runtime, threadId?: string): void {
    if (threadId && !r.items.knowsChild(threadId)) return;
    this.emit(r, { type: 'state', patch: { subagents: r.snapshot.projection.subagents } });
    this.updateNotifications(r);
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
  async inspectChild(id: string, owner: NativeOwner, context: NativeContext, token: string): Promise<CodexProjection['entries']> {
    const r = this.actionRuntime(id, owner, context);
    const match = [...r.children].find(([, child]) => child.token === token);
    if (typeof token !== 'string' || !match || !r.items.knowsLiveChild(match[0], context.conversation)) throw new Error('Stale Codex child');
    return structuredClone(match[1].items.transcript());
  }
  async childAction(id: string, owner: NativeOwner, context: NativeContext, token: string, op: CodexChildAction, message?: string): Promise<boolean> {
    if (!['steer', 'stop'].includes(op) || (op === 'stop' ? message !== undefined : typeof message !== 'string' || !message.trim() || message.length > 16384)) {
      throw new Error('Invalid Codex child action');
    }
    const r = this.actionRuntime(id, owner, context), target = structuredClone(r.target!);
    const match = [...r.children].find(([, child]) => child.actionToken === token);
    if (typeof token !== 'string' || !match || !r.childActionsSupported) throw new Error('Stale Codex child action');
    const [threadId, child] = match, turnId = child.turnId;
    const check = () => {
      this.checkContext(r, owner, context, target);
      if (!turnId || r.switching || r.interrupting || r.children.get(threadId) !== child || child.turnId !== turnId
        || !r.items.knowsLiveChild(threadId, context.conversation)) throw new Error('Stale Codex child action');
    };
    check();
    if (child.actionPending || child.interrupting) throw new Error('Stale Codex child action');
    child.actionToken = undefined; child.actionPending = true;
    if (op === 'stop') { child.interrupting = turnId; this.requestsChanged(r); }
    this.childrenChanged(r);
    let written = false, reusable = false;
    try {
      const params = op === 'stop' ? { threadId, turnId } : { threadId, expectedTurnId: turnId,
        input: [{ type: 'text', text: message!, text_elements: [] }] };
      const result = await this.call(r, op === 'stop' ? 'turn/interrupt' : 'turn/steer', params, undefined, () => { check(); written = true; });
      if (op === 'steer' && result.turnId !== turnId) throw new Error('Unexpected Codex child steer reply');
      this.checkContext(r, owner, context, target);
      reusable = op === 'steer';
      return true;
    } catch (error) {
      reusable = !written || error instanceof NativeRpcRejection;
      if (op === 'stop' && reusable && child.interrupting === turnId) {
        // A rejected Stop needs new human consent; queued approval responses must stay stale.
        for (const item of r.incoming.values()) {
          if (!item.sent && item.request.threadId === threadId && item.request.turnId === turnId) item.request = { ...item.request, token: randomUUID() };
        }
        child.interrupting = undefined;
        this.requestsChanged(r);
      }
      throw error;
    } finally {
      if (r.children.get(threadId) === child && child.turnId === turnId) {
        child.actionPending = false;
        if (reusable && this.currentLive(r)) child.actionToken = randomUUID();
        this.childrenChanged(r);
      }
    }
  }
  async prompt(id: string, owner: NativeOwner, generation: string, text: string, expectedTurnId?: string, images?: Uint8Array[], onWrite?: () => void, expectedThreadId?: string): Promise<void> {
    const r = this.live(id, owner, generation);
    if (typeof text !== 'string' || (!text.trim() && images === undefined) || text.length > 1000000) throw new Error('Invalid Codex prompt');
    const context = { generation, conversation: expectedThreadId ?? r.snapshot.projection.threadId!, turnId: expectedTurnId }, target = structuredClone(r.target!);
    const check = () => {
      this.checkContext(r, owner, context, target);
      if (r.switching || r.interrupting) throw new Error('Stale Codex turn');
    };
    check();
    if (r.sending) throw new Error('Codex prompt already pending');
    const input = [
      ...(text.trim() ? [{ type: 'text', text, text_elements: [] }] : []),
      ...promptScreenshots(images).map(({ mimeType, data }) => ({ type: 'image', url: `data:${mimeType};base64,${data}` })),
    ];
    r.sending = true;
    const params = { threadId: r.snapshot.projection.threadId, input };
    let notifications: Notifications | undefined;
    const beforeWrite = () => { check(); onWrite?.(); notifications = this.beginNotifications(r, expectedTurnId); };
    try {
      if (expectedTurnId) {
        const data = await this.call(r, 'turn/steer', { ...params, expectedTurnId }, undefined, beforeWrite);
        if (data.turnId !== expectedTurnId) throw new Error('Unexpected Codex steer reply');
        this.confirmNotifications(r, notifications, expectedTurnId);
      } else {
        const { turn } = await this.call(r, 'turn/start', { ...params, ...r.selection }, undefined, beforeWrite);
        if (!object(turn) || typeof turn.id !== 'string' || !turn.id) throw new Error('Invalid Codex turn');
        if (this.currentLive(r) && r.completed !== turn.id && !r.snapshot.projection.turnId) this.notify(r, 'turn/started', { threadId: params.threadId, turn });
        this.confirmNotifications(r, notifications, turn.id);
      }
    } finally { r.sending = false; this.updateNotifications(r); }
  }
  async abort(id: string, owner: NativeOwner, generation: string, turnId: string): Promise<void> {
    const r = this.live(id, owner, generation);
    if (!turnId || turnId !== r.snapshot.projection.turnId || r.interrupting) throw new Error('Stale Codex turn');
    r.interrupting = turnId;
    this.resetNotifications(r);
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
  private checkContext(r: Runtime, owner: NativeOwner, context: NativeContext, target: NativeTarget): void {
    if (this.owned(r.snapshot.surfaceId, owner) !== r || !this.currentLive(r) || this.quitting
      || r.snapshot.generation !== context.generation || this.conversation(r) !== context.conversation
      || r.snapshot.projection.turnId !== context.turnId || !sameNativeTarget(r.target, target)) throw new Error('Stale Codex context');
  }
  private actionRuntime(id: string, owner: NativeOwner, context: NativeContext): Runtime {
    if (!context || typeof context !== 'object') throw new Error('Invalid Codex context');
    const r = this.live(id, owner, context.generation);
    this.checkContext(r, owner, context, r.target!);
    return r;
  }
  async btw(id: string, owner: NativeOwner, context: NativeContext, request: NativeBtwRequest, _authorize: () => Promise<void>): Promise<NativeBranchResult | void> {
    if (!context || typeof context !== 'object') throw new Error('Invalid Codex context');
    const r = this.live(id, owner, context.generation);
    // A side conversation is fenced by its parent conversation, never by the main turn it overlaps.
    if (this.quitting || this.conversation(r) !== context.conversation) throw new Error('Stale Codex context');
    await r.btw!.request(request);
  }
  private idle(r: Runtime): void {
    if (r.sending || r.incoming.size || r.snapshot.projection.turnId || hasActiveChildren(r) || r.launch || r.interrupting) throw new Error('Codex is busy');
  }
  async commands(id: string, owner: NativeOwner, context: NativeContext): Promise<NativeCommand[]> {
    const r = this.actionRuntime(id, owner, context), target = structuredClone(r.target!);
    const check = () => { this.checkContext(r, owner, context, target); if (r.switching) throw new Error('Codex is busy'); };
    const skills = await listCodexSkills((method, params) => this.call(r, method, params, undefined, check), target);
    check();
    return [codexCompact, ...[...skills.values()].map(skill => ({ name: `skill:${skill.name}`, description: skill.description, source: 'Codex skill' }))];
  }
  async command(id: string, owner: NativeOwner, context: NativeContext, text: string): Promise<void> {
    const r = this.actionRuntime(id, owner, context), target = structuredClone(r.target!);
    this.idle(r);
    if (typeof text !== 'string' || text.length > 1000000) throw new Error('Invalid Codex command');
    const compact = /^\/compact\s*$/.test(text), skill = /^\/skill:([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})(?:[ \t]+([\s\S]*))?$/.exec(text);
    if (!compact && !skill) throw new Error('Unsupported Codex command');
    const check = () => { this.checkContext(r, owner, context, target); if (r.switching || r.interrupting || r.incoming.size || hasActiveChildren(r)) throw new Error('Codex is busy'); };
    r.sending = true;
    try {
      if (compact) await this.call(r, 'thread/compact/start', { threadId: context.conversation }, undefined, check);
      else {
        const skills = await listCodexSkills((method, params) => this.call(r, method, params, undefined, check), target);
        check();
        const selected = skills.get(skill![1]);
        if (!selected) throw new Error('Codex skill is disabled, missing or ambiguous');
        const input = [{ type: 'skill', name: selected.name, path: selected.path },
          ...(skill![2]?.trim() ? [{ type: 'text', text: skill![2], text_elements: [] }] : [])];
        let notifications: Notifications | undefined;
        const { turn } = await this.call(r, 'turn/start', { threadId: context.conversation, input, ...r.selection }, undefined,
          () => { check(); notifications = this.beginNotifications(r); });
        if (!object(turn) || typeof turn.id !== 'string' || !turn.id) throw new Error('Invalid Codex turn');
        if (this.currentLive(r) && r.snapshot.generation === context.generation && r.snapshot.projection.threadId === context.conversation
          && r.completed !== turn.id && !r.snapshot.projection.turnId) this.notify(r, 'turn/started', { threadId: context.conversation, turn });
        this.confirmNotifications(r, notifications, turn.id);
      }
    } finally { r.sending = false; this.updateNotifications(r); }
  }
  private sourceSelection(r: Runtime): Runtime['selection'] {
    // Resumed chats can have an effective model without a local override.
    const { model, effort } = r.snapshot.projection;
    return r.selection ?? (model ? { model, effort } : undefined);
  }
  async branch(id: string, owner: NativeOwner, request: NativeBranchRequest, authorize: () => Promise<void>): Promise<NativeBranchResult> {
    const r = this.actionRuntime(id, owner, request), target = structuredClone(r.target!);
    this.idle(r);
    if (typeof request.entryId !== 'string' || !request.entryId || typeof request.destination !== 'string' || !request.destination) throw new Error('Invalid Codex branch request');
    const destination = request.destination;
    if (destination !== id && this.records.has(destination)) throw new Error('Codex branch destination already exists');
    const check = () => { this.checkContext(r, owner, request, target); this.idle(r); };
    r.switching = true;
    try {
      await launchDeadline(authorize(), this.deps.requestMs ?? 30000); check();
      const call: CodexCall = (method, params) => this.call(r, method, params, undefined, check);
      const plan = await readCodexBranch(call, target, request.conversation, request.entryId);
      check();
      const selection = this.sourceSelection(r);
      if (destination !== id) {
        if (this.records.has(destination)) throw new Error('Codex branch destination already exists');
        const snapshot = await this.startWith(destination, owner, target, async () => { await authorize(); check(); }, { restart: true }, { branch: { plan, check }, selection });
        try { check(); }
        catch (error) { await this.stop(destination, owner).catch(() => {}); throw error; }
        return { generation: snapshot.generation, conversation: snapshot.projection.threadId!, ...(plan.draft ? { draft: plan.draft } : {}) };
      }
      const opened = await openCodexBranch(call, target, plan);
      check();
      const key = this.reserve(r, target, opened.threadId), previous = r.sessionKey;
      if (previous) r.heldThreads.add(previous);
      r.sessionKey = key;
      // A batch never mixes the old generation's transcript with its replacement.
      clearTimeout(r.timer); r.timer = undefined; r.batch = []; r.batchBytes = 0;
      this.clear(r);
      r.snapshot = { ...r.snapshot, generation: randomUUID(), seq: 0, projection: empty() };
      r.completed = undefined; r.recent = undefined; r.selection = selection;
      this.emit(r, { type: 'state', patch: { ...opened.settings, ...r.selection, threadId: opened.threadId } });
      r.items.history(opened.turns);
      this.emit(r, { type: 'session_metadata', sessionId: opened.persisted ? opened.threadId : null });
      const generation = r.snapshot.generation;
      // Until app-server confirms unload, keep the old writer reserved even after projection replacement.
      void this.call(r, 'thread/unsubscribe', { threadId: request.conversation }, undefined, () => {
        this.checkContext(r, owner, { generation, conversation: opened.threadId }, target);
      }).then(result => {
        if (previous && ['unsubscribed', 'notSubscribed', 'notLoaded'].includes(String(result.status))) r.heldThreads.delete(previous);
      }).catch(() => {});
      return { generation, conversation: opened.threadId, ...(plan.draft ? { draft: plan.draft } : {}) };
    } finally { r.switching = false; }
  }
  /** Only fresh conversations inherit local defaults; existing threads retain their own settings. */
  private async defaultSelection(r: Runtime, settings: Partial<CodexProjection>): Promise<void> {
    const prefs = this.deps.modelPreferences?.();
    const providerKey = settings.model && nativeModelKey('codex', settings.model);
    if (!prefs || !prefs.defaultModel && !(prefs.remember && providerKey && prefs.levels[providerKey])) return;
    // Catalog failures are an unavailable preference, not a reason to block the agent's own default.
    const deadline = Date.now() + Math.min(this.deps.requestMs ?? 5000, 5000);
    const models = await listCodexModels((method, params) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Codex catalog deadline');
      return this.call(r, method, params, remaining);
    }).catch(() => []);
    this.checkStarting(r);
    r.models = models;
    const saved = models.find(model => nativeModelKey('codex', model.id) === prefs.defaultModel);
    const resulting = saved ?? models.find(model => model.id === settings.model);
    if (!resulting) return;
    const remembered = prefs.remember ? prefs.levels[nativeModelKey('codex', resulting.id)] : undefined;
    const effort = remembered && resulting.efforts.includes(remembered) ? remembered : undefined;
    if (saved) r.selection = { model: saved.id, effort: effort ?? saved.defaultEffort };
    else if (effort) r.selection = { model: resulting.id, effort };
  }
  async models(id: string, owner: NativeOwner, generation: string): Promise<CodexModel[]> {
    const r = this.live(id, owner, generation);
    return r.models = await listCodexModels(r.call);
  }
  configure(id: string, owner: NativeOwner, generation: string, model: string, effort?: string): void {
    const r = this.live(id, owner, generation);
    const selected = r.models?.find(item => item.id === model);
    if (!selected || effort !== undefined && !selected.efforts.includes(effort) || r.sending || r.snapshot.projection.turnId) throw new Error('Invalid Codex model or reasoning effort');
    // A compatible effort carried over from a different model is not a user preference for this one.
    const chosenEffort = model === r.snapshot.projection.model ? effort : undefined;
    r.selection = { model, effort: effort ?? selected.defaultEffort };
    this.emit(r, { type: 'state', patch: r.selection });
    this.deps.recordModel?.(nativeModelKey('codex', selected.id), chosenEffort);
  }
  async recent(id: string, owner: NativeOwner, context: NativeContext, allFolders: boolean): Promise<NativeHistoryItem[]> {
    const r = this.actionRuntime(id, owner, context), target = structuredClone(r.target!);
    this.idle(r);
    if (typeof allFolders !== 'boolean') throw new Error('Invalid Codex history scope');
    const listing = r.recent = { items: [] as NativeHistoryItem[], target, entries: r.snapshot.projection.entries, completed: r.completed };
    const deadline = Date.now() + Math.min(this.deps.requestMs ?? 30000, 10000);
    const check = () => {
      this.checkContext(r, owner, context, target); this.idle(r);
      if (r.switching || r.recent !== listing || r.snapshot.projection.entries !== listing.entries || r.completed !== listing.completed) throw new Error('Stale Codex history');
    };
    const recent = await listCodexHistory(async (method, params) => {
      check();
      const remaining = deadline - Date.now();
      try {
        if (remaining <= 0) throw new Error('Codex history deadline');
        const result = await this.call(r, method, params, remaining, check);
        check(); return result;
      } catch (error) {
        check();
        // A slow continuation must not discard the earlier, fully checked pages.
        if (method === 'thread/list' && params.cursor && Date.now() >= deadline) return { data: [], nextCursor: null };
        throw error;
      }
    }, target, allFolders);
    check();
    const cwd = await codexThreadFolder(target, target.cwd);
    check();
    const terminals = this.terminalWriters();
    const items = new Map(recent.filter(item => item.id !== context.conversation && this.writerKey(r, target, item.id)
      && !terminals.has(item.id.toLowerCase())).map(item => [item.id, item]));
    for (const other of this.records.values()) {
      const original = other.target, session = other.snapshot.sessionId;
      if (other === r || !original || !session || !this.currentLive(other) || other.switching
        || other.owner.windowId !== owner.windowId || other.owner.webContentsId !== owner.webContentsId
        || !sameNativeTarget({ ...target, cwd: original.cwd }, original)) continue;
      let originalFolder: string;
      try { originalFolder = await codexThreadFolder(original, original.cwd); } catch { continue; }
      check();
      if (!allFolders && originalFolder !== cwd) continue;
      const listed = recent.find(item => item.id === session);
      const first = other.snapshot.projection.entries.find(entry => entry.message.role === 'user' && typeof entry.message.content === 'string');
      items.set(session, { id: session, title: listed?.title ?? ((typeof first?.message.content === 'string' && first.message.content.trim().slice(0, 200)) || 'Open conversation'),
        cwd: originalFolder, updatedAt: listed?.updatedAt ?? other.reportedAt ?? 0, openSurfaceId: other.snapshot.surfaceId });
    }
    check();
    listing.items = [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, CODEX_HISTORY_LIMIT);
    return structuredClone(listing.items);
  }
  async resumeRecent(id: string, owner: NativeOwner, context: NativeContext, session: string, authorize: () => Promise<void>, destination = id): Promise<void> {
    const r = this.actionRuntime(id, owner, context), listing = r.recent, original = structuredClone(r.target!);
    this.idle(r);
    const choice = listing?.items.find(item => item.id === session);
    if (!isCodexThreadId(session) || !choice || choice.openSurfaceId || !listing || !sameNativeTarget(listing.target, original)
      || typeof destination !== 'string' || !destination) throw new Error('Invalid Codex history selection');
    const target: NativeTarget = { ...original, cwd: choice.cwd };
    this.validateTarget(target);
    const available = () => {
      if (this.terminalWriters().has(session.toLowerCase())) throw new Error('Codex thread is active in a terminal');
    };
    const check = () => {
      this.checkContext(r, owner, context, original); this.idle(r); available();
      if (r.recent !== listing || r.snapshot.projection.entries !== listing.entries || r.completed !== listing.completed) throw new Error('Stale Codex history');
      if (destination !== id && this.attachIfPresent(destination, owner)) throw new Error('Codex history destination already exists');
    };
    check();
    if (destination === id && r.snapshot.projection.entries.length && !r.snapshot.sessionId) throw new Error('Codex source conversation is not persisted');
    r.switchingTo = this.reserve(r, target, session);
    r.switching = true;
    try {
      await launchDeadline(authorize(), this.deps.requestMs ?? 30000); check();
      if (await codexThreadFolder(target, choice.cwd) !== choice.cwd) throw new Error('Codex history folder changed');
      check();
      const updatedAt = await checkCodexRecent(async (method, params) => {
        check(); const result = await this.call(r, method, params, undefined, check); check(); return result;
      }, target, session, choice.updatedAt);
      check(); this.reserve(r, target, session);
      const verified = { ...choice, updatedAt };
      if (destination !== id) {
        // Transfer the reservation synchronously into the new lifetime before its first await.
        const sourceCheck = () => {
          this.checkContext(r, owner, context, original); this.idle(r); available();
          if (r.recent !== listing || r.snapshot.projection.entries !== listing.entries || r.completed !== listing.completed) throw new Error('Stale Codex history');
        };
        await this.startWith(destination, owner, target, async () => { sourceCheck(); await authorize(); sourceCheck(); }, { sessionId: session },
          { history: { check: sourceCheck, choice: verified, reservation: r } });
        try { sourceCheck(); } catch (error) { await this.stop(destination, owner).catch(() => {}); throw error; }
      } else {
        // Windows app-server helpers can hold inherited pipes for several seconds after exit.
        // Wait for close before reusing this surface; ordinary shutdown keeps its shorter budget.
        await this.stop(id, owner, false, original.host === 'windows' ? 10000 : undefined);
        if (r.destructive || this.records.get(id) !== r || this.quitting || !sameNativeTarget(r.target, original)
          || r.snapshot.generation !== context.generation || r.recent !== listing) throw new Error('Stale Codex history');
        available(); this.reserve(r, target, session);
        await this.startWith(id, owner, target, async () => { available(); await authorize(); available(); }, { restart: true, sessionId: session },
          { history: { check: available, choice: verified } });
      }
    } finally { r.switchingTo = undefined; r.switching = false; }
  }
  async switchThread(id: string, owner: NativeOwner, generation: string, action: 'new' | 'fork', thread: string | undefined, authorize: () => Promise<void>): Promise<void> {
    const r = this.live(id, owner, generation);
    this.idle(r);
    const source = r.snapshot.sessionId;
    if (!(action === 'new' && thread === undefined
      || action === 'fork' && source && source === this.conversation(r) && (thread === undefined || thread === source))) throw new Error('Invalid Codex thread selection');
    if (r.snapshot.projection.entries.length && !source) throw new Error('Codex source conversation is not persisted');
    const target = structuredClone(r.target!), entries = r.snapshot.projection.entries, completed = r.completed;
    const context = { generation, conversation: this.conversation(r)!, turnId: r.snapshot.projection.turnId };
    const check = () => {
      this.checkContext(r, owner, context, target); this.idle(r);
      if (r.snapshot.projection.entries !== entries || r.completed !== completed) throw new Error('Stale Codex conversation');
    };
    const origin = action === 'fork' ? { fork: source!, selection: this.sourceSelection(r) } : {};
    r.switching = true;
    try {
      await launchDeadline(authorize(), this.deps.requestMs ?? 30000); check();
      // A new process generation fences every in-flight operation and releases the previous writer.
      await this.stop(id, owner, false);
      if (r.destructive || this.records.get(id) !== r || this.quitting || !sameNativeTarget(r.target, target)
        || r.snapshot.generation !== generation) throw new Error('Codex tab closed');
      await this.startWith(id, owner, target, authorize, { restart: true }, origin);
    } finally { r.switching = false; }
  }
}
