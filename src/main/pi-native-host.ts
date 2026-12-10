/**
 * Main-owned Pi RPC (Windows 1.6.0 / Linux 1.6.1). Attach is read-only;
 * destructive store/window transitions own lifetime. No SDK or user-config writes.
 */
import type { ReportAgentParams } from './agent-state';
import { randomUUID } from 'crypto';
import { TextDecoder } from 'util';
import { win32 } from 'path';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { emptyPiProjection, reducePiEvent, type PiRecord, type PiNativeTarget, type PiNativeStart, type PiNativeLaunchContext, type PiNativeSnapshot, type PiNativeBatch, type PiPromptDisposition, type PiModel } from '../shared/pi-native-state';
import { windowsPiInvocation, wslPiInvocation, spawnPiNative, stopPiNative, forceWindowsPi, forceWslPi, parsePiNativeLinuxRoot, type PiNativeInvocation, type PiNativeLinuxRoot } from './pi-native-launch';

export interface PiNativeOwner { windowId: string; webContentsId: number }
interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
interface Runtime {
  controller: AbortController; target?: PiNativeTarget;
  attention: Map<string, { answered: boolean; duringRun: boolean }>;
  declared?: string; reportedAt?: number;
  owner: PiNativeOwner; snapshot: PiNativeSnapshot; child?: ChildProcessWithoutNullStreams;
  root?: PiNativeLinuxRoot; pending: Map<string, Pending>; writes: Promise<void>;
  launch?: Promise<PiNativeSnapshot>; stop?: Promise<void>; closed: boolean; stopping?: boolean;
  destructive?: boolean; cleanup?: Promise<void>; cleanupDone?: boolean;
  dialogs: Map<string, ReturnType<typeof setTimeout>>;
  writeTimers: Set<ReturnType<typeof setTimeout>>;
  diagnostics: string; batch: PiNativeBatch['events']; timer?: ReturnType<typeof setTimeout>;
}
export interface PiNativeHostDeps {
  resolveTarget?(context: PiNativeLaunchContext, signal: AbortSignal): Promise<PiNativeTarget>;
  invocation(target: PiNativeTarget): Promise<PiNativeInvocation>;
  spawn(invocation: PiNativeInvocation): ChildProcessWithoutNullStreams;
  force(child: ChildProcessWithoutNullStreams, target: PiNativeTarget, root?: PiNativeLinuxRoot): Promise<void>;
  ledger: { add(pid: number, image: string): void; remove(pid: number): void };
  publish(owner: PiNativeOwner, batch: PiNativeBatch): void;
  report?(surfaceId: string, params?: ReportAgentParams): void;
  requestMs?: number;
}
export const piNativeProcessDeps = {
  invocation: async (target: PiNativeTarget) => target.host === 'windows' ? windowsPiInvocation(target.cwd) : wslPiInvocation(target),
  spawn: spawnPiNative,
  force: async (child: ChildProcessWithoutNullStreams, target: PiNativeTarget, root?: PiNativeLinuxRoot) => {
    if (target.host === 'windows') await forceWindowsPi(child, 1500);
    else {
      if (!root) {
        await forceWindowsPi(child, 1500);
        throw new Error('Linux Pi identity unavailable; wrapper exit does not prove cleanup');
      }
      await Promise.all([forceWslPi(target, root, process.env, 1500), forceWindowsPi(child, 1500)]);
    }
  },
};

/** Fatal UTF-8 decoding and LF-only framing, including split multibyte characters. */
export class PiJsonl {
  private decoder = new TextDecoder('utf-8', { fatal: true });
  private buffer = '';
  constructor(private accept: (record: PiRecord) => void) {}
  push(bytes: Uint8Array, final = false): void {
    this.buffer += this.decoder.decode(bytes, { stream: !final });
    let at: number;
    while ((at = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '');
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      const value = JSON.parse(line);
      if (!value || Array.isArray(value) || typeof value.type !== 'string') throw new Error('Invalid Pi RPC record');
      this.accept(value);
    }
    if (this.buffer.length > 32 * 1024 * 1024) throw new Error('Pi RPC record too large');
    if (final && this.buffer) throw new Error('Truncated Pi RPC record');
  }
}

function launchDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native Pi launch deadline')), ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

