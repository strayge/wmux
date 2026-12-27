/** One private Pi input at a time. Never forward the nonce or a private dialog ID to the desktop. */
import { randomUUID } from 'crypto';
import { withToolArgs, type PiChildTranscript, type PiEntry, type PiRecord } from '../shared/pi-native-state';
import { childMessage } from '../shared/pi-child-results';
import { nativeImageMime } from './native-image';
import { isThinkingLevel, type PiChildAction, type PiSubagent } from '../shared/pi-native-subagents';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
function readRow(value: unknown): PiSubagent | undefined {
  if (!value || typeof value !== 'object') return;
  const row = value as PiSubagent;
  if (!row.token || !uuid.test(row.token) || typeof row.agentId !== 'string' || !row.agentId || row.agentId.length > 128
    || !['strayge', 'tintinweb', 'gotgenes', 'edxeth', 'nicobailon'].includes(row.provider ?? '') || !['accepted', 'active', 'completed', 'failed', 'stopped', 'unknown'].includes(row.status)) return;
  const clean: PiSubagent = { id: `child:${row.token}`, token: row.token, provider: row.provider, agentId: row.agentId, status: row.status, inspect: row.inspect === true, turnLimit: row.turnLimit === true, truncated: row.truncated === true };
  if (row.provider === 'gotgenes' && Array.isArray(row.actions)) {
    const allowed: PiChildAction[] = row.status === 'active' ? ['steer', 'stop'] : ['completed', 'failed', 'stopped'].includes(row.status) ? ['resume'] : [];
    clean.actions = allowed.filter(action => row.actions!.includes(action));
  }
  for (const key of ['toolCallId', 'name', 'description', 'prompt', 'activity', 'result', 'error'] as const) {
    const field = row[key];
    if (typeof field === 'string' && field.length <= (key === 'toolCallId' ? 256 : 16384)) clean[key] = field;
  }
  if (typeof row.model === 'string' && row.model.length <= 256) clean.model = row.model;
  if (isThinkingLevel(row.thinkingLevel)) clean.thinkingLevel = row.thinkingLevel;
  for (const key of ['toolUses', 'durationMs', 'startedAt'] as const) {
    const field = row[key];
    if (typeof field === 'number' && Number.isSafeInteger(field) && field >= 0) clean[key] = field;
  }
  return clean;
}

function readTranscript(value: unknown): PiChildTranscript | undefined {
  if (typeof value === 'string') return value.length <= 65536 ? value : undefined;
  if (!Array.isArray(value) || !value.length || value.length > 200) return;
  const entries: PiEntry[] = [];
  const toolArgs = new Map<string, unknown>();
  let previous = -1;
  for (const row of value) {
    if (!Number.isSafeInteger(row?.offset) || row.offset <= previous) return;
    previous = row.offset;
    const message = childMessage(row.message, part => typeof part.imageId === 'string' && uuid.test(part.imageId) ? part.imageId : undefined);
    if (!message) return;
    entries.push({ id: `child:${row.offset}`, message: withToolArgs(message, toolArgs), complete: true });
  }
  return JSON.stringify(entries).length <= 512 * 1024 ? entries : undefined;
}

function readImage(image: PiRecord | undefined, id: string): string | undefined {
  if (image?.id !== id || typeof image.data !== 'string' || image.data.length > 8 * 1024 * 1024) return;
  try {
    const bytes = Buffer.from(image.data, 'base64');
    const mime = nativeImageMime(bytes);
    if (mime === image.mimeType && bytes.toString('base64') === image.data) return `data:${mime};base64,${image.data}`;
  } catch { /* Invalid images do not invalidate the transcript. */ }
}

export class PiChildren {
  readonly nonce = randomUUID();
  private key = `wmux:subagents:${this.nonce}`;
  private input?: string;
  private pending?: { id: string; inspect: boolean; imageId?: string; resolve(value: PiChildTranscript | boolean): void; reject(error: Error): void };

  get pendingMutation(): boolean { return !!this.pending && !this.pending.inspect; }

  reset(): void {
    this.input = undefined;
    this.pending?.reject(new Error('Pi child view expired'));
    this.pending = undefined;
  }

  receive(event: PiRecord, context: string | undefined, publish: (row: PiSubagent) => void): boolean {
    if (event.method === 'input' && event.title === this.key) {
      if (context && event.placeholder === context && typeof event.id === 'string' && uuid.test(event.id)) this.input = event.id;
      return true;
    }
    if (event.method !== 'setStatus' || event.statusKey !== this.key) return false;
    if (!context || typeof event.statusText !== 'string') return true;
    const large = event.statusText.length > 262144;
    if (large && (!this.pending?.imageId || event.statusText.length > 8 * 1024 * 1024 + 1024)) return true;
    let data;
    try { data = JSON.parse(event.statusText); } catch { return true; }
    if (data?.context !== context || large && data.reply !== this.pending?.id) return true;
    if (data.reply !== undefined) {
      if (this.pending && this.pending.id === data.reply) {
        if (!this.pending.inspect && typeof data.accepted === 'boolean') this.pending.resolve(data.accepted);
        else {
          const transcript = !this.pending.inspect || data.error ? undefined
            : this.pending.imageId ? readImage(data.image, this.pending.imageId) : readTranscript(data.transcript);
          if (transcript !== undefined) this.pending.resolve(transcript);
          else this.pending.reject(new Error('Pi child transcript unavailable'));
        }
      }
    } else {
      const row = readRow(data.row);
      if (row) publish(row);
    }
    return true;
  }

  private retire(id: string): void {
    if (this.pending?.id === id) this.pending = undefined;
  }

  async request(context: string, token: string, op: PiChildAction | 'inspect', message: string | undefined,
    send: (event: PiRecord, check: () => void) => Promise<void>, imageId?: string): Promise<PiChildTranscript | boolean> {
    if (imageId !== undefined && (op !== 'inspect' || typeof imageId !== 'string' || !uuid.test(imageId))) throw new Error('Invalid child image');
    const input = this.input;
    // Once Pi re-arms, a slow snapshot must not block Stop. Only reads can be superseded.
    if (input && op !== 'inspect' && this.pending?.inspect) {
      this.pending.reject(new Error('Pi child transcript superseded'));
      this.pending = undefined;
    }
    if (!input || this.pending) throw new Error('Pi child channel unavailable');
    const id = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<PiChildTranscript | boolean>((resolve, reject) => {
        this.pending = { id, inspect: op === 'inspect', imageId, resolve, reject };
        timer = setTimeout(() => reject(new Error('Pi child request deadline')), 5000);
        const value = JSON.stringify({ context, id, token, op, message, imageId });
        void send({ type: 'extension_ui_response', id: input, value }, () => {
          if (this.input !== input || this.pending?.id !== id) throw new Error('Stale Pi child request');
          this.input = undefined;
        }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      this.retire(id);
    }
  }
}
