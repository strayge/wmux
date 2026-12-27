/** Entries are immutable renderer snapshots: index their exact arrays, never a generation or list length. */
import type { NativeEntry } from '../../../shared/native-agent';
import { applyPiNativeBatch, type PiNativeBatch, type PiNativeSnapshot } from '../../../shared/pi-native-state';

const indexes = new WeakMap<NativeEntry[], ReadonlySet<string>>();
const empty: ReadonlySet<string> = new Set();

function collect(entries: NativeEntry[], previous: ReadonlySet<string> = empty): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.message.role === 'toolResult' && typeof entry.message.toolCallId === 'string') ids.add(entry.message.toolCallId);
  }
  return ids.size === previous.size && [...ids].every(id => previous.has(id)) ? previous : ids;
}

export function toolExecutionsFor(entries?: NativeEntry[]): ReadonlySet<string> {
  if (!entries) return empty;
  let ids = indexes.get(entries);
  if (!ids) { ids = collect(entries); indexes.set(entries, ids); }
  return ids;
}

export function applyPiRendererBatch(snapshot: PiNativeSnapshot, batch: PiNativeBatch): PiNativeSnapshot {
  const next = applyPiNativeBatch(snapshot, batch);
  if (next.projection.entries === snapshot.projection.entries) return next;
  const previous = indexes.get(snapshot.projection.entries);
  if (!previous) return next; // No document has needed an index yet.
  // reducePiEvent's message_update changes only content, never result roles or call IDs.
  // All other entry-changing boundaries are indexed from their actual resulting history.
  const contentOnly = batch.events.every(({ seq, event }) => seq <= snapshot.seq || event.type === 'message_update');
  indexes.set(next.projection.entries, contentOnly ? previous : collect(next.projection.entries, previous));
  return next;
}
