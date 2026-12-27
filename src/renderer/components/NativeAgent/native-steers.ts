import type { CodexSnapshot } from '../../../shared/codex-native-state';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { MAX_SCREENSHOT_BYTES, type NativeActions, type NativeAgent, type NativeContext } from '../../../shared/native-agent';
import type { PiPresentation } from '../../utils/pi-native-presentation';
import { promptText } from './NativeComposer';
import { appendInput } from './native-input-history';

type Draft = Pick<PiPresentation, 'draft' | 'screenshots'>;
type Steer = Draft & { id: number; due: number; uncertain?: boolean };
type Connection = { provider: NativeAgent; bridge: NativeActions & Pick<PiNativeBridge, 'steerTurn'> };
type Snapshot = PiNativeSnapshot | CodexSnapshot;
const grace = 5000;

export function nativeContext(snapshot: Snapshot): NativeContext {
  const p = snapshot.projection;
  return 'busy' in p ? { generation: snapshot.generation, conversation: p.conversation ?? snapshot.generation, turnId: p.steerRun }
    : { generation: snapshot.generation, conversation: p.threadId ?? '', turnId: p.turnId };
}

export function slashName(text: string): string | undefined {
  return /^\/([^\s/\\]+)(?:\s|$)/.exec(text)?.[1];
}

/** Only unsent drafts are ours to edit. Neither provider can revoke a handed-off steer. */
export class NativeSteers {
  readonly items: Steer[] = [];
  editing?: { item: Steer; saved: Draft };
  sending?: Steer;
  paused = false;
  stale = false;
  byTurn = false;
  private boundary?: string;
  private nextId = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private connection?: Connection;
  private context?: NativeContext;
  private blocked = false;
  private failure?: string;
  private turn?: string;
  private settled?: string;
  private starting = false;
  constructor(private id: string, private p: PiPresentation) {}

