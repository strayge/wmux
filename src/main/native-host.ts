/** One logical surface owns a process, independent of mounted React panes. */
import { TextDecoder } from 'util';
import { win32, posix } from 'path';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { MAX_NATIVE_HISTORY_BYTES, MAX_SCREENSHOTS, MAX_SCREENSHOT_BYTES, type NativeBatch, type NativeLaunchContext, type NativeSnapshot, type NativeStart, type NativeTarget } from '../shared/native-agent';
import { isWslDistroName } from '../shared/wsl-distro';
import type { ReportAgentParams } from './agent-state';
import { stopNative, type NativeInvocation, type NativeLinuxRoot } from './native-launch';
import { nativeImageMime } from './native-image';
import type { NativeModelPreferences } from '../shared/native-model-preferences';

export interface NativeOwner { windowId: string; webContentsId: number }
/** An explicit negative RPC reply is not a timeout or a missing acknowledgement. */
export class NativeRpcRejection extends Error {}
export interface NativeRuntime<S, E> {
  controller: AbortController; target?: NativeTarget; sessionKey?: string;
  owner: NativeOwner; snapshot: S; child?: ChildProcessWithoutNullStreams;
  root?: NativeLinuxRoot; writes: Promise<void>;
  launch?: Promise<S>; stop?: Promise<void>; closed: boolean; stopping?: boolean;
  destructive?: boolean; cleanup?: Promise<void>; cleanupDone?: boolean;
  /** Private child IDs cannot be reattached by a desktop surface. */
  transient?: boolean;
  writeTimers: Set<ReturnType<typeof setTimeout>>;
  notifications?: { timer?: ReturnType<typeof setTimeout> };
  diagnostics: string; batch: NativeBatch<E>['events']; batchBytes?: number; timer?: ReturnType<typeof setTimeout>;
}
export interface NativeHostDeps<E> {
  platform?: NodeJS.Platform;
  resolveTarget?(context: NativeLaunchContext, signal: AbortSignal): Promise<NativeTarget>;
  spawn(invocation: NativeInvocation, surfaceId: string, target: NativeTarget): ChildProcessWithoutNullStreams;
  force(child: ChildProcessWithoutNullStreams, target: NativeTarget, root?: NativeLinuxRoot): Promise<void>;
  ledger: { add(pid: number, image: string): void; remove(pid: number): void };
  publish(owner: NativeOwner, batch: NativeBatch<E>): void;
  notify?(owner: NativeOwner, event: { event: `${'Pi' | 'Codex'}${'Input' | 'Finished'}`; surfaceId: string }): void;
  report?(surfaceId: string, params?: ReportAgentParams): void;
  terminalSessions?(): string[];
  modelPreferences?(): NativeModelPreferences;
  recordModel?(key: string, level?: string): void;
  requestMs?: number;
}

/** Only bounded, byte-sniffed images cross the prompt bridge, never renderer-chosen paths or MIME types. */
export function promptScreenshots(value: unknown): { mimeType: string; data: string }[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length || value.length > MAX_SCREENSHOTS) throw new Error('Invalid screenshots');
  let total = 0;
  const images: { mimeType: string; data: string }[] = [];
  for (const bytes of value) {
    if (!(bytes instanceof Uint8Array)) throw new Error('Invalid screenshot bytes');
    total += bytes.byteLength;
    if (total > MAX_SCREENSHOT_BYTES) throw new Error('Screenshots too large');
    const image = Buffer.from(bytes);
    images.push({ mimeType: nativeImageMime(image), data: image.toString('base64') });
  }
  return images;
}

