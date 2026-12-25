/** Pi 1.10 forks before user entries; clone is the only RPC that retains the active tip. */
import type { NativeEntry, NativeMessage } from '../shared/native-agent';
import { isDeepStrictEqual } from 'util';

export interface PiSessionEntry { id: string; parentId: string | null; type: string; message?: NativeMessage; [key: string]: unknown }
export interface PiBranchBoundary { type: 'fork' | 'clone'; entryId?: string; retained: PiSessionEntry[]; draft?: { text: string; images?: Uint8Array[] } }

export function samePiEntries(before: PiSessionEntry[], after: PiSessionEntry[]): boolean {
  return isDeepStrictEqual(before, after);
}

export function piActiveChain(data: unknown): PiSessionEntry[] {
  const tree = data as { entries?: PiSessionEntry[]; leafId?: unknown };
  if (!Array.isArray(tree?.entries) || tree.leafId !== null && typeof tree.leafId !== 'string') throw new Error('Invalid Pi session tree');
  const entries = new Map<string, PiSessionEntry>();
  for (const entry of tree.entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || entries.has(entry.id) || typeof entry.type !== 'string'
      || entry.parentId !== null && typeof entry.parentId !== 'string') throw new Error('Invalid Pi session entry');
    entries.set(entry.id, entry);
  }
  const chain: PiSessionEntry[] = [], seen = new Set<string>();
  let id = tree.leafId;
  while (id !== null) {
    const entry = entries.get(id as string);
    if (!entry || seen.has(entry.id)) throw new Error('Invalid Pi active branch');
    seen.add(entry.id); chain.push(entry); id = entry.parentId;
  }
  return chain.reverse();
}

function promptDraft(message: NativeMessage): { text: string; images?: Uint8Array[] } {
  if (typeof message.content === 'string') return { text: message.content };
  if (!Array.isArray(message.content)) throw new Error('Unsupported Pi prompt content');
  const text: string[] = [], images: Uint8Array[] = [];
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text);
    else if (block?.type === 'image' && typeof block.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(block.data)) images.push(Buffer.from(block.data, 'base64'));
    else throw new Error('Unsupported Pi prompt content');
  }
  return { text: text.join('\n'), ...(images.length && { images }) };
}

export function piBranchBoundary(chain: PiSessionEntry[], projection: NativeEntry[], entryId: string): PiBranchBoundary {
  const selected = projection.find(entry => entry.id === entryId);
  if (!selected?.complete || !['user', 'assistant'].includes(selected.message.role)) throw new Error('Invalid Pi branch selection');
  if (selected.message.role === 'assistant' && (selected.message.stopReason !== 'stop'
    || Array.isArray(selected.message.content) && selected.message.content.some(block => block.type === 'toolCall'))) throw new Error('Pi reply is not a finished reply');
  const messages = chain.filter(entry => entry.type === 'message' && ['user', 'assistant'].includes(entry.message?.role ?? ''));
  const shown = projection.filter(entry => ['user', 'assistant'].includes(entry.message.role));
  if (shown.some(entry => !entry.complete)) throw new Error('Pi history is still active');
  // Synthetic projection IDs have no authority. Match the complete ordered message objects
  // against one unambiguous segment of the actual leaf's parent chain, never transcript text.
  const matches: number[] = [];
  for (let start = 0; start + shown.length <= messages.length; start++) {
    if (shown.every((entry, index) => isDeepStrictEqual(entry.message, messages[start + index].message))) matches.push(start);
  }
  if (matches.length !== 1) throw new Error('Pi history cannot be mapped safely to its active branch');
  const actual = messages[matches[0] + shown.indexOf(selected)], index = chain.indexOf(actual);
  if (!actual) throw new Error('Stale Pi branch selection');
  if (selected.message.role === 'user') return { type: 'fork', entryId: actual.id, retained: chain.slice(0, index), draft: promptDraft(selected.message) };
  const tail = chain.slice(index + 1);
  const next = tail.find(entry => entry.type === 'message');
  const boundary = next ? tail.indexOf(next) : tail.length;
  if (tail.slice(0, boundary).some(entry => !['model_change', 'thinking_level_change', 'session_info', 'label'].includes(entry.type))
    || next && next.message?.role !== 'user') throw new Error('Pi cannot retain exactly this reply');
  return next ? { type: 'fork', entryId: next.id, retained: chain.slice(0, chain.indexOf(next)) }
    : { type: 'clone', retained: chain };
}

export function assertPiBranchRetained(expected: PiSessionEntry[], actual: PiSessionEntry[]): void {
  // Pi reload can append current model/thinking entries to an otherwise empty branch.
  if (!samePiEntries(expected, actual.slice(0, expected.length))
    || actual.slice(expected.length).some(entry => !['model_change', 'thinking_level_change'].includes(entry.type))) throw new Error('Pi branched at a different boundary');
}
