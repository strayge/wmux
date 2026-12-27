/** Answer drafts are independent of the composer and are submitted only as one ready batch. */
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import type { PiQuestion, PiQuestionContent, PiQuestionAnswer } from '../../../shared/pi-questions';
import { isCurrentPiPresentation, piNoticeText, piPresentation, piQuestionAnswer, piQuestionPresentation } from '../../utils/pi-native-presentation';
import { useT } from '../../i18n';
import { dropPoint, droppedParts } from '../NativeAgent/native-file-drop';
import { renderPiMarkdown } from './pi-markdown';
import { PiQuestionPreview } from './PiQuestionPreview';
import PiQuestionPanel from './PiQuestionPanel';
import PiImage from './PiImage';
import '../../styles/pi-native-questions.css';

const customLimit = 32_000;

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: renderPiMarkdown(text, true) }} />;
});

export default function PiQuestions({ snapshot, bridge, pane, visible, covered, panelFull = false }: {
  snapshot: PiNativeSnapshot; bridge: PiNativeBridge; pane: RefObject<HTMLElement | null>; visible: boolean;
  covered: (full: boolean) => void; panelFull?: boolean;
}) {
  const t = useT();
  const presentation = piPresentation(snapshot.surfaceId);
  const questions = snapshot.projection.questions ?? [];
  const state = piQuestionPresentation(presentation, snapshot.generation, snapshot.projection.conversation ?? snapshot.generation, questions,
    !!pane.current?.querySelector('.pi-native__composer')?.contains(document.activeElement));
  const [, update] = useState(0);
  const refresh = () => update(n => n + 1);
  useEffect(() => {
    const notice = state.notice;
    if (!notice || typeof notice === 'string' || (notice.key !== 'pi.questions.queued' && notice.key !== 'pi.questions.sent')) return;
    const timer = setTimeout(() => {
      if (state.notice === notice) { state.notice = ''; update(n => n + 1); }
    }, 3500);
    return () => clearTimeout(timer);
  }, [state, state.notice]);
  const tray = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const forms = useRef(new Map<string, HTMLElement>());
  const focusAfter = useRef<(() => void) | undefined>(undefined);
  const opener = useRef<HTMLElement | null>(null);
  const collapsed = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState({ max: 500, auto: 360, narrow: false });
  const dragging = useRef<{ y: number; height: number } | undefined>(undefined);
  const [isDragging, setDragging] = useState(false);
  const activeIndex = questions.findIndex(q => q.id === state.active);
  const active = questions[activeIndex];
  const answers = questions.map(q => piQuestionAnswer(q, state.drafts.get(q.id)!));
  const answered = answers.filter(Boolean).length;
  const blocked = snapshot.phase !== 'live' || !!snapshot.projection.dialogs.length;
  const shown = visible && !blocked;
  const contentVisible = shown && !state.collapsed && !panelFull;
  let nextUnanswered: PiQuestion | undefined;
  for (let step = 0; step < questions.length; step++) {
    const index = (Math.max(0, activeIndex) + step) % questions.length;
    if (!answers[index]) { nextUnanswered = questions[index]; break; }
  }
  const progress = t('pi.questions.progress').replace('{answered}', String(answered)).replace('{total}', String(questions.length));
  const focus = (q: PiQuestion, selector: string) => {
    focusAfter.current = () => {
      const field = forms.current.get(q.id)?.querySelector<HTMLElement>(selector);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'nearest' });
    };
  };
  const show = (q: PiQuestion) => {
    state.active = q.id;
    focusAfter.current = () => {
      if (body.current) body.current.scrollTop = 0;
      const form = forms.current.get(q.id);
      const target = questions.length > 1 ? tray.current?.querySelector<HTMLElement>('[aria-pressed="true"][data-question-tab]')
        : form?.querySelector<HTMLElement>('input:not(:disabled), textarea:not([hidden]):not(:disabled)') ?? form?.querySelector<HTMLElement>('button:not(:disabled)');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    refresh();
  };
  useLayoutEffect(() => { const fn = focusAfter.current; focusAfter.current = undefined; fn?.(); });
  useLayoutEffect(() => {
    const el = tray.current, parent = pane.current;
    if (!el || !parent) return;
    const measure = () => {
      const dock = el.closest<HTMLElement>('.pi-native__dock');
      if (!dock) return;
      const other = Array.from(parent.children).filter(child => child !== dock && !child.classList.contains('pi-native__log'))
        .reduce((height, child) => height + (child as HTMLElement).offsetHeight, 0);
      const reserved = dock.offsetHeight - (el.querySelector<HTMLElement>('.pi-questions__expanded')?.offsetHeight ?? 0);
      const max = Math.max(100, parent.clientHeight - reserved - other);
      const next = { max, auto: Math.min(max, Math.max(210, Math.round(parent.clientHeight * .59))), narrow: el.clientWidth <= 590 };
      setSize(old => old.max === next.max && old.auto === next.auto && old.narrow === next.narrow ? old : next);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(parent); observer?.observe(el);
    const log = parent.querySelector('.pi-native__log'); if (log) observer?.observe(log);
    const dock = el.closest('.pi-native__dock'); if (dock) observer?.observe(dock);
    return () => observer?.disconnect();
  }, [pane, questions.length, shown, state.collapsed]);
  const resize = (height: number) => { state.height = Math.min(size.max, Math.max(Math.min(180, size.max), height)); refresh(); };
  const startResize = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = { y: e.clientY, height: tray.current?.querySelector<HTMLElement>('.pi-questions__expanded')?.offsetHeight || tray.current?.getBoundingClientRect().height || 300 }; setDragging(true);
  };
  const custom = (q: PiQuestion) => {
    const draft = state.drafts.get(q.id)!;
    draft.custom = q.multi ? !draft.custom : true;
    if (!q.multi) draft.selected = [];
    if (draft.custom) focus(q, '[data-custom-text]');
    refresh();
  };
  const dropAnswer = (e: DragEvent<HTMLTextAreaElement>, q: PiQuestion) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    const draft = state.drafts.get(q.id);
    if (!contentVisible || q.id !== state.active || !draft?.custom || state.pending) return;
    const el = e.currentTarget;
    const paths = Array.from(e.dataTransfer.files, file => window.wmux.shell.getPathForFile(file));
    if (paths.includes('')) {
      draft.dropError = 'noPath';
    } else {
      const point = dropPoint(el, e);
      const offset = point?.offsetNode === el ? point.offset : el.selectionEnd;
      const insert = droppedParts(paths, draft.text, offset).join('');
      const length = draft.text.length + insert.length;
      if (length > customLimit) draft.dropError = length;
      else {
        draft.dropError = undefined;
        draft.text = draft.text.slice(0, offset) + insert + draft.text.slice(offset);
        focusAfter.current = () => {
          el.focus({ preventScroll: true });
          el.setSelectionRange(offset + insert.length, offset + insert.length);
        };
      }
    }
    refresh();
  };
  const select = (q: PiQuestion, option: string) => {
    const draft = state.drafts.get(q.id)!;
    draft.selected = q.multi ? draft.selected.includes(option) ? draft.selected.filter(id => id !== option) : [...draft.selected, option] : [option];
    if (!q.multi) draft.custom = false;
    refresh();
  };
  const note = (q: PiQuestion, optionId: string, index: number, force = false) => {
    const draft = state.drafts.get(q.id)!;
    if (!force && draft.openNotes.has(optionId)) draft.openNotes.delete(optionId);
    else { draft.openNotes.add(optionId); focus(q, `[data-option-index="${index}"] textarea`); }
    refresh();
  };
  const closePanel = () => {
    state.panel = undefined; covered(false);
    focusAfter.current = () => {
      const target = state.collapsed ? collapsed.current : opener.current?.isConnected && !opener.current.closest('[hidden]') && (opener.current.checkVisibility?.() ?? true) ? opener.current : tray.current?.querySelector<HTMLElement>(questions.length > 1 ? '[data-question-tab][aria-pressed="true"]' : '[data-fold]');
      queueMicrotask(() => target?.focus({ preventScroll: true }));
    };
    refresh();
  };
  const openPanel = (q: PiQuestion, content: PiQuestionContent, title: string, owner: HTMLElement, optionId?: string) => {
    if (!content.preview) return;
    const key = JSON.stringify([q.id, optionId]);
    state.pages.set(key, { key, questionId: q.id, optionId, html: content.preview.html, title });
    state.panel = { key, zoom: false }; opener.current = owner; refresh();
  };
  const send = async () => {
    if (state.pending || blocked || !questions.length || answered !== questions.length) return;
    state.pending = true; state.notice = ''; refresh();
    try {
      const disposition = await bridge.answerQuestions(snapshot.surfaceId, snapshot.generation, state.conversation, answers as PiQuestionAnswer[]);
      if (!isCurrentPiPresentation(snapshot.surfaceId, presentation) || presentation.questions !== state) return;
      state.notice = { key: disposition === 'handled' ? 'pi.questions.handled' : disposition === 'queued' ? 'pi.questions.queued' : 'pi.questions.sent' };
    } catch (error) {
      if (!isCurrentPiPresentation(snapshot.surfaceId, presentation) || presentation.questions !== state) return;
      state.notice = { key: 'pi.questions.sendError', error: String(error) };
    } finally {
      if (isCurrentPiPresentation(snapshot.surfaceId, presentation) && presentation.questions === state) { state.pending = false; presentation.onPromptSettled?.(); update(n => n + 1); }
    }
  };
  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || !active || state.collapsed) return;
    const target = e.target as HTMLElement;
    if (target.closest('dialog, [role="separator"]')) return;
    const editing = !!target.closest('textarea,input:not([type="radio"]):not([type="checkbox"]),[contenteditable="true"]');
    const key = e.key.toLowerCase();
    if (key === 'escape') {
      e.preventDefault(); e.stopPropagation();
      if (editing) {
        const option = target.closest('[data-option-index]');
        (option?.querySelector<HTMLElement>('[data-note]') ?? option?.querySelector<HTMLElement>('input'))?.focus();
      }
      if (!editing || !active.options.length) pane.current?.querySelector<HTMLElement>('.pi-native__composer :is(textarea,[role="textbox"])')?.focus();
      return;
    }
    if (editing || e.repeat || state.pending) return;
    const choices = Array.from(forms.current.get(active.id)?.querySelectorAll<HTMLInputElement>('input[type="radio"],input[type="checkbox"]') ?? []);
    const index = Number(target.closest<HTMLElement>('[data-option-index]')?.dataset.optionIndex ?? -1);
    if (key === 'arrowleft' || key === 'arrowright') show(questions[(activeIndex + (key === 'arrowright' ? 1 : -1) + questions.length) % questions.length]);
    else if (key === 'arrowup' || key === 'arrowdown') choices[index < 0 ? 0 : (index + (key === 'arrowdown' ? 1 : -1) + choices.length) % choices.length]?.focus();
    else if (/^[1-9]$/.test(key) && Number(key) <= active.options.length) { choices[Number(key) - 1]?.focus(); select(active, active.options[Number(key) - 1].id); }
    else if (key === 'c') { const draft = state.drafts.get(active.id)!; if (!draft.custom) custom(active); else { focus(active, '[data-custom-text]'); refresh(); } }
    else if (key === 'n') {
      const i = index >= 0 && index < active.options.length ? index : Math.max(0, active.options.findIndex(o => state.drafts.get(active.id)!.selected.includes(o.id)));
      if (active.options[i]) note(active, active.options[i].id, i, true);
    } else return;
    e.preventDefault(); e.stopPropagation();
  };
  const content = (q: PiQuestion, item: PiQuestionContent, title: string, activeContent: boolean, optionId?: string) => <>
    {item.image && <div className="pi-questions__image"><PiImage src={item.image} visible={activeContent} /></div>}
    {item.preview?.display === 'inline' && <div className="pi-questions__embed"><PiQuestionPreview html={item.preview.html} title={title} visible={activeContent} onEscape={() => {
      const index = q.options.findIndex(o => o.id === optionId);
      forms.current.get(q.id)?.querySelector<HTMLElement>(index < 0 ? '[data-question-preview]' : `[data-option-index="${index}"] input`)?.focus({ preventScroll: true });
    }} /></div>}
  </>;

  return <>
    {!!questions.length && <div hidden={!shown} className="pi-questions" ref={tray} data-manual={state.height !== undefined || undefined} onKeyDown={keyDown}
      style={{ '--pi-questions-height': `${Math.min(size.max, state.height ?? size.auto)}px` } as CSSProperties}>
      <button ref={collapsed} className="pi-questions__collapsed" hidden={!state.collapsed} onClick={() => {
        state.collapsed = false; const q = nextUnanswered ?? active; if (q) show(q);
      }}><span>{progress}</span><span>•</span><span className="pi-questions__pending-prompt">{nextUnanswered?.prompt ?? t('pi.questions.ready')}</span>{!!state.unseen.size && <span>{t('pi.questions.new').replace('{count}', String(state.unseen.size))}</span>}<span>⌃</span></button>
      <div hidden={state.collapsed} className="pi-questions__expanded">
        <button className="pi-questions__handle" role="separator" aria-label={t('pi.questions.resize')} aria-orientation="horizontal" aria-valuemin={Math.min(180, size.max)} aria-valuemax={Math.round(size.max)} aria-valuenow={Math.round(Math.min(size.max, state.height ?? size.auto))} title={t('pi.resizeHint')}
          onPointerDown={startResize} onPointerMove={e => { if (dragging.current) resize(dragging.current.height + (dragging.current.y - e.clientY) / (e.currentTarget.currentCSSZoom || 1)); }}
          onPointerUp={e => { dragging.current = undefined; setDragging(false); if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }} onLostPointerCapture={() => { dragging.current = undefined; setDragging(false); }} onPointerCancel={() => { dragging.current = undefined; setDragging(false); }}
          onDoubleClick={() => { state.height = undefined; refresh(); }} onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
            if (e.key === 'Home') state.height = undefined;
            else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') resize((state.height ?? tray.current?.getBoundingClientRect().height ?? size.auto) + (e.key === 'ArrowUp' ? 30 : -30));
            else return;
            e.preventDefault(); e.stopPropagation(); refresh();
          }} />
        <header className="pi-questions__head"><strong>{t('pi.questions.title')}</strong>
          <nav className="pi-questions__tabs" aria-label={t('pi.questions.title')} hidden={questions.length < 2}>{questions.map((q, index) => <button key={q.id} data-question-tab aria-pressed={q.id === state.active} title={q.prompt} className={answers[index] ? 'is-answered' : state.unseen.has(q.id) ? 'is-new' : ''} onClick={() => show(q)}><span>{answers[index] ? '✓' : state.unseen.has(q.id) ? '●' : ''}</span>{q.label}</button>)}</nav>
          {state.height !== undefined && <button className="pi-questions__auto" onClick={() => { state.height = undefined; refresh(); }}>{t('pi.questions.auto')}</button>}
          <button data-fold aria-label={t('pi.questions.collapse')} onClick={() => { state.collapsed = true; focusAfter.current = () => collapsed.current?.focus(); refresh(); }}>−</button>
        </header>
        <div ref={body} className="pi-questions__body">{questions.map(q => {
          if (!state.visited.has(q.id)) return null;
          const draft = state.drafts.get(q.id)!;
          const isActive = q.id === state.active;
          const visual = q.options.some(o => o.image || o.preview?.display === 'inline');
          return <section key={q.id} ref={el => { if (el) forms.current.set(q.id, el); else forms.current.delete(q.id); }} hidden={!isActive} aria-label={q.label} className="pi-questions__question">
            <div className="pi-questions__prompt" role="heading" aria-level={3}><Markdown text={q.prompt} /></div>
            {(q.preview || q.image) && <div className="pi-questions__question-content">
              {q.preview && <button data-question-preview onClick={e => openPanel(q, q, q.label, e.currentTarget)}>{t('pi.questions.openQuestionPreview')}</button>}
              {content(q, q, q.label, contentVisible && isActive)}
            </div>}
            <fieldset disabled={state.pending || blocked} className={`pi-questions__options ${visual ? 'is-visual' : ''}`} aria-label={q.prompt}>{q.options.map((option, index) => {
              const viewing = !size.narrow || draft.viewed === option.id;
              return <div key={option.id} data-option-index={index} className={`pi-questions__option ${draft.selected.includes(option.id) ? 'is-selected' : ''} ${draft.viewed === option.id ? 'is-viewing' : ''}`}>
                <div className="pi-questions__bar"><label><input type={q.multi ? 'checkbox' : 'radio'} name={`${snapshot.surfaceId}-${q.id}`} checked={draft.selected.includes(option.id)} onChange={() => select(q, option.id)} /><span><Markdown text={option.label} />{option.description && <small><Markdown text={option.description} /></small>}</span></label>
                  <button data-note className={draft.notes[option.id]?.trim() ? 'has-note' : ''} aria-label={t('pi.questions.noteOn').replace('{label}', () => option.label)} aria-expanded={draft.openNotes.has(option.id)} onClick={() => note(q, option.id, index)}>{draft.openNotes.has(option.id) ? t('pi.questions.hideNote') : draft.notes[option.id]?.trim() ? t('pi.questions.editNote') : t('pi.questions.addNote')}</button>
                  {(option.image || option.preview?.display === 'inline') && <button className="pi-questions__view" aria-pressed={draft.viewed === option.id} onClick={() => { draft.viewed = option.id; refresh(); }}>{draft.viewed === option.id ? t('pi.questions.viewing') : t('pi.questions.view')}</button>}
                  {option.preview && <button className="pi-questions__open" aria-label={t('pi.questions.openInPanel').replace('{label}', () => option.label)} aria-pressed={state.panel?.key === JSON.stringify([q.id, option.id])} onClick={e => openPanel(q, option, option.label, e.currentTarget, option.id)}>{t('pi.questions.open')}</button>}
                </div>
                <label className="pi-questions__note" hidden={!draft.openNotes.has(option.id)}>{t('pi.questions.noteLabel').replace('{label}', () => option.label)} <small>{t('pi.questions.noteHint')}</small><textarea aria-label={t('pi.questions.feedbackOn').replace('{label}', () => option.label)} maxLength={16000} rows={2} placeholder={t('pi.questions.feedbackPlaceholder')} value={draft.notes[option.id] ?? ''} onChange={e => { draft.notes[option.id] = e.target.value; refresh(); }} /></label>
                {(option.image || option.preview?.display === 'inline') && <div className="pi-questions__demo" hidden={!viewing} data-viewing={draft.viewed === option.id || undefined}>
                  <div className="pi-questions__preview-caption">{t('pi.questions.previewLabel').replace('{label}', () => option.label)}{option.preview && <button aria-label={t('pi.questions.openPreview').replace('{label}', () => option.label)} onClick={e => openPanel(q, option, option.label, e.currentTarget, option.id)}>{t('pi.questions.open')}</button>}</div>
                  {content(q, option, option.label, contentVisible && isActive && viewing, option.id)}
                </div>}
              </div>;
            })}</fieldset>
            <div className={`pi-questions__option pi-questions__custom ${draft.custom ? 'is-selected' : ''}`} data-option-index={q.options.length}>
              {!!q.options.length && <div className="pi-questions__bar"><label><input type={q.multi ? 'checkbox' : 'radio'} name={`${snapshot.surfaceId}-${q.id}`} disabled={state.pending || blocked} checked={draft.custom} onChange={() => custom(q)} />{q.multi ? t('pi.questions.addOwnAnswer') : t('pi.questions.ownAnswer')}</label></div>}
              <textarea data-custom-text maxLength={customLimit} hidden={!draft.custom} aria-label={t('pi.questions.customAnswer')} rows={2} disabled={state.pending || blocked}
                placeholder={q.options.length ? t('pi.questions.anotherApproach') : t('pi.questions.yourAnswer')} value={draft.text}
                onChange={e => { draft.dropError = undefined; draft.text = e.target.value; refresh(); }}
                onDragOver={e => {
                  if (!e.dataTransfer.types.includes('Files')) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = contentVisible && isActive && draft.custom && !state.pending ? 'copy' : 'none';
                }} onDrop={e => dropAnswer(e, q)} />
              {draft.custom && draft.dropError && <small role="alert">{draft.dropError === 'noPath' ? t('markdown.error.noPath') : `${t('pi.questions.customAnswer')}: ${draft.dropError} / ${customLimit}`}</small>}
            </div>
          </section>;
        })}</div>
        <footer className="pi-questions__bottom"><span>{progress}</span>
          {!!state.unseen.size && <button className="pi-questions__new" onClick={() => { const q = questions.find(item => state.unseen.has(item.id)); if (q) show(q); }}>{t('pi.questions.reviewNew').replace('{count}', String(state.unseen.size))}</button>}
          {questions.length > 1 && <><button aria-label={t('pi.questions.previous')} disabled={activeIndex <= 0} onClick={() => show(questions[activeIndex - 1])}>←</button><button disabled={activeIndex >= questions.length - 1} onClick={() => show(questions[activeIndex + 1])}>{t('pi.questions.next')}</button></>}
          <button className="pi-questions__send" disabled={state.pending || answered !== questions.length || blocked} onClick={() => void send()}>{state.pending ? t('pi.submitting') : questions.length > 1 ? t('pi.questions.sendAll') : t('pi.questions.send')}</button>
        </footer>
      </div>
    </div>}
    {state.notice && <div role="status" className="pi-native__notice">{piNoticeText(state.notice, t)}</div>}
    {isDragging && <div className="pi-questions__drag-cover" data-browser-cover />}
    <PiQuestionPanel state={state} questions={questions} anchor={pane} visible={shown} refresh={refresh} close={closePanel} covered={covered} />
  </>;
}
