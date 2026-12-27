import { randomUUID } from 'crypto';
import { MAX_BTW_CHARS, MAX_NATIVE_HISTORY_BYTES, type NativeBtw, type NativeBtwEvent, type NativeMessage } from '../shared/native-agent';
import type { PiModel, PiRecord, PiThinkingLevel } from '../shared/pi-native-state';
import { btwPrompt, finishBtw } from './native-btw';

/** Never supply an unfinished group of tool calls to a second agent loop. */
export function piBtwSeed(data: unknown, parentId: string): string {
  const messages = (data as { messages?: NativeMessage[] })?.messages;
  if (!Array.isArray(messages)) throw Error('Invalid Pi messages');
  const pending = new Set<string>();
  let boundary = messages.length;
  for (const [index, message] of messages.entries()) {
    // An interrupted tool call in an earlier turn cannot invalidate later turns.
    if (message.role === 'user' || message.role === 'assistant') pending.clear();
    if (message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error' && Array.isArray(message.content)) {
      for (const block of message.content) if (block.type === 'toolCall') {
        if (!pending.size) boundary = index;
        if (typeof block.id !== 'string') throw Error('Invalid Pi tool call');
        pending.add(block.id);
      }
    }
    if (message.role === 'toolResult' && message.toolCallId) pending.delete(message.toolCallId);
  }
  const context = pending.size ? messages.slice(0, boundary) : messages;
  if (!context.some(message => message.role === 'user')) throw Error('Start a Pi conversation before asking a side question');
  const seed = JSON.stringify({ messages: context, parentId, guidance: btwPrompt('') });
  if (Buffer.byteLength(seed) > MAX_NATIVE_HISTORY_BYTES) throw Error('Pi history is too large for BTW');
  return seed;
}

type Rpc = (type: string, fields?: Record<string, unknown>, check?: () => void) => Promise<unknown>;
type Result = { op: string; error?: string; id: string; file?: string; updatedAt?: number };

/** Only the in-memory child can consume the snapshot. Its private command never carries conversation data. */
export class PiBtw {
  readonly nonce = randomUUID();
  readonly surface = `btw-${this.nonce}`;
  private readonly command = `wmux-btw-${this.nonce}`;
  private readonly key = `wmux:btw:${this.nonce}`;
  private result?: Result;
  private seed?: string;
  private active?: 'init' | 'save';
  private dialogError?: string;
  private providerError?: string;
  private completed = '';
  private received = false;
  private length = 0;
  private streaming = false;
  ready = false;
  moving = false;
  stopped = false;
  constructor(readonly model: PiModel, readonly effort: PiThinkingLevel,
    private chat: () => NativeBtw | undefined, private emit: (event: NativeBtwEvent) => void,
    private terminate: () => void) {}

  private async control(rpc: Rpc, op: 'init' | 'save', check: () => void): Promise<Result> {
    const catalog = await rpc('get_commands') as { commands?: { name: string; source: string }[] };
    if (!Array.isArray(catalog?.commands) || catalog.commands.filter(c => c.name === this.command && c.source === 'extension').length !== 1) {
      throw Error('Pi BTW extension is unavailable');
    }
    this.active = op;
    try {
      const reply = await rpc('prompt', { message: `/${this.command} ${op}` }, check) as { disposition?: string };
      check();
      const result = this.result;
      if (result?.error) throw Error(String(result.error).slice(0, 1000));
      if (this.seed || reply?.disposition !== 'handled' || result?.op !== op || typeof result.id !== 'string' || !result.id) throw Error(`Pi could not ${op} BTW`);
      return result;
    } finally { this.result = undefined; this.active = undefined; this.seed = undefined; }
  }

  async initialize(rpc: Rpc, seed: string, check: () => void): Promise<void> {
    this.seed = seed;
    const result = await this.control(rpc, 'init', check);
    const state = await rpc('get_state') as { sessionId?: string; sessionFile?: string; model?: PiModel; thinkingLevel?: string };
    check();
    if (state?.sessionId !== result.id || state.sessionFile != null || state.model?.id !== this.model.id
        || state.model.provider !== this.model.provider || state.thinkingLevel !== this.effort) throw Error('Pi did not restore the requested temporary session');
    this.ready = true;
  }

