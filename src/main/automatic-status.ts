import type { ProgramState } from '../shared/agent-integrations';

// Only fixed capabilities ever enter stdin. Reports are untrusted decoration,
// never an agent identity, permission request, command or session record.
export const AUTOMATIC_STATUS_REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
const STATES = new Set(['idle', 'working', 'blocked', 'done', 'error', 'clear']);
const LIMIT = 4096;

/** A bounded live-stream reader, independent of renderer visibility and replay. */
export class AutomaticStatusParser {
  private mode = '';
  private body = '';
  private escaped = false;
  private overflow = false;
  private tmux = false;
  private lastReply = -Infinity;

  constructor(
    private readonly report: (state: ProgramState | null) => void,
    private readonly reply: (data: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  reset(): void {
    this.mode = '';
    this.body = '';
    this.escaped = false;
    this.overflow = false;
    this.tmux = false;
    this.lastReply = -Infinity;
  }

  feed(data: string, wrapped = false): void {
    if (!this.mode && !data.includes('\x1b')) return;
    for (const ch of data) {
      if (!this.mode) {
        if (ch === '\x1b') this.mode = 'escape';
        continue;
      }
      if (this.mode === 'escape') {
        this.mode = ch === ']' ? 'osc' : ch === 'P' || ch === '^' || ch === '_' || ch === 'X' ? 'string' : ch === '[' ? 'csi' : '';
        this.body = ch === 'P' ? 'P' : '';
        this.overflow = false;
        this.tmux = false;
        this.escaped = false;
        if (ch === 'c') this.report(null);
        if (ch === '\x1b') this.mode = 'escape';
        continue;
      }
      if (this.mode === 'csi') {
        if (ch >= '@' && ch <= '~') {
          if (ch === 'l' && /^\?(1049|1047|47)$/.test(this.body)) this.report(null);
          this.mode = '';
        } else if (this.body.length < 64) this.body += ch;
        else this.mode = '';
        continue;
      }
      // tmux quotes ESC inside its DCS passthrough. An escaped ESC pair
      // is payload, not the beginning of the outer ST terminator.
      if (this.escaped && this.mode === 'string' && this.tmux && ch === '\x1b') {
        this.append('\x1b\x1b');
        this.escaped = false;
        continue;
      }
      if ((this.escaped && ch === '\\') || (this.mode === 'osc' && ch === '\x07')) {
        const mode = this.mode;
        const body = this.body;
        const valid = !this.overflow;
        this.mode = '';
        this.body = '';
        this.escaped = false;
        if (valid && mode === 'osc') this.osc(body);
        if (valid && mode === 'string' && !wrapped && body.startsWith('Ptmux;')) {
          const quoted = body.slice(6);
          // Reject malformed quoting whole: embedded control strings must not
          // smuggle an otherwise valid inner report into the scanner.
          if (!quoted.replaceAll('\x1b\x1b', '').includes('\x1b')) {
            this.feed(quoted.replaceAll('\x1b\x1b', '\x1b'), true);
            this.mode = '';
            this.body = '';
          }
        }
        continue;
      }
      if (this.escaped) {
        this.append('\x1b');
        this.escaped = false;
      }
      if (ch === '\x1b') this.escaped = true;
      else this.append(ch);
    }
  }

  private append(text: string): void {
    if (this.overflow) return;
    if (this.body.length + text.length > (this.mode === 'string' ? LIMIT * 2 + 8 : LIMIT - 4)) {
      this.body = '';
      this.overflow = true;
    } else {
      this.body += text;
      if (this.mode === 'string' && this.body === 'Ptmux;') this.tmux = true;
    }
  }

  private osc(body: string): void {
    if (/^133;A(?:;|$)/.test(body)) { this.report(null); return; }
    if (!body.startsWith('7501;')) return;
    const value = body.slice(5);
    if (value === '?') {
      const now = this.now();
      if (now - this.lastReply >= 1000) {
        this.lastReply = now;
        this.reply(AUTOMATIC_STATUS_REPLY);
      }
      return;
    }
    // Root records only. Child IDs and all free text are deliberately ignored.
    if (value.length > LIMIT - 9 || !/^[\x20-\x7e]*$/.test(value)) return;
    const fields = value.split(':');
    let state: string | undefined;
    for (const field of fields) {
      const match = /^([a-z]+)=([A-Za-z0-9_.,+/=-]*)$/.exec(field.trim());
      if (!match) return;
      if (match[1] === 'id') return;
      if (match[1] === 'state') {
        if (state !== undefined) return;
        state = match[2];
      }
    }
    if (state && STATES.has(state)) this.report(state === 'clear' ? null : state as ProgramState);
  }
}
