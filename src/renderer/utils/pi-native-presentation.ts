/** Transient document state survives reparenting, never session serialization. */
import type { NativeScreenshot } from '../../shared/native-agent';
import type { PiQuestion, PiQuestionAnswer } from '../../shared/pi-questions';
import type { TranslationKey, Translator } from '../i18n/core';

/** Stable keys keep notice expiry independent of the current UI language. */
export type PiNotice = string | { key: TranslationKey; error?: string };

const piErrorKeys: Record<string, TranslationKey> = {
  'Invalid saved Native Pi target or session file': 'pi.error.invalidSavedSession',
  'Native Pi restore failed': 'pi.error.restoreFailed',
  'Native Pi did not start': 'pi.error.didNotStart',
  'Native Pi startup timed out after an extension dialog': 'pi.error.startupDialogTimeout',
  'Native Pi exited': 'pi.error.exited',
  'Native Pi runtime is not safely closed': 'pi.error.notClosed',
  'Native Pi session missing, empty or not a regular file': 'pi.error.sessionMissing',
  'Native Pi session already has a writer': 'pi.error.sessionWriter',
  'Native Pi restored a different or missing session': 'pi.error.sessionMismatch',
  'Native Pi is shutting down': 'pi.error.shuttingDown',
  'Native Pi launch cancelled': 'pi.error.launchCancelled',
  'Native Pi target is unavailable on this platform': 'pi.error.targetUnavailable',
  'Native Pi is not live': 'pi.error.notLive',
  'Stale Pi dialog': 'pi.error.staleDialog',
  'User-installed Pi npm launcher not found on PATH': 'pi.error.launcherMissing',
  'Native Pi directory does not exist': 'pi.error.directoryMissing',
  'Unsupported Pi npm installation': 'pi.error.unsupportedInstallation',
  'Stale Pi question batch': 'pi.questions.error.staleBatch',
  'Pi answer delivery unknown. Check the conversation before replying manually.': 'pi.questions.error.deliveryUnknown',
};