/** Fatal UTF-8 decoding and LF-only framing, including split multibyte characters. */
export class NativeJsonl {
  private decoder = new TextDecoder('utf-8', { fatal: true });
  private buffer = '';
  private size = 0;
  private dropping = false;
  constructor(protected accept: (record: Record<string, unknown>) => void,
    private pending?: ReadonlyMap<string, { command?: string; history?: 'pi' | 'codex' }>) {}
  protected oversized(_prefix: string): void { throw new Error('RPC record too large'); }
  push(bytes: Uint8Array, final = false): void {
    // Search each incoming byte once, not the entire history prefix on every pipe read.
    let start = 0;
    while (start < bytes.length || final) {
      const at = bytes.indexOf(10, start);
      const part = bytes.subarray(start, at < 0 ? bytes.length : at);
      this.size += part.length;
      const large = this.size > 32 * 1024 * 1024;
      if (this.dropping || large && (this.size > MAX_NATIVE_HISTORY_BYTES || !this.pending || ![...this.pending.values()].some(p => p.history))) {
        if (!this.dropping) {
          const prefix = this.buffer.slice(0, 192) + Buffer.from(part.subarray(0, 192)).toString();
          this.oversized(prefix);
          this.decoder = new TextDecoder('utf-8', { fatal: true });
          this.buffer = '';
        }
        this.size = 0; this.dropping = at < 0;
        if (at < 0) break;
        start = at + 1; continue;
      }
      this.buffer += this.decoder.decode(part, { stream: at < 0 && !final });
      if (at < 0) break;
      const line = this.buffer.replace(/\r$/, '');
      this.buffer = ''; this.size = 0; start = at + 1;
      if (!line) continue;
      const value = JSON.parse(line);
      if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Invalid RPC record');
      if (large) {
        const pending = this.pending?.get(value.id);
        const reply = pending?.history === 'pi' ? value.type === 'response' && value.command === pending.command
          && (value.command === 'get_messages' || value.command === 'get_entries')
          : pending?.history === 'codex' && !Object.hasOwn(value, 'method') && Object.hasOwn(value, 'result');
        if (!reply) { this.oversized(line.slice(0, 192)); continue; }
      }
      this.accept(value);
    }
    if (final && (this.buffer || this.dropping)) throw new Error('Truncated RPC record');
  }
}

export function launchDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native agent launch deadline')), ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

