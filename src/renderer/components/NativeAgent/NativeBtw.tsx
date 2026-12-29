/** One launch-local conversation shares the native composer, never the parent's input queue. */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { NativeBtwRequest } from '../../../shared/native-agent';
import type { PaneId, SurfaceId } from '../../../shared/types';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import { findSurfaceOwner } from '../../store/split-utils';
import { isCurrentPiPresentation, piNoticeText, piPresentation, positionLog, rememberLog, type NativeBtwPresentation, type PiPresentation } from '../../utils/pi-native-presentation';
import { Entry } from './NativeEntry';
import { createNativeSibling } from './native-branch';
import { nativeContext, sameNativeConversation, type NativeConnection, type SessionSnapshot } from './native-context';
import { refreshPiMetadata } from '../PiNative/open-pi';
import '../../styles/native-btw.css';

export function btwQuestion(text: string): string | undefined {
  return /^\/btw(?:\s|$)/i.test(text) ? text.slice(4).trim() : undefined;
}

function createBtw(conversation: string): NativeBtwPresentation {
  return { conversation, open: true, expanded: false, chat: { draft: '', follow: true, top: 0, expanded: new Set(), dialogs: new Map() } };
}

type Editor = HTMLTextAreaElement | HTMLDivElement;
export function useNativeBtw({ id, connection, snapshot, presentation, blocked, visible, editor, refresh, onForkPane }: {
  id: SurfaceId; connection: NativeConnection; snapshot?: SessionSnapshot; presentation: PiPresentation;
  blocked: boolean; visible: boolean; editor: RefObject<Editor | null>; refresh: () => void; onForkPane?: (pane: PaneId) => void;
}) {
  const context = snapshot && nativeContext(snapshot);
  const conversation = context && JSON.stringify([context.generation, context.conversation]);
  const observedValue = snapshot?.projection.btw;
  if (conversation && presentation.btw && presentation.btw.conversation !== conversation) {
    if (presentation.btw.value) presentation.btwDismissed = { conversation, id: presentation.btw.value.id };
    presentation.btw = undefined;
  }
  if (snapshot && (!observedValue || presentation.btwDismissed?.conversation !== conversation)) presentation.btwDismissed = undefined;
  const value = presentation.btwDismissed?.id === observedValue?.id ? undefined : observedValue;
  if (value && conversation) {
    const state = presentation.btw ??= { ...createBtw(conversation), open: false };
    if (state.value !== value && !state.open && state.value?.busy && !value.busy) state.unread = true;
    state.value = value;
  } else if (snapshot && presentation.btw?.value && !presentation.btw.pending) {
    presentation.btw = undefined;
  }
  const state = presentation.btw;
  // Approval and question ownership always returns to Main, even during an outstanding side request.
  if (state && blocked) { state.open = false; state.expanded = false; }
  const open = !!state?.open && !blocked;
  const focus = useRef(false);
  useLayoutEffect(() => {
    if (!focus.current || !visible || blocked) return;
    focus.current = false;
    editor.current?.focus({ preventScroll: true });
  });
  const current = (s: NativeBtwPresentation) => isCurrentPiPresentation(id, presentation) && presentation.btw === s;
  const switchTo = (next: boolean) => {
    const s = presentation.btw;
    if (!s || next && blocked) return;
    s.open = next; s.expanded = false;
    (next ? s.chat : presentation).editorFocused = true;
    if (next) s.unread = false;
    focus.current = true; refresh();
  };
  const request = async (s: NativeBtwPresentation, request: NativeBtwRequest) => {
    if (!context || snapshot?.phase !== 'live' || !current(s)) return;
    const owner = s.requestOwner = {};
    s.pending = request.op; s.notice = undefined; s.chat.promptNotice = ''; refresh();
    try { return await connection.bridge.btw(id, context, request); }
    catch (error) { if (current(s)) s.notice = String(error); throw error; }
    finally { if (current(s) && s.requestOwner === owner) { s.pending = undefined; s.requestOwner = undefined; presentation.onPromptSettled?.(); } }
  };
  const ask = async (s = presentation.btw, question?: string) => {
    if (!s || !context || snapshot?.phase !== 'live' || blocked || s.pending || s.value?.busy || !(question ?? s.chat.draft).trim()) return;
    const text = (question ?? s.chat.draft).trim();
    if (/^\//.test(text)) {
      if (question !== undefined) s.chat.draft = s.chat.draft ? `${question}\n${s.chat.draft}` : question;
      s.notice = { key: 'native.btw.slashBlocked' }; refresh(); return;
    }
    const previous = s.chat.draft;
    const observed = s.value;
    try {
      await request(s, { op: 'ask', text, ...(observed ? { id: observed.id, run: observed.run } : {}) });
      if (current(s) && question === undefined && s.chat.draft === previous) { s.chat.draft = ''; s.chat.editorHeight = undefined; }
    } catch {
      if (current(s) && question !== undefined) s.chat.draft = s.chat.draft ? `${question}\n${s.chat.draft}` : question;
    }
    if (current(s)) refresh();
  };
  const fromMain = (question: string) => {
    if (!conversation || snapshot?.phase !== 'live' || blocked || state?.pending === 'move' || state?.pending === 'discard') return;
    if (presentation.screenshots?.length) { presentation.promptNotice = { key: 'native.btw.textOnly' }; refresh(); return; }
    const s = presentation.btw ??= createBtw(conversation);
    // Consuming only the command leaves Main's history and saved attachment draft untouched.
    presentation.draft = ''; presentation.editorHeight = undefined;
    presentation.recall = undefined;
    if (question && (s.pending || s.value?.busy)) s.chat.draft = s.chat.draft ? `${s.chat.draft}\n${question}` : question;
    switchTo(true);
    if (question && !s.pending && !s.value?.busy) void ask(s, question);
  };
  const action = async (op: 'stop' | 'discard') => {
    const s = presentation.btw, observed = s?.value;
    if (!s || s.pending && !(op === 'stop' && s.pending === 'ask')) return;
    if (!observed) {
      if (op === 'discard') { presentation.btw = undefined; presentation.editorFocused = true; focus.current = true; refresh(); }
      return;
    }
    if (!context || snapshot?.phase !== 'live') return;
    try {
      await request(s, { op, id: observed.id, run: observed.run });
      if (op === 'discard' && current(s)) {
        presentation.btwDismissed = { conversation: s.conversation, id: observed.id };
        presentation.btw = undefined; refresh();
      }
    } catch { /* Main retains the last observed side conversation on failure. */ }
  };
  const move = async () => {
    const s = presentation.btw, observed = s?.value;
    if (connection.provider !== 'pi' || !s || s.pending || !observed?.movable || observed.busy || !snapshot?.target || !context || blocked) return;
    let destination: ReturnType<typeof createNativeSibling> | undefined;
    let dest: PiPresentation | undefined;
    let moved = false;
    const draft = s.chat.draft;
    try {
      destination = createNativeSibling('pi', id, snapshot.target);
      dest = piPresentation(destination.id);
      dest.branching = true; dest.onPromptSettled?.();
      const result = await request(s, { op: 'move', id: observed.id, run: observed.run, destination: destination.id });
      if (!result) throw Error('The BTW conversation was not moved');
      moved = true;
      if (current(s)) {
        presentation.btwDismissed = { conversation: s.conversation, id: observed.id };
        presentation.btw = undefined;
      }
      if (!isCurrentPiPresentation(destination.id, dest)) return;
      dest.branchDraft = { ...result, draft: { text: draft } };
      dest.follow = true;
      const attached = await connection.bridge.attach(destination.id);
      if (!isCurrentPiPresentation(destination.id, dest) || !attached || attached.phase !== 'live'
        || !sameNativeConversation(nativeContext(attached), result)) throw Error('The moved conversation changed');
      await refreshPiMetadata(destination.id, connection.bridge);
      onForkPane?.(destination.pane);
    } catch (error) {
      if (moved) {
        if (destination && dest && isCurrentPiPresentation(destination.id, dest)) dest.startError = String(error);
      } else {
        if (current(s)) s.notice = String(error);
        if (destination && dest && isCurrentPiPresentation(destination.id, dest)) {
          const owner = findSurfaceOwner(useStore.getState().workspaces, destination.id);
          if (owner) useStore.getState().closeSurface(owner.workspaceId, owner.paneId, destination.id);
        }
      }
    } finally {
      if (destination && dest && isCurrentPiPresentation(destination.id, dest)) {
        dest.branching = false;
        dest.startRevision = (dest.startRevision ?? 0) + 1;
        dest.onPromptSettled?.();
      }
      refresh();
    }
  };
  const expand = () => { if (state) { state.expanded = !state.expanded; focus.current = true; refresh(); } };
  const locked = open && (state?.pending === 'move' || state?.pending === 'discard');
  return { state, open, locked, composer: open && state ? state.chat : presentation, fromMain, ask, action, move, switchTo, expand };
}