  async save(rpc: Rpc, check: () => void) {
    const { id, file, updatedAt } = await this.control(rpc, 'save', check);
    if (typeof file !== 'string' || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) throw Error('Invalid saved Pi session');
    return { id: file, sessionId: id, title: '', updatedAt };
  }

  async ask(rpc: Rpc, chat: NativeBtw, text: string, check: () => void) {
    check();
    this.dialogError = this.providerError = undefined;
    this.completed = '';
    this.received = this.streaming = false;
    this.length = chat.messages.reduce((n, m) => n + m.text.length, 0);
    const result = await rpc('prompt', { message: btwPrompt(text) }, check) as { disposition?: string };
    if (result?.disposition !== 'started') throw Error('Pi did not start a BTW reply');
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.seed = undefined;
    this.terminate();
  }
  fail(reason: unknown) {
    if (this.stopped) return;
    const chat = this.chat();
    if (chat) this.emit({ type: 'btw', btw: { ...finishBtw(chat, String(reason)), movable: false } });
    this.close();
  }
  private append(text: string) {
    if (!text || this.stopped) return;
    if (!this.streaming && this.completed) text = '\n\n' + text;
    this.streaming = true;
    this.length += text.length;
    if (this.length > MAX_BTW_CHARS) { this.fail('BTW output limit exceeded'); return; }
    this.emit({ type: 'btw_delta', text });
  }
  receive(event: PiRecord, write: (response: PiRecord) => Promise<void>): void {
    const chat = this.chat();
    if (!chat || this.stopped) return;
    if (event.type === 'extension_ui_request') {
      if (event.method === 'setStatus' && event.statusKey === this.key && this.active && typeof event.statusText === 'string') {
        try { this.result = JSON.parse(event.statusText); } catch { this.fail('Invalid Pi BTW response'); }
      } else if (['input', 'select', 'confirm', 'editor'].includes(String(event.method))) {
        const init = this.active === 'init' && event.method === 'input' && event.title === this.key && event.placeholder === 'init' && this.seed;
        if (init) this.seed = undefined;
        else this.dialogError = 'A Pi dialog was cancelled. Interactive requests require a regular pane.';
        void write({ type: 'extension_ui_response', id: event.id, ...(init ? { value: init } : { cancelled: true }) }).catch(e => this.fail(e));
      }
      return;
    }
    if (!this.ready || this.active || !chat.busy) return;
    const message = event.message as PiRecord | undefined;
    if (this.providerError && (event.type === 'auto_retry_start' || event.type === 'message_update' || event.type === 'message_end' && message?.role === 'assistant')) {
      const last = chat.messages.at(-1)!;
      this.length -= last.text.length - this.completed.length;
      this.providerError = undefined;
      this.emit({ type: 'btw', btw: { ...chat, messages: [...chat.messages.slice(0, -1), { ...last, text: this.completed }] } });
    }
    if (event.type === 'message_update') {
      const delta = event.assistantMessageEvent as PiRecord | undefined;
      if (delta?.type === 'text_delta' && typeof delta.delta === 'string') {
        this.append(delta.delta);
      }
    } else if (event.type === 'message_end' && message?.role === 'assistant') {
      if (!this.streaming && Array.isArray(message.content)) for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') this.append(block.text);
      }
      this.streaming = false;
      this.received = message.stopReason === 'stop';
      if (message.stopReason === 'error') this.providerError = String(message.errorMessage ?? 'Pi BTW request failed');
      else this.completed = this.chat()?.messages.at(-1)?.text ?? '';
    } else if (event.type === 'agent_settled') {
      const error = this.providerError ?? this.dialogError ?? (!this.received && !event.aborted ? 'Pi did not return a BTW reply' : undefined);
      this.emit({ type: 'btw', btw: { ...finishBtw(chat, error), movable: this.received && !event.aborted } });
    }
  }
}
