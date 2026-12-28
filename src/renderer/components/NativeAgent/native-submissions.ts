import type { PiPresentation } from '../../utils/pi-native-presentation';
import { nativeContext, sameNativeConversation, type SessionSnapshot } from './native-context';
import { answersHeader } from './native-input-history';

/** Acknowledgement and transcript batches arrive independently. Never insert an optimistic transcript entry. */
export function previewSubmission(p: PiPresentation, snapshot: SessionSnapshot, preview: string, match: { text: string } | { requestId: string }) {
  const item = { context: nativeContext(snapshot), after: snapshot.projection.entries.at(-1)?.id,
    settled: snapshot.projection.steerSettled, preview: preview.slice(0, 4000), match, echoed: false };
  (p.submitted ??= []).push(item);
  return item;
}
export type Submission = ReturnType<typeof previewSubmission>;

export function retireSubmission(p: PiPresentation, item: Submission) {
  p.submitted = p.submitted?.filter(row => row !== item);
}

function matches(item: Submission, text: string, truncated = false) {
  if ('text' in item.match) return truncated ? item.match.text.startsWith(text.trim()) : item.match.text === text.trim();
  // Pi queue previews can end mid-JSON. The first request ID precedes all question and answer text.
  const header = answersHeader.exec(text);
  return !!header && text.startsWith(`{"answers":[{"requestId":${JSON.stringify(item.match.requestId)},`, header[0].length);
}

export function observeSubmissions(p: PiPresentation, snapshot: SessionSnapshot) {
  if (!p.submitted?.length) return;
  const context = nativeContext(snapshot), projection = snapshot.projection;
  const pending = p.submitted.filter(item => sameNativeConversation(item.context, context));
  const entries = projection.entries;
  // Codex can evict old entries in the same event that appends the user message.
  const start = pending[0]?.after;
  for (let i = start ? entries.findLastIndex(entry => entry.id === start) + 1 : 0; i < entries.length && pending.length; i++) {
    const { message } = entries[i];
    if (message.role !== 'user' || message.display === false) continue;
    const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
      ? message.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
    const index = pending.findIndex(item => matches(item, text, message.truncated === true));
    if (index >= 0) pending.splice(index, 1)[0].echoed = true;
  }
  for (const item of pending) item.after = entries.at(-1)?.id;
  // A single batch can deliver the echo and settle its turn before the IPC promise resolves.
  p.submitted = pending.filter(item => snapshot.phase === 'live' && item.settled === projection.steerSettled);
}

/** A Pi queue snapshot can precede both the RPC acknowledgement and the user entry. */
export function submittedRows(p: PiPresentation, queued: string[]) {
  const pending = p.submitted?.slice() ?? [];
  const rows = queued.map(text => {
    const truncated = text.length === 4001 && text.endsWith('…');
    const index = pending.findIndex(item => matches(item, truncated ? text.slice(0, -1) : text, truncated));
    return index < 0 ? text : pending.splice(index, 1)[0].preview;
  });
  return rows.concat(pending.map(item => item.preview));
}
