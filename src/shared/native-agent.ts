import type { ExplorerErrorCode, SurfaceType } from './types';
import type { NativeModelChange, NativeModelPreferences } from './native-model-preferences';

export type NativeAgent = 'pi' | 'codex';
/** Native bells bypass terminal hook lifecycle semantics in both main and renderer. */
export function classifyNativeNotification(event: unknown): { provider: 'Pi' | 'Codex'; input: boolean } | undefined {
  switch (event) {
    case 'PiInput': return { provider: 'Pi', input: true };
    case 'PiFinished': return { provider: 'Pi', input: false };
    case 'CodexInput': return { provider: 'Codex', input: true };
    case 'CodexFinished': return { provider: 'Codex', input: false };
    default: return undefined;
  }
}
export const nativeSurfaceFields = {
  pi: { target: 'piTarget', session: 'piSessionFile', bridge: 'piNative' },
  codex: { target: 'codexTarget', session: 'codexSessionId', bridge: 'codexNative' },
} as const satisfies Record<NativeAgent, { target: string; session: string; bridge: string }>;

export function isNativeAgent(type: SurfaceType | undefined): type is NativeAgent {
  return type !== undefined && Object.hasOwn(nativeSurfaceFields, type);
}

export type NativeTarget = { host: 'darwin'; cwd: string } | { host: 'windows'; cwd: string } | { host: 'wsl'; distro: string; cwd: string; user?: string };
export function sameNativeTarget(before: NativeTarget | undefined, after: NativeTarget | undefined): boolean {
  if (!before || !after) return before === after;
  return before.host === after.host && before.cwd === after.cwd
    && (before.host !== 'wsl' || after.host === 'wsl' && before.distro === after.distro && before.user === after.user);
}

/** Only a settings-sourced cwd permits human path expansion; captured paths stay literal. */
export interface NativeLaunchContext {
  host: 'context'; shell?: string; cwd?: string; cwdSource?: 'settings'; originSurfaceId?: string;
  /** Evidence for rejecting a Bash alias that resolved to WSL, never the executable to run. */
  resolvedShell?: string;
}
export type NativeStart = NativeTarget | NativeLaunchContext;
export const MAX_NATIVE_HISTORY_BYTES = 128 * 1024 * 1024;
export const MAX_SCREENSHOTS = 4;
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

/** Offsets count only plain text; adjacent images can share an offset. */
export interface NativeScreenshot<T> { file: T; offset: number }

export function withImageReferences(text: string, screenshots: readonly { offset: number }[], preceding = 0): string {
  let result = '', start = 0;
  for (const [i, { offset }] of screenshots.entries()) {
    if (!Number.isInteger(offset) || offset < start || offset > text.length) throw new Error('Invalid screenshot offset');
    result += text.slice(start, offset);
    if (/\S$/.test(result)) result += ' ';
    result += `[Image #${preceding + i + 1}]`;
    if (/\S/.test(text.charAt(offset))) result += ' ';
    start = offset;
  }
  return result + text.slice(start);
}

export type NativePhase = 'starting' | 'live' | 'stopping' | 'failed' | 'stopped';
export interface NativeSnapshot<P> {
  surfaceId: string; generation: string; seq: number; target?: NativeTarget;
  phase: NativePhase; projection: P; error?: string;
}
export interface NativeBatch<E> { surfaceId: string; generation: string; events: { seq: number; event: E }[] }
export interface NativeSubscription<S, B> {
  attach(id: string): Promise<S | undefined>;
  onEvents(callback: (batch: B) => void): () => void;
  stop(id: string): Promise<void>;
}

/** Display data only. Neither provider's wire messages can authorize actions in the other. */
export type NativeBlock = { [key: string]: unknown; type: string };
export interface NativeMessage { role: string; content: string | NativeBlock[]; timestamp?: number; toolCallId?: string; [key: string]: unknown }
export interface NativeEntry { id: string; message: NativeMessage; complete: boolean; branch?: 'prompt' | 'reply' }

export type NativeFileLinkAction = 'open' | 'reveal' | 'open-root';
export type NativeFileLinkResult =
  | { kind: 'text' | 'markdown'; content: string }
  | { kind: 'image'; src: string }
  | { kind: 'revealed' }
  | { kind: 'error'; code: ExplorerErrorCode };

export interface NativeContext { generation: string; conversation: string; turnId?: string }
export interface NativeCommand { name: string; description: string; source: string }
export interface NativeBranchRequest extends NativeContext { entryId: string; destination: string }
export interface NativeBranchResult extends NativeContext { draft?: { text: string; images?: Uint8Array[] } }
/** Main resolves a selection against the live tab's last listing, never a renderer-supplied folder. */
export interface NativeHistoryItem { id: string; title: string; cwd: string; updatedAt: number; openSurfaceId?: string }
export const MAX_BTW_CHARS = 256 * 1024;
export const MAX_BTW_QUESTION = 32 * 1024;

/** A side chat is tied to one live conversation, but not to the parent's current turn. */
export interface NativeBtw {
  id: string; run: string; busy: boolean; error?: string; movable?: boolean;
  messages: { role: 'user' | 'assistant'; text: string }[];
}
export type NativeBtwRequest =
  | { op: 'ask'; id?: string; run?: string; text: string }
  | { op: 'stop' | 'discard'; id: string; run: string }
  | { op: 'move'; id: string; run: string; destination: string };
export type NativeBtwEvent = { type: 'btw'; btw?: NativeBtw } | { type: 'btw_delta'; text: string };

/** Only already-correlated host events reach the ordered surface stream. */
export function appendBtwText(chat: NativeBtw | undefined, text: string): NativeBtw | undefined {
  const last = chat?.messages.at(-1);
  if (!chat?.busy || last?.role !== 'assistant') return chat;
  return { ...chat, messages: [...chat.messages.slice(0, -1), { ...last, text: last.text + text }] };
}

export interface NativeActions {
  btw(id: string, context: NativeContext, request: NativeBtwRequest): Promise<NativeBranchResult | void>;
  recent(id: string, context: NativeContext, allFolders: boolean): Promise<NativeHistoryItem[]>;
  resumeRecent(id: string, context: NativeContext, session: string, destination: string): Promise<void>;
  modelPreferences(change?: NativeModelChange): Promise<NativeModelPreferences>;
  steer(id: string, context: NativeContext, text: string, images?: Uint8Array[]): Promise<{ written: boolean; rejected?: boolean; started?: boolean; error?: string }>;
  commands(id: string, context: NativeContext): Promise<NativeCommand[]>;
  command(id: string, context: NativeContext, text: string): Promise<void>;
  branch(id: string, request: NativeBranchRequest): Promise<NativeBranchResult>;
}
