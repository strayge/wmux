/** Ephemeral prediction forks use the installed Codex 0.166.0 protocol, without changing CLI permissions. */
import { MAX_BTW_CHARS, type NativeBtw, type NativeBtwRequest, type NativeTarget } from '../shared/native-agent';
import type { CodexEvent } from '../shared/codex-native-state';
import { beginBtw, btwPrompt, checkBtw, finishBtw } from './native-btw';
import { codexThreadFolder, isCodexThreadId } from './codex-native-threads';

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
interface Run { id: string; turnId?: string; stopped?: boolean; items: Map<string, string> }
interface Session { id: string; threadId?: string; run?: Run; unusable?: boolean; turns: Set<string> }
interface Deps {
  current(): boolean;
  value(): NativeBtw | undefined;
  emit(event: CodexEvent): void;
  call(method: string, params: Json, check?: () => void): Promise<Json>;
  target(): NativeTarget;
  conversation(): string;
  selection(): { model: string; effort?: string } | undefined;
  available(thread: string): boolean;
  quarantine(thread: string): string | undefined;
}

export class CodexBtw {
  private session?: Session;
  // Ephemeral threads can still deliver queued notifications after unsubscribe or a main-session switch.
  private threads = new Map<string, { root: string; turnId?: string }>();
  private opening?: Session;
  private sources = new Set<string>();
  private candidates = new Set<string>();
  constructor(private deps: Deps) {}
  owns(thread: unknown): boolean { return typeof thread === 'string' && this.threads.has(thread); }
  private claim(thread: unknown, root?: string): boolean {
    if (!isCodexThreadId(thread) || thread === this.deps.conversation()) return false;
    if (this.threads.has(thread)) return true;
    if (!this.deps.available(thread)) return false;
    const tracked = { root: root ?? thread, turnId: undefined as string | undefined };
    this.threads.set(thread, tracked);
    tracked.turnId = this.deps.quarantine(thread);
    if (root && this.session?.threadId !== root && tracked.turnId) void this.release(thread, tracked.turnId);
    return true;
  }
  private tree(session: Session, run?: Run): Map<string, string | undefined> {
    const threads = new Map([...this.threads].filter(([, value]) => value.root === session.threadId).map(([id, value]) => [id, value.turnId]));
    if (session.threadId) threads.set(session.threadId, run?.turnId ?? threads.get(session.threadId));
    return threads;
  }
  private async release(threadId: string, turnId?: string): Promise<void> {
    if (turnId) await this.deps.call('turn/interrupt', { threadId, turnId }).catch(() => {});
    await this.deps.call('thread/unsubscribe', { threadId }).catch(() => {});
  }
  private active(session: Session, run: Run): boolean {
    const value = this.deps.value();
    return this.deps.current() && this.session === session && session.run === run && !run.stopped
      && value?.id === session.id && value.run === run.id && value.busy;
  }
  private finish(session: Session, run: Run, error?: string): void {
    if (!this.active(session, run)) return;
    this.deps.emit({ type: 'btw', btw: finishBtw(this.deps.value()!, error) });
  }
  private fail(session: Session, run: Run, error: string): void {
    this.finish(session, run, error);
    session.unusable = true; run.stopped = true;
    void this.interrupt(session, run);
  }
  private async interrupt(session: Session, run?: Run): Promise<void> {
    await Promise.all([...this.tree(session, run)].map(async ([threadId, turnId]) => {
      if (turnId) await this.deps.call('turn/interrupt', { threadId, turnId }).catch(() => {});
    }));
  }
  invalidate(): void {
    const session = this.session, run = session?.run;
    if (!session) return;
    session.unusable = true;
    if (run) {
      const value = this.deps.value();
      if (value?.busy && value.id === session.id && value.run === run.id) this.deps.emit({ type: 'btw', btw: finishBtw(value, 'Codex session ended') });
      run.stopped = true;
    }
  }
  async clear(unsubscribe = true): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    if (session.run) session.run.stopped = true;
    if (unsubscribe) await Promise.all([...this.tree(session, session.run)].map(([threadId, turnId]) => this.release(threadId, turnId)));
    else await this.interrupt(session, session.run);
  }
  async request(request: NativeBtwRequest): Promise<void> {
    checkBtw(this.deps.value(), request);
    if (request.op === 'move') throw new Error('Codex BTW cannot be moved');
    if (request.op === 'discard') {
      this.deps.emit({ type: 'btw' });
      await this.clear(); return;
    }
    if (request.op === 'stop') {
      const session = this.session, run = session?.run;
      if (!session || !run) throw new Error('Stale Codex BTW run');
      this.finish(session, run); run.stopped = true;
      if (this.tree(session, run).size) {
        try { await Promise.all([...this.tree(session, run)].map(async ([threadId, turnId]) => {
          if (turnId) await this.deps.call('turn/interrupt', { threadId, turnId });
        })); }
        catch (error) {
          session.unusable = true;
          if (this.session === session && this.deps.current()) this.deps.emit({ type: 'btw', btw: finishBtw(this.deps.value()!, String(error)) });
          throw error;
        }
      }
      return;
    }
    if (request.op !== 'ask') throw new Error('Invalid Codex BTW action');
    if (this.opening && this.opening !== this.session) throw new Error('Codex BTW fork is still opening');
    if (this.session?.unusable) throw new Error('Codex BTW is unavailable. Discard it to start again.');
    if (this.session?.run) throw new Error('Codex BTW is still stopping');
    const value = beginBtw(this.deps.value(), request.text);
    const session = this.session ??= { id: value.id, turns: new Set() };
    const run: Run = { id: value.run, items: new Map() };
    session.run = run;
    this.deps.emit({ type: 'btw', btw: value });
    const check = () => { if (!this.active(session, run)) throw new Error('Stale Codex BTW run'); };
    try {
      if (!session.threadId) {
        const source = this.deps.conversation(), target = structuredClone(this.deps.target());
        this.opening = session; this.sources.add(source);
        const response = await this.deps.call('thread/fork', { threadId: source, experimentalPredictionMode: true,
          ephemeral: true, excludeTurns: true, config: { thread_unload_delay_secs: 0 } }, check);
        const thread = response.thread;
        const candidate = object(thread) && typeof thread.id === 'string' && this.candidates.delete(thread.id);
        if (!object(thread) || !isCodexThreadId(thread.id) || thread.id === source || this.owns(thread.id) && !candidate
          || thread.forkedFromId !== source || !this.claim(thread.id)) throw new Error('Invalid ephemeral Codex BTW fork');
        session.threadId = thread.id;
        if (thread.ephemeral !== true) throw new Error('Invalid ephemeral Codex BTW fork');
        const cwd = await codexThreadFolder(target, target.cwd);
        if (await codexThreadFolder(target, thread.cwd) !== cwd
          || response.cwd !== undefined && await codexThreadFolder(target, response.cwd) !== cwd) throw new Error('Codex BTW fork belongs to a different folder');
        if (this.session !== session || !this.deps.current()) {
          await this.release(thread.id); return;
        }
        if (run.stopped) { session.run = undefined; return; }
      }
      check();
      const result = await this.deps.call('turn/start', { threadId: session.threadId, ...this.deps.selection(),
        input: [{ type: 'text', text: btwPrompt(request.text), text_elements: [] }] }, check);
      if (!object(result.turn) || typeof result.turn.id !== 'string' || !result.turn.id
        || run.turnId && run.turnId !== result.turn.id || !run.turnId && session.turns.has(result.turn.id)) throw new Error('Invalid Codex BTW turn');
      run.turnId = result.turn.id; session.turns.add(run.turnId);
      if (session.run === run) this.threads.get(session.threadId!)!.turnId = run.turnId;
      if (this.session !== session || run.stopped || !this.deps.current()) {
        await this.interrupt(session, run); return;
      }
      if (['completed', 'failed', 'interrupted'].includes(String(result.turn.status))) {
        this.notify('turn/completed', { threadId: session.threadId, turn: result.turn });
      }
    } catch (error) {
      if (this.active(session, run)) this.fail(session, run, String(error));
      else if (this.session === session && run.stopped && !run.turnId) { session.unusable = true; session.run = undefined; }
      if (session.threadId && (this.session !== session || session.unusable)) await this.release(session.threadId, run.turnId);
      throw error;
    } finally {
      if (this.opening === session) {
        this.opening = undefined;
        for (const thread of this.candidates) { this.candidates.delete(thread); void this.release(thread, this.threads.get(thread)?.turnId); }
      }
    }
  }
  decline(params: Json): void {
    const session = this.session, run = session?.run;
    if (session && run && typeof params.threadId === 'string' && this.threads.get(params.threadId)?.root === session.threadId
      && params.threadId !== session.threadId && this.threads.get(params.threadId)?.turnId === params.turnId) {
      this.fail(session, run, 'Codex BTW action denied: side conversations cannot request approvals or user input.');
    } else if (session && run && params.threadId === session.threadId && typeof params.turnId === 'string'
      && (params.turnId === run.turnId || !run.turnId && !session.turns.has(params.turnId))) {
      run.turnId = params.turnId; session.turns.add(run.turnId);
      this.fail(session, run, 'Codex BTW action denied: side conversations cannot request approvals or user input.');
    }
  }
  private text(session: Session, run: Run, itemId: unknown, text: unknown, append: boolean): void {
    if (!this.active(session, run) || typeof itemId !== 'string' || typeof text !== 'string') return;
    if (!run.items.has(itemId) && run.items.size >= 128) { this.fail(session, run, 'Codex BTW output limit reached'); return; }
    const value = this.deps.value()!, previous = value.messages.at(-1)!.text;
    const available = MAX_BTW_CHARS - value.messages.slice(0, -1).reduce((n, message) => n + message.text.length, 0);
    const old = run.items.get(itemId) ?? '';
    const oversized = text.length + (append ? old.length : 0) > available;
    run.items.set(itemId, (append ? old : '') + text.slice(0, available));
    const joined = [...run.items.values()].join('\n\n'), bounded = joined.slice(0, available);
    if (bounded !== previous) {
      if (bounded.startsWith(previous)) this.deps.emit({ type: 'btw_delta', text: bounded.slice(previous.length) });
      else this.deps.emit({ type: 'btw', btw: { ...value, messages: [...value.messages.slice(0, -1), { role: 'assistant', text: bounded }] } });
    }
    if (oversized || joined.length > available) this.fail(session, run, 'Codex BTW output limit reached. Discard it to start again.');
  }
  notify(method: string, params: Json): boolean {
    if (method === 'thread/started' && object(params.thread)) {
      const thread = params.thread, source = object(thread.source) && thread.source;
      if (thread.ephemeral === true && typeof thread.forkedFromId === 'string' && this.sources.has(thread.forkedFromId)
        && !this.owns(thread.id) && this.claim(thread.id)) {
        // A fork can announce itself before its reply, or after that reply's deadline.
        if (this.opening) this.candidates.add(thread.id as string);
        else void this.release(thread.id as string, this.threads.get(thread.id as string)?.turnId);
      }
      const agent = source && object(source.subAgent) && source.subAgent;
      const spawn = agent && object(agent.thread_spawn) && agent.thread_spawn;
      const parent = typeof thread.parentThreadId === 'string' ? thread.parentThreadId : spawn && spawn.parent_thread_id;
      if (typeof parent === 'string' && this.owns(parent)) this.claim(thread.id, this.threads.get(parent)!.root);
      if (this.owns(thread.id)) return true;
    }
    if (typeof params.threadId !== 'string' || !this.owns(params.threadId)) return false;
    const tracked = this.threads.get(params.threadId)!;
    if ((method === 'item/started' || method === 'item/completed') && object(params.item)
      && params.item.type === 'collabAgentToolCall' && params.item.tool === 'spawnAgent'
      && params.item.senderThreadId === params.threadId && Array.isArray(params.item.receiverThreadIds)) {
      for (const receiver of params.item.receiverThreadIds.slice(0, 128)) this.claim(receiver, tracked.root);
    }
    if (method === 'turn/started' && object(params.turn) && typeof params.turn.id === 'string') tracked.turnId = params.turn.id;
    if (method === 'turn/completed' && object(params.turn) && params.turn.id === tracked.turnId) tracked.turnId = undefined;
    const session = this.session, run = session?.run;
    if (!session || tracked.root !== session.threadId) {
      if (method === 'turn/started' && tracked.turnId) void this.release(params.threadId, tracked.turnId);
      return true;
    }
    if (!run || params.threadId !== session.threadId || !this.deps.current()) return true;
    if (method === 'turn/started' && object(params.turn) && typeof params.turn.id === 'string') {
      if (session.turns.has(params.turn.id)) return true;
      if (run.turnId && run.turnId !== params.turn.id) { this.fail(session, run, 'Overlapping Codex BTW turns'); return true; }
      run.turnId = params.turn.id; session.turns.add(run.turnId);
      if (run.stopped) void this.interrupt(session, run);
    } else if (method === 'turn/completed' && object(params.turn) && params.turn.id === run.turnId) {
      if (Array.isArray(params.turn.items)) for (const item of params.turn.items) {
        if (object(item) && item.type === 'agentMessage') this.text(session, run, item.id, item.text, false);
      }
      const error = object(params.turn.error) && typeof params.turn.error.message === 'string' ? params.turn.error.message
        : params.turn.status === 'failed' ? 'Codex BTW failed' : undefined;
      this.finish(session, run, error);
      session.run = undefined;
    } else if (run.turnId && params.turnId === run.turnId) {
      if (method === 'item/agentMessage/delta') this.text(session, run, params.itemId, params.delta, true);
      else if (method === 'item/completed' && object(params.item) && params.item.type === 'agentMessage') this.text(session, run, params.item.id, params.item.text, false);
      else if (method === 'error' && params.willRetry !== true && object(params.error) && typeof params.error.message === 'string') this.fail(session, run, params.error.message);
    }
    return true;
  }
}