  observe(connection: Connection, snapshot: Snapshot) {
    const next = nativeContext(snapshot);
    const previous = this.context;
    const projection = snapshot.projection;
    this.connection = connection;
    if (this.p.commandPending && this.p.commandPending.generation !== next.generation) this.p.commandPending = undefined;
    this.context = next;
    this.byTurn = 'busy' in projection && !!projection.steerByTurn && !!connection.bridge.steerTurn;
    this.blocked = snapshot.phase !== 'live' || ('busy' in projection
      ? !!(projection.dialogs.length || projection.questions?.length || projection.busy && !projection.steerRun) : !!projection.requests.length);
    // The start acknowledgement may precede the batched turn ID, or a very
    // short run may already have settled by the time the batch arrives.
    if (next.turnId || this.settled !== projection.steerSettled) this.starting = false;
    this.settled = projection.steerSettled;
    if (this.items.length) {
      if (previous && (previous.generation !== next.generation || previous.conversation !== next.conversation)) {
        this.stale = true;
        if (this.editing) this.finishEdit(false);
      }
      if (snapshot.phase !== 'live' || projection.steerFailure !== this.failure || next.turnId && this.turn && next.turnId !== this.turn) this.pause();
      if (!this.turn) this.turn = next.turnId;
      this.schedule();
    }
    this.failure = projection.steerFailure;
    const token = 'busy' in projection && this.byTurn ? projection.steerBoundary : undefined;
    if (token !== this.boundary) {
      this.boundary = token;
      if (token) void this.deliverTurn(connection, next, token);
    }
  }
  detach(connection?: Connection) {
    if (connection && this.connection !== connection) return;
    clearTimeout(this.timer); this.timer = undefined;
    this.connection = undefined;
  }
  add() {
    if (this.stale || !this.context || this.editing || !this.connection) return;
    const p = this.p;
    if (this.items.length >= 32 || p.draft.length > 1_000_000 || !this.fits()) {
      p.promptNotice = { key: 'native.queueLimit' }; this.refresh(); return;
    }
    if (!this.items.length) this.turn = this.context.turnId;
    this.items.push({ id: ++this.nextId, draft: p.draft, screenshots: p.screenshots, due: performance.now() + grace });
    p.draft = ''; p.screenshots = undefined; p.editorHeight = undefined; p.promptNotice = '';
    this.refresh();
  }
  private fits(except?: Steer) {
    const size = (d: Draft) => d.screenshots?.reduce((n, chip) => n + chip.file.size, 0) ?? 0;
    return this.items.reduce((n, item) => n + (item === except ? 0 : size(item)), size(this.p)) <= 4 * MAX_SCREENSHOT_BYTES;
  }
  edit(item: Steer) {
    if (this.editing || this.sending === item || item.uncertain || this.stale || !this.items.includes(item)) return;
    const p = this.p;
    this.editing = { item, saved: { draft: p.draft, screenshots: p.screenshots } };
    p.draft = item.draft; p.screenshots = item.screenshots;
    this.refresh();
  }
  finishEdit(save: boolean) {
    if (!this.editing) return;
    const { item, saved } = this.editing, p = this.p;
    if (save) {
      if (!p.draft.trim() && !p.screenshots?.length) return;
      if (slashName(p.draft)) { p.promptNotice = { key: 'native.noQueuedCommand' }; this.refresh(); return; }
      if (p.draft.length > 1_000_000 || !this.fits(item)) { p.promptNotice = { key: 'native.queueLimit' }; this.refresh(); return; }
      item.draft = p.draft; item.screenshots = p.screenshots;
    }
    const due = performance.now() + grace;
    for (const held of this.items.slice(this.items.indexOf(item))) held.due = due;
    this.editing = undefined;
    Object.assign(p, saved); p.promptNotice = '';
    this.refresh();
  }
  remove(item: Steer) {
    if (item === this.sending || this.editing?.item === item) return;
    const index = this.items.indexOf(item);
    if (index >= 0) this.items.splice(index, 1);
    this.refresh();
  }
  pause() {
    if (!this.items.length || this.paused) return;
    this.paused = true; this.refresh();
  }
  resume() {
    if (this.stale || this.sending || this.items.some(item => item.uncertain)) return;
    this.p.promptNotice = '';
    this.turn = this.context?.turnId;
    this.paused = false; this.refresh();
  }
  private refresh() {
    if (!this.items.length) this.starting = this.stale = this.paused = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.schedule(); this.p.onPromptSettled?.();
  }
  private ready(item: Steer) {
    return this.items[0] === item && !this.starting && !this.sending && !this.blocked && !this.stale && !this.paused && this.editing?.item !== item;
  }
  private schedule() {
    const first = this.items[0];
    if (!first || this.timer || !this.connection || !this.ready(first) || this.byTurn && this.context?.turnId) return;
    // Pi can settle while the head is being edited. Once idle, submit it as
    // a normal prompt rather than waiting for a turn that will never come.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.byTurn || !this.context?.turnId) void this.dispatch(first);
    }, this.byTurn ? 0 : Math.max(0, first.due - performance.now()));
  }
  private attached(connection: Connection, context: NativeContext) {
    // Remounts replace the props object, not necessarily the live conversation.
    return this.connection?.provider === connection.provider && this.connection.bridge === connection.bridge
      && this.context?.generation === context.generation && this.context.conversation === context.conversation && this.context.turnId === context.turnId;
  }
  private async deliverTurn(connection: Connection, context: NativeContext, boundary: string) {
    // Only the prefix present when Pi asked can enter this poll. Each extra
    // write needs another one-use token, issued only in Pi's all-at-once mode.
    const pending = this.items.slice();
    let token: string | undefined = boundary;
    for (const item of pending) {
      if (this.boundary !== boundary || !this.attached(connection, context) || !this.ready(item)) break;
      token = await this.dispatch(item, token, item !== pending.at(-1));
      if (!token) return;
    }
    await connection.bridge.steerTurn!(this.id, context, token).catch(() => {});
  }
  private async dispatch(item: Steer, token?: string, more?: boolean): Promise<string | undefined> {
    const context = this.context, connection = this.connection;
    if (!connection || !context || !this.ready(item)) return token;
    const boundary = this.boundary;
    this.sending = item;
    this.refresh();
    let written = false;
    try {
      const text = promptText(item.draft, item.screenshots ?? []);
      const images = item.screenshots?.length ? await Promise.all(item.screenshots.map(async s => new Uint8Array(await s.file.arrayBuffer()))) : undefined;
      if (this.paused || this.blocked || this.stale || !this.attached(connection, context) || token && this.boundary !== boundary) return token;
      if (!context.turnId) { this.turn = undefined; this.starting = true; }
      written = true; // IPC itself may fail without a reply.
      const result = token ? await connection.bridge.steerTurn!(this.id, context, token, { text, images, more })
        : await connection.bridge.steer(this.id, context, text, images);
      if (!('started' in result && result.started)) this.starting = false;
      written = result.written && !result.rejected;
      if (token && !written && !result.error) return; // Expired before claiming; still ours.
      if (result.error || !written) throw Error(result.error ?? 'Steer not sent');
      if (!this.stale && this.p.inputHistory) this.p.inputHistory = appendInput(connection.provider, this.p.inputHistory, item.draft);
      this.items.shift();
      return 'next' in result ? result.next : undefined;
    } catch (error) {
      this.starting = false;
      item.uncertain = written;
      this.p.promptNotice = String(error); this.paused = true;
      if (!written) return token;
    } finally {
      this.sending = undefined; this.refresh();
    }
  }
}
