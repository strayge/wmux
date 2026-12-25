/** Stable 0.166.0 fork boundaries are whole turns, never item offsets or experimental revert. */
import { isDeepStrictEqual } from 'node:util';
import type { NativeBranchResult } from '../shared/native-agent';
import { promptScreenshots } from './native-host';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const finished = (value: unknown): boolean => ['completed', 'interrupted', 'failed'].includes(String(value));
export type CodexDraft = NonNullable<NativeBranchResult['draft']>;

/** A draft must be recoverable without reading provider URLs or mutable local files. */
export function codexPromptDraft(value: unknown): CodexDraft {
  const item = object(value);
  if (item.type !== 'userMessage' || !Array.isArray(item.content)) throw new Error('Unsupported Codex prompt');
  const texts: string[] = [], images: Uint8Array[] = [];
  for (const value of item.content) {
    const part = object(value);
    if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (part.type === 'image' && typeof part.url === 'string') {
      const match = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.url);
      if (!match || match[1].length > 12 * 1024 * 1024) throw new Error('Codex prompt image cannot be restored');
      const bytes = Buffer.from(match[1], 'base64');
      if (bytes.toString('base64') !== match[1]) throw new Error('Invalid Codex prompt image');
      images.push(new Uint8Array(bytes));
    } else throw new Error('Codex prompt contains content that cannot be restored as a draft');
  }
  const text = texts.join('\n');
  if (text.length > 1000000 || !text.trim() && !images.length) throw new Error('Codex prompt cannot be restored');
  if (images.length) promptScreenshots(images);
  return { text, ...(images.length ? { images } : {}) };
}

export function codexFinalReply(value: unknown): boolean {
  const item = object(value);
  return item.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer')
    && typeof item.text === 'string' && item.text.length > 0;
}

/** The first input is before a turn; only its final answer is after that whole turn. */
export function codexBranchEntries(value: unknown): { prompt?: string; reply?: string } {
  const turn = object(value);
  if (!finished(turn.status) || !Array.isArray(turn.items)) return {};
  const items = turn.items.map(object);
  const first = items.find(item => item.type === 'userMessage'), last = items.at(-1);
  let prompt: string | undefined;
  if (typeof first?.id === 'string') {
    try { codexPromptDraft(first); prompt = first.id; } catch { /* Unsupported input is not a lossy editable draft. */ }
  }
  const reply = turn.status === 'completed' && turn.error == null && codexFinalReply(last)
    && typeof last?.id === 'string' ? last.id : undefined;
  return { prompt, reply };
}

export interface CodexBranchPlan { source: string; turns: unknown[]; retained: unknown[]; lastTurnId?: string; draft?: CodexDraft }
export function codexBranchPlan(source: string, turns: unknown[], entryId: string): CodexBranchPlan {
  const matches = turns.flatMap((raw, index) => {
    const turn = object(raw);
    return (Array.isArray(turn.items) ? turn.items : []).filter(item => object(item).id === entryId).map(item => ({ turn, index, item }));
  });
  if (matches.length !== 1) throw new Error('Codex branch entry is missing or ambiguous');
  const { turn, index, item } = matches[0];
  const entries = codexBranchEntries(turn);
  if (entryId !== entries.prompt && entryId !== entries.reply) throw new Error('Codex entry is not a complete turn boundary');
  const prompt = entryId === entries.prompt;
  const retained = turns.slice(0, prompt ? index : index + 1);
  const lastTurnId = object(retained.at(-1)).id;
  if (lastTurnId !== undefined && typeof lastTurnId !== 'string') throw new Error('Invalid Codex turn boundary');
  return { source, turns, retained, lastTurnId, ...(prompt ? { draft: codexPromptDraft(item) } : {}) };
}

/** A version that ignores lastTurnId must not silently expose a fork of the latest state. */
export function sameCodexHistory(expected: unknown[], actual: unknown[]): boolean {
  const stable = (turns: unknown[]) => turns.map(raw => {
    const turn = object(raw);
    return { id: turn.id, status: turn.status, items: turn.items };
  });
  return isDeepStrictEqual(stable(expected), stable(actual));
}