export class PiNativeHost {
  private records = new Map<string, Runtime>();
  private tombstones = new Map<string, { owner: PiNativeOwner; snapshot: PiNativeSnapshot }>();
  private quitting = false;
  constructor(private deps: PiNativeHostDeps) {}
  get pendingCount(): number { return [...this.records.values()].filter(r => r.snapshot.phase === 'starting' || !!r.child && (!r.closed || !r.cleanupDone) || r.stopping).length; }
  private owned(id: string, owner: PiNativeOwner): Runtime {
    const r = this.records.get(id);
    if (!r || r.owner.windowId !== owner.windowId || r.owner.webContentsId !== owner.webContentsId) throw new Error('Unauthorized native Pi owner');
    return r;
  }
  attach(id: string, owner: PiNativeOwner): PiNativeSnapshot {
    const tombstone = this.tombstones.get(id);
    if (tombstone) {
      if (tombstone.owner.windowId !== owner.windowId || tombstone.owner.webContentsId !== owner.webContentsId) throw new Error('Unauthorized native Pi owner');
      return structuredClone(tombstone.snapshot);
    }
    return structuredClone(this.owned(id, owner).snapshot);
  }
  start(id: string, owner: PiNativeOwner, input: PiNativeStart, authorize: () => Promise<void>): Promise<PiNativeSnapshot> {
    if (this.quitting) return Promise.reject(new Error('Native Pi is shutting down'));
    if (this.tombstones.has(id)) return Promise.resolve(this.attach(id, owner));
    const existing = this.records.get(id);
    if (existing) { const r = this.owned(id, owner); return r.launch ?? Promise.resolve(this.attach(id, owner)); }
    // Reserve BEFORE any await: close/quit can cancel authorization and discovery.
    const r: Runtime = { controller: new AbortController(), owner, snapshot: { surfaceId: id, generation: randomUUID(), seq: 0, target: input?.host === 'context' ? undefined : input, phase: 'starting', projection: emptyPiProjection() }, pending: new Map(), attention: new Map(), writes: Promise.resolve(), closed: false, diagnostics: '', batch: [], dialogs: new Map(), writeTimers: new Set() };
    this.records.set(id, r);
    r.launch = (async () => {
      try {
        await launchDeadline(authorize(), this.deps.requestMs ?? 30000);
        this.checkStarting(r);
        const target = input?.host === 'context'
          ? await launchDeadline(this.deps.resolveTarget ? this.deps.resolveTarget(input, r.controller.signal) : Promise.reject(new Error('Native Pi target resolver unavailable')), this.deps.requestMs ?? 30000)
          : input;
        this.checkStarting(r);
        this.validateTarget(target);
        r.target = target; r.snapshot.target = target;
        this.emit(r, { type: 'runtime_target', target });
        const invocation = await launchDeadline(this.deps.invocation(target), this.deps.requestMs ?? 30000);
        this.checkStarting(r);
        const child = r.child = this.deps.spawn(invocation);
        const parser = new PiJsonl(event => this.receive(r, event));
        child.stdout.on('data', (data: Buffer) => { try { parser.push(data); } catch (e) { this.fail(r, e); void this.stop(id, owner, false).catch(() => {}); } });
        let stderr = '';
        child.stderr.on('data', (data: Buffer) => {
          const text = data.toString('utf8');
          r.diagnostics = (r.diagnostics + text).slice(-8192);
          stderr += text;
          let at: number;
          while ((at = stderr.indexOf('\n')) >= 0) {
            const line = stderr.slice(0, at).replace(/\r$/, ''); stderr = stderr.slice(at + 1);
            try {
              const root = parsePiNativeLinuxRoot(line);
              if (root && !r.root) {
                r.root = root;
                // A failed wrapper-only stop must not strand a subsequently captured group.
                if (!r.stopping && (r.stop || r.destructive || r.snapshot.phase === 'failed') && !r.cleanupDone) {
                  void this.forceRuntime(r).then(() => this.finishStop(r)).catch(() => {});
                }
              }
            } catch (e) { this.fail(r, e); }
          }
          stderr = stderr.slice(-8192);
        });
        child.stdin.on('error', e => this.fail(r, e));
        child.on('error', e => this.fail(r, e));
        child.once('close', () => {
          r.closed = true;
          try { parser.push(new Uint8Array(), true); } catch (e) { this.fail(r, e); }
          this.rejectPending(r, new Error('Native Pi exited: ' + r.diagnostics));
          if (child.pid) this.deps.ledger.remove(child.pid);
          for (const timer of r.dialogs.values()) clearTimeout(timer);
          r.dialogs.clear();
          this.emit(r, { type: 'runtime_closed' });
          if (!r.stopping && !r.destructive) { r.snapshot.phase = 'failed'; r.snapshot.error ??= 'Native Pi exited'; }
          this.emit(r, { type: 'runtime_phase', phase: r.snapshot.phase, error: r.snapshot.error });
          if (!r.stop) void this.stop(id, owner, false).catch(() => {});
          this.release(r);
        });
        if (child.pid) this.deps.ledger.add(child.pid, invocation.file.replaceAll('\\', '/').split('/').pop()!);
        await this.request(r, 'get_state');
        // Fresh launch only; no prompt may be sent until initialization completes.
        await this.request(r, 'get_messages');
        this.checkStarting(r);
        r.snapshot.phase = 'live';
        this.emit(r, { type: 'runtime_phase', phase: 'live' });
        return this.attach(id, owner);
      } catch (error) {
        r.controller.abort();
        if (r.snapshot.phase === 'starting') this.fail(r, error);
        if (r.child && !r.stop) void this.stop(id, owner, false).catch(() => {});
        throw error;
      }
    })().finally(() => { r.launch = undefined; this.release(r); });
    return r.launch;
  }
  private checkStarting(r: Runtime): void { if (r.snapshot.phase !== 'starting' || this.quitting) throw new Error('Native Pi launch cancelled'); }
  private validateTarget(t: PiNativeTarget): void {
    if (!t || typeof t.cwd !== 'string' || /[\0\r\n]/.test(t.cwd)) throw new Error('Invalid native Pi target');
    if (t.host === 'windows' && win32.isAbsolute(t.cwd) && win32.parse(t.cwd).root.length > 1 && !/^\\\\wsl(?:\$|\.localhost)\\/i.test(win32.normalize(t.cwd))) return;
    if (t.host === 'wsl' && typeof t.distro === 'string' && t.distro.length > 0 && !/[\0\r\n]/.test(t.distro) && t.cwd.startsWith('/') && (t.user === undefined || typeof t.user === 'string' && !!t.user && !/[\0\r\n]/.test(t.user))) return;
    throw new Error('Native Pi requires an explicit Windows or WSL target');
  }
  private emit(r: Runtime, event: PiRecord): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    const seq = ++r.snapshot.seq;
    r.snapshot.projection = reducePiEvent(r.snapshot.projection, event, `${r.snapshot.generation}:${seq}`);
    this.declare(r, event);
    r.batch.push({ seq, event });
    if (!r.timer) r.timer = setTimeout(() => this.flush(r), 16);
    if (r.batch.length >= 128) this.flush(r);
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
  private flush(r: Runtime): void {
    clearTimeout(r.timer); r.timer = undefined;
    if (!r.batch.length) return;
    const events = r.batch; r.batch = [];
    this.deps.publish(r.owner, { surfaceId: r.snapshot.surfaceId, generation: r.snapshot.generation, events });
  }
  private receive(r: Runtime, event: PiRecord): void {
    if (event.type === 'response') {
      const p = r.pending.get(String(event.id));
      if (!p) return;
      r.pending.delete(String(event.id)); clearTimeout(p.timer);
      if (event.success === true) {
        if (event.command === 'get_state') {
          const state = event.data as { isStreaming?: boolean; isCompacting?: boolean; model?: unknown };
          this.emit(r, { type: 'initial_state', busy: !!state?.isStreaming || !!state?.isCompacting, model: state?.model });
        }
        if (event.command === 'get_messages') {
          const messages = (event.data as { messages?: unknown[] })?.messages ?? [];
          for (const message of messages) {
            const m = message as { role?: string; timestamp?: number; toolCallId?: string };
            const exists = r.snapshot.projection.entries.some(e => m.toolCallId ? e.message.toolCallId === m.toolCallId : m.timestamp !== undefined && e.message.timestamp === m.timestamp && e.message.role === m.role);
            if (!exists) this.emit(r, { type: 'message_end', message });
          }
        }
        p.resolve(event.data);
      } else p.reject(new Error(String(event.error ?? 'Pi RPC failed')));
    } else {
      // Unknown additive records never become a second transcript or IPC flood.
      if (!/^(agent_(start|end|settled)|message_(start|update|end)|tool_execution_(start|update|end)|auto_retry_(start|end)|compaction_(start|end)|summarization_retry_(scheduled|attempt_start|finished)|queue_update|extension_ui_request|extension_error)$/.test(event.type)) return;
      this.emit(r, event);
      if (event.type === 'extension_ui_request' && r.snapshot.projection.dialogs.some(d => d.id === event.id) && typeof event.timeout === 'number' && event.timeout > 0) {
        const id = String(event.id);
        clearTimeout(r.dialogs.get(id));
        r.dialogs.set(id, setTimeout(() => { r.dialogs.delete(id); this.emit(r, { type: 'dialog_closed', id, expired: true }); }, Math.min(event.timeout, 2147483647)));
      }
    }
  }
  private rejectPending(r: Runtime, error: Error): void {
    for (const p of r.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    r.pending.clear();
  }
  private fail(r: Runtime, error: unknown): void {
    r.snapshot.error = String(error); r.snapshot.phase = 'failed';
    this.rejectPending(r, new Error(String(error)));
    this.emit(r, { type: 'runtime_phase', phase: 'failed', error: r.snapshot.error });
  }
  private write(r: Runtime, record: PiRecord): Promise<void> {
    const write = r.writes.then(() => new Promise<void>((resolve, reject) => {
      if (record.type !== 'extension_ui_response' && !r.pending.has(String(record.id))) { resolve(); return; }
      if (!r.child || r.closed || r.child.stdin.destroyed) { reject(new Error('Native Pi is not connected')); return; }
      // Serialize through completion callbacks rather than growing stdin's buffer.
      const timer = setTimeout(() => {
        r.writeTimers.delete(timer);
        const error = new Error('Native Pi stdin deadline'); reject(error); this.fail(r, error);
        void this.stop(r.snapshot.surfaceId, r.owner, false).catch(() => {});
      }, 5000);
      r.writeTimers.add(timer);
      r.child.stdin.write(JSON.stringify(record) + '\n', error => {
        clearTimeout(timer); r.writeTimers.delete(timer);
        if (error) { reject(error); return; }
        // This is handoff to stdin, not acknowledgment that Pi consumed the answer.
        if (record.type === 'extension_ui_response' && !r.closed && !r.stopping && r.snapshot.phase === 'live') {
          r.attention.delete(String(record.id));
          this.reportStatus(r);
        }
        resolve();
      });
    }));
    r.writes = write.catch(() => {});
    return write;
  }
  private request(r: Runtime, type: string, fields: Record<string, unknown> = {}, ms = this.deps.requestMs ?? 30000): Promise<unknown> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { r.pending.delete(id); reject(new Error(`Native Pi ${type} deadline`)); }, ms);
      r.pending.set(id, { resolve, reject, timer });
      void this.write(r, { ...fields, type, id }).catch(error => { const p = r.pending.get(id); if (p) { clearTimeout(timer); r.pending.delete(id); reject(error); } });
    });
  }
  private live(id: string, owner: PiNativeOwner): Runtime { const r = this.owned(id, owner); if (r.snapshot.phase !== 'live') throw new Error('Native Pi is not live'); return r; }
  async prompt(id: string, owner: PiNativeOwner, message: string): Promise<PiPromptDisposition> {
    if (typeof message !== 'string' || !message.trim() || message.length > 1000000) throw new Error('Invalid Pi prompt');
    const data = await this.request(this.live(id, owner), 'prompt', { message, streamingBehavior: 'steer' }) as { disposition?: PiPromptDisposition };
    if (!['started', 'queued', 'handled'].includes(String(data?.disposition))) throw new Error('Invalid Pi prompt disposition');
    return data.disposition!;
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
    const model = await this.request(r, 'set_model', { provider, modelId }) as PiModel;
    this.emit(r, { type: 'model_changed', model });
    return model;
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
  private forceRuntime(r: Runtime): Promise<void> {
    if (r.cleanup) return r.cleanup;
    if (r.cleanupDone || !r.child) return Promise.resolve();
    const target = r.target!;
    const root = r.root;
    r.cleanup = (async () => {
      try { await this.deps.force(r.child!, target, root); }
      catch (error) {
        // taskkill can drain the tagged identity while its bounded wait is in flight.
        if (target.host !== 'wsl' || root || !r.root) throw error;
      }
      if (target.host === 'wsl' && !root) {
        if (!r.root) throw new Error('Linux Pi identity unavailable; wrapper exit does not prove cleanup');
        await this.deps.force(r.child!, target, r.root);
      }
      r.cleanupDone = true;
      // The stop waiter can time out before the bounded cleanup attempts finish.
      if (!r.stopping && r.closed) this.finishStop(r);
    })().finally(() => { r.cleanup = undefined; });
    return r.cleanup;
  }
  private finishStop(r: Runtime): void {
    if (r.destructive || r.snapshot.phase !== 'failed') r.snapshot.phase = 'stopped';
    this.emit(r, { type: 'runtime_phase', phase: r.snapshot.phase, error: r.snapshot.error });
    this.release(r);
  }
  private release(r: Runtime): void {
    if (!r.destructive || r.launch || r.stopping || r.child && (!r.closed || !r.cleanupDone)) return;
    this.rejectPending(r, new Error('Native Pi closed'));
    for (const timer of r.dialogs.values()) clearTimeout(timer);
    r.dialogs.clear();
    for (const timer of r.writeTimers) clearTimeout(timer);
    r.writeTimers.clear();
    this.flush(r);
    if (r.child) {
      r.child.removeAllListeners();
      r.child.stdout.removeAllListeners(); r.child.stderr.removeAllListeners(); r.child.stdin.removeAllListeners();
    }
    this.tombstones.set(r.snapshot.surfaceId, { owner: r.owner, snapshot: { ...r.snapshot, projection: emptyPiProjection() } });
    this.records.delete(r.snapshot.surfaceId);
    r.child = undefined; r.root = undefined; r.diagnostics = ''; r.snapshot.projection = emptyPiProjection();
  }
  stop(id: string, owner: PiNativeOwner, destructive = true): Promise<void> {
    if (this.tombstones.has(id)) { this.attach(id, owner); return Promise.resolve(); }
    const r = this.owned(id, owner);
    r.destructive ||= destructive;
    r.controller.abort();
    if (r.stop) { if (!r.stopping && r.cleanupDone) this.finishStop(r); return r.stop; }
    r.stopping = true;
    if (destructive || r.snapshot.phase !== 'failed') r.snapshot.phase = 'stopping';
    this.emit(r, { type: 'runtime_phase', phase: r.snapshot.phase, error: r.snapshot.error });
    let succeeded = false;
    r.stop = (async () => {
      if (r.child) {
        const force = () => this.forceRuntime(r);
        // close means both pipes drained; a WSL wrapper can still leave its Linux root.
        if (r.closed) await force();
        else await stopPiNative(r.child, async () => { await this.cancelDialogs(r); await this.request(r, 'abort', {}, 500); }, force, 1700);
      }
      succeeded = true;
      this.finishStop(r);
    })().catch(error => { if (!r.snapshot.error) this.fail(r, error); throw error; }).finally(() => {
      r.stopping = false;
      if (!succeeded) r.stop = undefined;
      this.release(r);
    });
    return r.stop;
  }
  closeOwner(owner: PiNativeOwner): Promise<unknown[]> { return Promise.allSettled([...this.records].filter(([, r]) => r.owner.windowId === owner.windowId && r.owner.webContentsId === owner.webContentsId).map(([id]) => this.stop(id, owner))); }
  stopAll(): Promise<unknown[]> { this.quitting = true; return Promise.allSettled([...this.records].map(([id, r]) => this.stop(id, r.owner))); }
  forceAll(): Promise<unknown[]> { this.quitting = true; return Promise.allSettled([...this.records.values()].filter(r => !!r.child && !r.cleanupDone).map(r => this.forceRuntime(r).then(() => this.finishStop(r)))); }
}