type BtwController = ReturnType<typeof useNativeBtw>;
const noExecutions = new Set<string>();
function BtwIcon({ kind }: { kind: 'btw' | 'move' | 'expand' | 'restore' | 'minimize' | 'discard' | 'up' }) {
  return <svg viewBox="0 0 16 16" aria-hidden="true"><path d={{
    btw: 'M6 3H3v9h3l3 2v-2h4V8M8 5h6m-2.5-2.5L14 5l-2.5 2.5',
    move: 'M7 3v10m2-5h3m-1.6-1.7L12 8l-1.6 1.7',
    expand: 'M3 7V3h4m2 10h4V9M3 3l4 4m6 6L9 9', restore: 'M7 3v4H3m10 2H9v4M3 3l4 4m6 6L9 9',
    minimize: 'M3 11h10', discard: 'M3.5 3.5l9 9m0-9l-9 9', up: 'M4 10l4-4 4 4',
  }[kind]} />{kind === 'move' && <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />}</svg>;
}
export function NativeBtwDrawer({ controller, provider, mainBusy, visible, cwd, onQuote }: {
  onQuote?: (selection: string) => void;
  controller: BtwController; provider: NativeConnection['provider']; mainBusy: boolean; visible: boolean; cwd?: string;
}) {
  const t = useT();
  const { state, open, switchTo } = controller;
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open && visible && state && log.current?.clientHeight) positionLog(log.current, state.chat);
  });
  useLayoutEffect(() => {
    const el = log.current, body = content.current;
    if (!el || !body || !state || !open || !visible || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (el.clientHeight) positionLog(el, state.chat); });
    observer.observe(el); observer.observe(body);
    return () => observer.disconnect();
  }, [state, open, visible]);
  if (!state || !open) return null;
  return <section className="native-btw" aria-label={t('native.btw.conversation')}>
    <header className="native-btw__rail">
      <strong><BtwIcon kind="btw" />{t('native.btw.title')}</strong>
      <span className="native-btw__temporary" title={t('native.btw.temporaryHint')}>{t('native.btw.temporary')}</span>
      <button className="native-btw__main" data-busy={mainBusy || undefined} title={t('native.btw.returnMain')} onClick={() => switchTo(false)}><i />{t(mainBusy ? 'native.btw.mainBusy' : 'native.btw.mainIdle')}</button>
      {provider === 'pi' && state.value?.movable && !state.value.busy && <button aria-label={t('native.btw.move')} title={t('native.btw.move')} disabled={!!state.pending} onClick={() => void controller.move()}><BtwIcon kind="move" /></button>}
      <button aria-label={t(state.expanded ? 'native.btw.restore' : 'native.btw.expand')} title={t(state.expanded ? 'native.btw.restore' : 'native.btw.expand')} onClick={controller.expand}><BtwIcon kind={state.expanded ? 'restore' : 'expand'} /></button>
      <button aria-label={t('native.btw.minimize')} title={t('native.btw.minimize')} onClick={() => switchTo(false)}><BtwIcon kind="minimize" /></button>
      <button className="native-btw__discard" aria-label={t('native.btw.discard')} title={t('native.btw.discard')} disabled={!!state.pending} onClick={() => void controller.action('discard')}><BtwIcon kind="discard" /></button>
    </header>
    <div ref={log} className="native-agent__log native-btw__log" role="log" tabIndex={0} aria-label={t('native.btw.conversation')} onScroll={() => { if (log.current?.clientHeight) rememberLog(log.current, state.chat); }}><div ref={content}>
      {state.value?.messages.map((message, index) => <Entry key={index} entry={{ id: `btw-${index}`, complete: !state.value?.busy || index !== state.value.messages.length - 1 || message.role === 'user', message: { role: message.role, content: message.text } }} state={state.chat} visible={visible} provider={provider} onQuote={onQuote} executions={noExecutions} readOnly cwd={cwd} />)}
      {(state.notice || state.chat.promptNotice || state.value?.error) && <div className="native-agent__notice" role="status">{piNoticeText(state.chat.promptNotice || state.notice || state.value!.error!, t)}</div>}
    </div></div>
  </section>;
}
export function NativeBtwChip({ controller, mainBlocked }: { controller: BtwController; mainBlocked: boolean }) {
  const t = useT();
  const { state, open } = controller;
  if (!state || open) return null;
  const topic = state.value?.messages.find(m => m.role === 'user')?.text || t('native.btw.topic');
  return <button className="native-btw__chip" disabled={mainBlocked} onClick={() => controller.switchTo(true)} title={mainBlocked ? t('native.btw.mainBusy') : topic}>
    <strong><BtwIcon kind="btw" />{t('native.btw.title')}</strong><span>{topic}</span><small>{mainBlocked ? t('native.btw.mainBusy') : state.value?.busy || state.pending === 'ask' ? t('pi.working') : state.unread ? t('native.btw.unread') : state.chat.draft ? t('native.btw.draft') : ''}</small><BtwIcon kind="up" />
  </button>;
}