export abstract class NativeHost<S extends NativeSnapshot<unknown>, E, R extends NativeRuntime<S, E>, D extends NativeHostDeps<E>> {
  protected abstract parser(r: R): NativeJsonl;
  protected abstract parseRoot(line: string): NativeLinuxRoot | undefined;
  protected abstract phase(r: R): void;
  protected abstract closed(r: R): void;
  protected abstract clear(r: R): void;
  protected abstract rejectPending(r: R, error: Error): void;
  protected abstract shutdown(r: R): Promise<void>;
  protected abstract empty(): S['projection'];
  protected abstract conversation(r: R): string | undefined;
  protected records = new Map<string, R>();
  private tombstones = new Map<string, { owner: NativeOwner; snapshot: S }>();
  protected quitting = false;
  constructor(protected deps: D, protected provider: 'Pi' | 'Codex') {}
  get pendingCount(): number { return [...this.records.values()].filter(r => r.snapshot.phase === 'starting' || !!r.child && (!r.closed || !r.cleanupDone) || r.stopping).length; }
  has(id: string): boolean {
    const r = this.records.get(id);
    return !!r?.child && !r.closed && !r.stopping;
  }
  protected owned(id: string, owner: NativeOwner): R {
    const r = this.records.get(id);
    if (!r || r.owner.windowId !== owner.windowId || r.owner.webContentsId !== owner.webContentsId) throw new Error(`Unauthorized native ${this.provider} owner`);
    return r;
  }
  /** Repeated file authorization must not clone the transcript and its embedded images. */
  liveIdentity(id: string, owner: NativeOwner) {
    const r = this.owned(id, owner);
    if (!r.child || !this.currentLive(r) || this.quitting) return;
    const { generation, phase } = r.snapshot;
    return { generation, phase, target: r.target, conversation: this.conversation(r) };
  }
  /** The renderer can mount before an explicit launch, or restore an unused tab. */
  attachIfPresent(id: string, owner: NativeOwner): S | undefined {
    if (!this.records.has(id) && !this.tombstones.has(id)) return undefined;
    return this.attach(id, owner);
  }
  attach(id: string, owner: NativeOwner): S {
    const tombstone = this.tombstones.get(id);
    if (tombstone) {
      if (tombstone.owner.windowId !== owner.windowId || tombstone.owner.webContentsId !== owner.webContentsId) throw new Error(`Unauthorized native ${this.provider} owner`);
      return structuredClone(tombstone.snapshot);
    }
    return structuredClone(this.owned(id, owner).snapshot);
  }
  protected launch(r: R, input: NativeStart, authorize: () => Promise<void>, restart: boolean,
    prepare: () => void, invocationFor: (target: NativeTarget) => Promise<NativeInvocation>, initialize: () => Promise<void>): Promise<S> {
    const { surfaceId: id } = r.snapshot, { owner } = r;
    if (this.quitting) return Promise.reject(new Error(`Native ${this.provider} is shutting down`));
    const tombstone = this.tombstones.get(id);
    const displaced = tombstone && (tombstone.owner.windowId !== owner.windowId || tombstone.owner.webContentsId !== owner.webContentsId) ? tombstone : undefined;
    if (tombstone) {
      if (!displaced && !restart) return Promise.resolve(this.attach(id, owner));
      this.tombstones.delete(id);
    }
    const existing = this.records.get(id);
    if (existing) {
      const old = this.owned(id, owner);
      if (!restart || old.launch) return old.launch ?? Promise.resolve(this.attach(id, owner));
      if (old.stopping || !['failed', 'stopped'].includes(old.snapshot.phase) || old.child && (!old.closed || !old.cleanupDone)) return Promise.reject(new Error(`Native ${this.provider} runtime is not safely closed`));
      old.destructive = true; this.release(old); this.tombstones.delete(id);
    }
    // Reserve BEFORE any await: close/quit can cancel authorization and discovery.
    this.records.set(id, r);
    let authorized = false;
    r.launch = (async () => {
      try {
        prepare();
        await launchDeadline(authorize(), this.deps.requestMs ?? 30000);
        this.checkStarting(r);
        authorized = true;
        const target = input?.host === 'context'
          ? await launchDeadline(this.deps.resolveTarget ? this.deps.resolveTarget(input, r.controller.signal) : Promise.reject(new Error(`Native ${this.provider} target resolver unavailable`)), this.deps.requestMs ?? 30000)
          : input;
        this.checkStarting(r);
        this.validateTarget(target);
        r.target = target; r.snapshot.target = target;
        const invocation = await launchDeadline(invocationFor(target), this.deps.requestMs ?? 30000);
        this.checkStarting(r);
        const child = r.child = this.deps.spawn(invocation, id, target);
        const parser = this.parser(r);
        child.stdout.on('data', (data: Buffer) => { if (this.records.get(id) !== r) return; try { parser.push(data); } catch (e) { this.fail(r, e); void this.stop(id, owner, false).catch(() => {}); } });
        let stderr = '';
        child.stderr.on('data', (data: Buffer) => {
          if (this.records.get(id) !== r) return;
          const text = data.toString('utf8');
          r.diagnostics = (r.diagnostics + text).slice(-8192);
          if (target.host !== 'wsl') return;
          stderr += text;
          let at: number;
          while ((at = stderr.indexOf('\n')) >= 0) {
            const line = stderr.slice(0, at).replace(/\r$/, ''); stderr = stderr.slice(at + 1);
            try {
              const root = this.parseRoot(line);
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
          if (this.records.get(id) !== r) return;
          r.closed = true;
          try { parser.push(new Uint8Array(), true); } catch (e) { this.fail(r, e); }
          this.rejectPending(r, new Error(`Native ${this.provider} exited: ` + r.diagnostics));
          if (child.pid && target.host !== 'darwin') this.deps.ledger.remove(child.pid);
          this.closed(r);
          if (!r.stopping && !r.destructive) { r.snapshot.phase = 'failed'; r.snapshot.error ??= `Native ${this.provider} exited`; }
          this.phase(r);
          if (!r.stop) void this.stop(id, owner, false).catch(() => {});
          this.release(r);
        });
        if (child.pid && target.host !== 'darwin') this.deps.ledger.add(child.pid, invocation.file.replaceAll('\\', '/').split('/').pop()!);
        await initialize();
        if (!this.currentLive(r)) throw new Error(`Native ${this.provider} launch cancelled`);
        return this.attach(id, owner);
      } catch (error) {
        r.controller.abort();
        if (r.snapshot.phase === 'starting' || r.snapshot.phase === 'live') this.fail(r, error);
        if (r.child && !r.stop) void this.stop(id, owner, false).catch(() => {});
        throw error;
      }
    })().finally(() => {
      r.launch = undefined;
      // A rejected or cancelled claim must not replace the previous owner's closed lifetime.
      if (displaced && !authorized && this.records.get(id) === r) {
        clearTimeout(r.timer); r.batch = [];
        this.records.delete(id);
        this.tombstones.set(id, displaced);
      } else this.release(r);
    });
    return r.launch;
  }
  protected currentLive(r: R): boolean { return this.records.get(r.snapshot.surfaceId) === r && r.snapshot.phase === 'live' && !r.closed && !r.stopping; }
  /** Attention is owner-only and best-effort; delivery cannot fail a user RPC or change blocking. */
  protected sendNotification(r: R, kind: 'Input' | 'Finished'): void {
    try { this.deps.notify?.(r.owner, { event: `${this.provider}${kind}`, surfaceId: r.snapshot.surfaceId }); } catch { /* The owning window may be closing. */ }
  }
  protected clearNotificationTimer(n: R['notifications']): void {
    clearTimeout(n?.timer); if (n) n.timer = undefined;
  }
  /** Providers retain their completion evidence; only the quiet window and lifetime fence are shared. */
  protected scheduleNotification(r: R, n: NonNullable<R['notifications']>, finish: () => void): void {
    const timer = n.timer = setTimeout(() => {
      if (n.timer !== timer) return;
      n.timer = undefined;
      if (r.notifications === n && this.currentLive(r) && !this.quitting) finish();
    }, 1500);
  }
  protected checkStarting(r: R): void { if (r.snapshot.phase !== 'starting' || this.quitting) throw new Error(`Native ${this.provider} launch cancelled`); }
  protected validateTarget(t: NativeTarget): void {
    if (!t || typeof t.cwd !== 'string' || /[\0\r\n]/.test(t.cwd)) throw new Error(`Invalid native ${this.provider} target`);
    const platform = this.deps.platform;
    if (platform && platform !== (t.host === 'darwin' ? 'darwin' : 'win32')) throw new Error(`Native ${this.provider} target is unavailable on this platform`);
    if (t.host === 'darwin' && posix.isAbsolute(t.cwd) && !t.cwd.startsWith('//')) return;
    if (t.host === 'windows' && win32.isAbsolute(t.cwd) && win32.parse(t.cwd).root.length > 1 && !/^\\\\wsl(?:\$|\.localhost)\\/i.test(win32.normalize(t.cwd))) return;
    if (t.host === 'wsl' && typeof t.distro === 'string' && isWslDistroName(t.distro) && t.cwd.startsWith('/') && (t.user === undefined || typeof t.user === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/.test(t.user))) return;
    throw new Error(`Native ${this.provider} requires an explicit macOS, Windows or WSL target`);
  }
  protected queue(r: R, seq: number, event: E): void {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    // A single authenticated history reply may be large; never batch several large image records together.
    if ((r.batchBytes ?? 0) + bytes > 32 * 1024 * 1024) this.flush(r);
    r.batch.push({ seq, event });
    r.batchBytes = (r.batchBytes ?? 0) + bytes;
    if (!r.timer) r.timer = setTimeout(() => this.flush(r), 16);
    if (r.batch.length >= 128 || r.batchBytes >= 32 * 1024 * 1024) this.flush(r);
  }
  protected flush(r: R): void {
    clearTimeout(r.timer); r.timer = undefined;
    if (this.records.get(r.snapshot.surfaceId) !== r || !r.batch.length) return;
    const events = r.batch; r.batch = []; r.batchBytes = 0;
    this.deps.publish(r.owner, { surfaceId: r.snapshot.surfaceId, generation: r.snapshot.generation, events });
  }
  protected fail(r: R, error: unknown): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    r.snapshot.error = String(error); r.snapshot.phase = 'failed';
    this.rejectPending(r, new Error(String(error)));
    this.phase(r);
  }
  protected send(r: R, record: object, check: () => boolean, written?: () => void): Promise<void> {
    const write = r.writes.then(() => new Promise<void>((resolve, reject) => {
      if (this.records.get(r.snapshot.surfaceId) !== r || !r.child || r.closed || r.child.stdin.destroyed) { reject(new Error(`Native ${this.provider} is not connected`)); return; }
      if (!check()) { resolve(); return; }
      // Serialize through completion callbacks rather than growing stdin's buffer.
      const timer = setTimeout(() => {
        r.writeTimers.delete(timer);
        if (this.records.get(r.snapshot.surfaceId) !== r) { reject(new Error(`Native ${this.provider} closed`)); return; }
        const error = new Error(`Native ${this.provider} stdin deadline`); reject(error); this.fail(r, error);
        void this.stop(r.snapshot.surfaceId, r.owner, false).catch(() => {});
      }, 5000);
      r.writeTimers.add(timer);
      r.child.stdin.write(JSON.stringify(record) + '\n', error => {
        clearTimeout(timer); r.writeTimers.delete(timer);
        if (error) { reject(error); return; }
        written?.();
        resolve();
      });
    }));
    r.writes = write.catch(() => {});
    return write;
  }
  private forceRuntime(r: R): Promise<void> {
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
        if (!r.root) throw new Error(`Linux ${this.provider} identity unavailable; wrapper exit does not prove cleanup`);
        await this.deps.force(r.child!, target, r.root);
      }
      r.cleanupDone = true;
      // The stop waiter can time out before the bounded cleanup attempts finish.
      if (!r.stopping && r.closed) this.finishStop(r);
    })().finally(() => { r.cleanup = undefined; });
    return r.cleanup;
  }
  private finishStop(r: R): void {
    if (this.records.get(r.snapshot.surfaceId) !== r) return;
    if (r.destructive || r.snapshot.phase !== 'failed') r.snapshot.phase = 'stopped';
    this.phase(r);
    this.release(r);
  }
  private release(r: R): void {
    if (this.records.get(r.snapshot.surfaceId) !== r || !r.destructive || r.launch || r.stopping || r.child && (!r.closed || !r.cleanupDone)) return;
    this.rejectPending(r, new Error(`Native ${this.provider} closed`));
    this.clear(r);
    for (const timer of r.writeTimers) clearTimeout(timer);
    r.writeTimers.clear();
    this.flush(r);
    if (r.child) {
      r.child.removeAllListeners();
      r.child.stdout.removeAllListeners(); r.child.stderr.removeAllListeners(); r.child.stdin.removeAllListeners();
    }
    if (!r.transient) this.tombstones.set(r.snapshot.surfaceId, { owner: r.owner, snapshot: { ...r.snapshot, projection: this.empty() } });
    this.records.delete(r.snapshot.surfaceId);
    r.child = undefined; r.root = undefined; r.diagnostics = ''; r.snapshot.projection = this.empty();
  }
  stop(id: string, owner: NativeOwner, destructive = true, timeoutMs = 1700): Promise<void> {
    if (this.tombstones.has(id)) { this.attach(id, owner); return Promise.resolve(); }
    const r = this.owned(id, owner);
    r.destructive ||= destructive;
    r.controller.abort();
    if (r.stop) { if (!r.stopping && r.cleanupDone) this.finishStop(r); return r.stop; }
    r.stopping = true;
    if (destructive || r.snapshot.phase !== 'failed') r.snapshot.phase = 'stopping';
    this.phase(r);
    let succeeded = false;
    r.stop = (async () => {
      if (r.child) {
        const force = () => this.forceRuntime(r);
        // close means both pipes drained; a WSL wrapper can still leave its Linux root.
        if (r.closed) await force();
        else await stopNative(r.child, () => this.shutdown(r), force, timeoutMs);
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
  closeOwner(owner: NativeOwner): Promise<unknown[]> { return Promise.allSettled([...this.records].filter(([, r]) => r.owner.windowId === owner.windowId && r.owner.webContentsId === owner.webContentsId).map(([id]) => this.stop(id, owner))); }
  stopAll(): Promise<unknown[]> { this.quitting = true; return Promise.allSettled([...this.records].map(([id, r]) => this.stop(id, r.owner))); }
  forceAll(): Promise<unknown[]> { this.quitting = true; return Promise.allSettled([...this.records.values()].filter(r => !!r.child && !r.cleanupDone).map(r => this.forceRuntime(r).then(() => this.finishStop(r)))); }
}