export function piErrorText(error: string, t: Translator): string {
  // Match only complete application-owned errors; provider text and raw diagnostics stay intact.
  const message = error.replace(/^(?:Error: )?(?:Error invoking remote method 'pi-native:[^']+': )?(?:Error: )?/, '');
  const key = Object.hasOwn(piErrorKeys, message) ? piErrorKeys[message] : undefined;
  return key ? t(key) : error;
}

export function piNoticeText(notice: PiNotice, t: Translator): string {
  return typeof notice === 'string' ? piErrorText(notice, t) : t(notice.key).replace('{error}', () => piErrorText(notice.error ?? '', t));
}

export interface PiQuestionDraft {
  selected: string[];
  custom: boolean;
  text: string;
  notes: Record<string, string>;
  /** Option ID for a note, undefined for the custom answer. */
  images: Map<string | undefined, NativeScreenshot<File>[]>;
  editingNote?: string;
}
export interface PiQuestionPage { key: string; questionId: string; optionId?: string; html: string; title: string }
export interface PiQuestionsPresentation {
  generation: string;
  conversation: string;
  drafts: Map<string, PiQuestionDraft>;
  unseen: Set<string>;
  visited: Set<string>;
  active?: string;
  collapsed: boolean;
  height?: number;
  pending?: boolean;
  submittedId?: string;
  notice?: PiNotice;
  pages: Map<string, PiQuestionPage>;
  panel?: { key: string; maximized: boolean };
}
export interface LogPresentation {
  follow: boolean;
  top: number;
  anchor?: { id: string; offset: number };
  expanded: Set<string>;
}

/** Preserve the clicked header even when collapsing the last block removes the scroll range beneath it. */
export function positionFold(log: HTMLElement, state: LogPresentation, header: HTMLElement, offset: number) {
  const content = log.firstElementChild as HTMLElement;
  content.style.minHeight = '';
  const zoom = log.currentCSSZoom || 1;
  const top = log.scrollTop + (header.getBoundingClientRect().top - log.getBoundingClientRect().top - offset) / zoom;
  const bottom = Math.ceil(top + log.clientHeight);
  if (bottom > log.scrollHeight + 1) {
    // Leave room for a downward scroll to resume following. Incoming entries
    // fill this space naturally rather than pushing a spacer further down.
    content.style.minHeight = `${bottom + 2}px`;
  }
  log.scrollTop = top;
  state.top = log.scrollTop;
  rememberLog(log, state, state.follow && log.scrollHeight - log.clientHeight - log.scrollTop <= 1);
}

export function rememberLog(el: HTMLElement, state: LogPresentation, allowFollow = true) {
  const content = el.firstElementChild as HTMLElement | null;
  if (content?.style.minHeight && el.scrollHeight - el.clientHeight - el.scrollTop <= 1) content.style.minHeight = '';
  const scrollTop = el.scrollTop;
  // Only allow for subpixel scrollTop rounding. Following sooner fights thumb drags during streaming.
  const atEnd = el.scrollHeight - scrollTop - el.clientHeight <= 1;
  // An image can grow after we scrolled to the bottom but before Chromium delivers that scroll.
  if (allowFollow && state.follow && Math.abs(scrollTop - state.top) <= 1) return atEnd;
  state.top = scrollTop;
  state.follow = allowFollow && atEnd;
  if (!state.follow) {
    const top = el.getBoundingClientRect().top;
    const row = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(node => node.getBoundingClientRect().bottom > top);
    state.anchor = row ? { id: row.dataset.entry!, offset: row.getBoundingClientRect().top - top } : undefined;
  }
  return atEnd;
}

export function positionLog(el: HTMLElement, state: LogPresentation) {
  if (state.follow) {
    const content = el.firstElementChild as HTMLElement | null;
    if (content?.style.minHeight) content.style.minHeight = '';
    el.scrollTop = el.scrollHeight;
    state.top = el.scrollTop;
    return;
  }
  const anchor = state.anchor && Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(row => row.dataset.entry === state.anchor?.id);
  el.scrollTop = anchor && state.anchor
    ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - state.anchor.offset
    : state.top;
}

export interface NativeBtwPresentation {
  conversation: string;
  chat: PiPresentation;
  value?: import('../../shared/native-agent').NativeBtw;
  open: boolean;
  expanded: boolean;
  unread?: boolean;
  pending?: 'ask' | 'stop' | 'discard' | 'move';
  requestOwner?: object;
  notice?: PiNotice;
}

export interface PiPresentation extends LogPresentation {
  btw?: NativeBtwPresentation;
  btwDismissed?: { conversation: string; id: string };
  editorSelection?: { start: number; end: number; top: number };
  editorFocused?: boolean;
  transcript?: { conversation: string; first?: string; last?: string; limit?: number };
  draft: string;
  inputEpoch?: string;
  inputHistory?: string[];
  recall?: { items: string[]; index: number };
  steers?: import('../components/NativeAgent/native-steers').NativeSteers;
  branching?: boolean;
  branchDraft?: import('../../shared/native-agent').NativeBranchResult & { keptImages?: PiPresentation['screenshots'] };
  /** Offsets into the plain draft, in document order. Typed labels never become attachments. */
  screenshots?: NativeScreenshot<File>[];
  questions?: PiQuestionsPresentation;
  subagents?: {
    generation: string;
    selected?: string;
    expanded: boolean;
    showCompleted?: boolean;
    order: string[];
    listTop: number;
    scroll: Map<string, LogPresentation & { limit: number }>;
    tailHeight?: number;
    nonEditorTailHeight?: number;
  };
  editorHeight?: number;
  startPending?: boolean;
  startOwner?: string;
  startMode?: 'new' | 'restore' | 'retry' | 'history';
  startError?: string;
  requestTarget?: import('../../shared/native-agent').NativeStart;
  metadataToken?: number;
  metadataSnapshot?: { generation: string; seq: number; retired: Set<string> };
  startRevision?: number;
  dialogs: Map<string, { value: string; selected?: number; pending?: boolean }>;
  dialogNotice?: PiNotice;
  commandPending?: { name: string; generation: string; draftEdited: boolean };
  submitted?: import('../components/NativeAgent/native-submissions').Submission[];
  failedDrafts?: Pick<PiPresentation, 'draft' | 'screenshots' | 'editorHeight'>[];
  codexAnswerPreviews?: Map<string, string>;
  promptPending?: boolean;
  promptNotice?: PiNotice;
  onPromptSettled?: () => void;
}
export function piQuestionPresentation(presentation: PiPresentation, generation: string, conversation: string, questions: PiQuestion[], quiet = false): PiQuestionsPresentation {
  let state = presentation.questions;
  if (!state || state.generation !== generation || state.conversation !== conversation) {
    state = { generation, conversation, drafts: new Map(), unseen: new Set(), visited: new Set(), collapsed: quiet, pages: new Map() };
    presentation.questions = state;
  }
  const ids = new Set(questions.map(q => q.id));
  for (const id of state.drafts.keys()) if (!ids.has(id)) { state.drafts.delete(id); state.unseen.delete(id); state.visited.delete(id); }
  const initial = !state.drafts.size;
  if (initial && questions.length) state.collapsed = quiet;
  for (const [key, page] of state.pages) if (!ids.has(page.questionId)) state.pages.delete(key);
  if (state.panel && !state.pages.has(state.panel.key)) state.panel = undefined;
  for (const q of questions) {
    if (state.drafts.has(q.id)) continue;
    if (!initial || quiet) state.unseen.add(q.id);
    state.drafts.set(q.id, { selected: [], custom: q.options.length === 0, text: '', notes: Object.create(null), images: new Map() });
  }
  if (!state.active || !ids.has(state.active)) state.active = questions[0]?.id;
  if (!state.collapsed && state.active) { state.visited.add(state.active); state.unseen.delete(state.active); }
  return state;
}

export function piQuestionAnswer(question: PiQuestion, draft: PiQuestionDraft): PiQuestionAnswer<File> | undefined {
  const selected = question.options.filter(o => draft.selected.includes(o.id)).map(o => o.id);
  // Preserve whitespace until image offsets have been resolved in main.
  const images = draft.custom ? draft.images.get(undefined) : undefined;
  const customText = !draft.custom ? '' : images?.length ? draft.text : draft.text.trim();
  if ((draft.custom || !selected.length) && !customText && !images?.length) return undefined;
  const optionNotes = question.options.flatMap(({ id }) => {
    const images = draft.images.get(id);
    const text = draft.notes[id] ?? '';
    const note = images?.length ? text : text.trim();
    return note || images?.length ? [{ id, note, ...(images?.length && { images }) }] : [];
  });
  return { requestId: question.id, selected, ...(customText && { customText }), ...(images?.length && { images }), ...(optionNotes.length && { optionNotes }) };
}

/** Read files only for the submitted snapshot. No File objects or paths cross IPC. */
export async function piAnswerBytes({ images, optionNotes, ...answer }: PiQuestionAnswer<File>): Promise<PiQuestionAnswer> {
  const bytes = (files: NativeScreenshot<File>[]) => Promise.all(files.map(async ({ file, offset }) => ({
    file: new Uint8Array(await file.arrayBuffer()), offset,
  })));
  return {
    ...answer,
    ...(images && { images: await bytes(images) }),
    ...(optionNotes && { optionNotes: await Promise.all(optionNotes.map(async ({ images, ...note }) => ({
      ...note, ...(images && { images: await bytes(images) }),
    }))) }),
  };
}

const states = new Map<string, PiPresentation>();
export function piPresentation(id: string): PiPresentation {
  let state = states.get(id);
  if (!state) {
    state = { draft: '', dialogs: new Map(), follow: true, top: 0, expanded: new Set() };
    states.set(id, state);
  }
  return state;
}
export function isCurrentPiPresentation(id: string, state: PiPresentation): boolean {
  return states.get(id) === state;
}
export function disposePiPresentation(id: string): void {
  states.get(id)?.steers?.detach();
  states.delete(id);
}
