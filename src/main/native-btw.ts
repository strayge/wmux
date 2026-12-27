import { randomUUID } from 'crypto';
import { MAX_BTW_CHARS, MAX_BTW_QUESTION, type NativeBtw, type NativeBtwRequest } from '../shared/native-agent';

/** An old Stop or discard must not act on a newer reply, even within the same drawer. */
export function checkBtw(current: NativeBtw | undefined, request: NativeBtwRequest): void {
  if (!request || request.id !== current?.id || request.run !== current?.run) throw Error('Stale BTW conversation');
  switch (request.op) {
    case 'ask': {
      if (current?.busy) throw Error('BTW is still working');
      if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > MAX_BTW_QUESTION) throw Error('Invalid BTW question');
      if (current && (current.messages.length >= 100 || current.messages.reduce((n, m) => n + m.text.length, request.text.length) >= MAX_BTW_CHARS)) {
        throw Error('BTW is full. Discard it to start a new conversation.');
      }
      return;
    }
    case 'stop': if (current?.busy) return; break;
    case 'discard': if (current) return; break;
    case 'move': if (current?.movable && !current.busy && typeof request.destination === 'string' && request.destination) return; break;
  }
  throw Error('Invalid BTW action');
}

export function beginBtw(current: NativeBtw | undefined, text: string): NativeBtw {
  return { id: current?.id ?? randomUUID(), run: randomUUID(), busy: true,
    messages: [...(current?.messages ?? []), { role: 'user', text }, { role: 'assistant', text: '' }] };
}

export function finishBtw(current: NativeBtw, error?: string): NativeBtw {
  return { ...current, busy: false, error: error?.slice(0, 2000) };
}

export function btwPrompt(text: string): string {
  return 'This is a temporary side conversation. Answer only the side question; do not continue the main task. '
    + 'The main agent may still be working in the same folder. Stay read-only unless the user explicitly requests changes in this side conversation.\n\n' + text;
}
