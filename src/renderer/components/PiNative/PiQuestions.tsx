/** Answer drafts are independent of the composer and are submitted only as one ready batch. */
import { memo, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { PiPreviewThumbnail } from '../../../shared/types';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import type { PiQuestion, PiQuestionContent, PiQuestionAnswer } from '../../../shared/pi-questions';
import { isCurrentPiPresentation, piNoticeText, piPresentation, piAnswerBytes, piQuestionAnswer, piQuestionPresentation, type PiQuestionDraft } from '../../utils/pi-native-presentation';
import { useT } from '../../i18n';
import { withImageReferences, type NativeScreenshot } from '../../../shared/native-agent';
import { NativeDraftEditor } from '../NativeAgent/NativeComposer';
import { nativeContext } from '../NativeAgent/native-context';
import { previewSubmission, retireSubmission } from '../NativeAgent/native-submissions';
import NativeQuestions, { QuestionOption, quietQuestionArrival } from '../NativeAgent/NativeQuestions';
import { renderNativeMarkdown } from '../NativeAgent/native-markdown';
import PiQuestionPanel, { PreviewSizeButton } from './PiQuestionPanel';
import NativeImage from '../NativeAgent/NativeImage';
import { screenshotError } from '../NativeAgent/native-file-drop';
import '../../styles/pi-native-questions.css';

function Thumbnail({ html, visible, label, open }: { html: string; visible: boolean; label: string; open: (owner: HTMLElement) => void }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [image, setImage] = useState<PiPreviewThumbnail | null>();
  const lastWidth = useRef(0);
  useLayoutEffect(() => {
    const button = ref.current;
    if (!button || !visible || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout>;
    let slot: string | undefined;
    const cancel = () => {
      clearTimeout(timer);
      if (slot) void window.wmux.piQuestionPreview.release(slot).catch(() => {});
      slot = undefined;
    };
    let observedWidth = 0;
    const observer = new ResizeObserver(() => {
      // Loading an image changes the row height, not the capture width.
      const width = Math.min(button.clientWidth, 4096);
      if (width === observedWidth) return;
      observedWidth = width;
      cancel();
      if (!width || lastWidth.current === width) return;
      timer = setTimeout(async () => {
        const id = slot = crypto.randomUUID();
        try {
          const result = await window.wmux.piQuestionPreview.mount(id, html, { width });
          if (slot !== id || !result) return;
          lastWidth.current = width;
          setImage(result);
        } catch { if (slot === id) { lastWidth.current = 0; setImage(null); } }
        finally { if (slot === id) slot = undefined; }
      }, 100);
    });
    observer.observe(button);
    return () => { observer.disconnect(); cancel(); };
  }, [html, visible]);
  return <button ref={ref} type="button" className="pi-questions__thumbnail" data-cropped={image?.cropped || undefined} aria-label={label} title={label} onClick={e => open(e.currentTarget)}>
    {image ? <img src={image.src} alt="" draggable={false} /> : t(image === null ? 'pi.questions.previewUnavailable' : 'pi.questions.loadingPreview')}
  </button>;
}

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="native-agent__markdown" dangerouslySetInnerHTML={{ __html: renderNativeMarkdown(text, true) }} />;
});

function selectOption(q: PiQuestion, draft: PiQuestionDraft, id: string) {
  if (!q.multi) { draft.selected = [id]; draft.custom = false; }
  else if (!draft.selected.includes(id)) draft.selected.push(id);
}

function finishNote(q: PiQuestion, draft: PiQuestionDraft) {
  const id = draft.editingNote;
  draft.editingNote = undefined;
  if (id && (draft.notes[id]?.trim() || draft.images.get(id)?.length)) selectOption(q, draft, id);
}

export default function PiQuestions({ snapshot, bridge, pane, visible, covered, positionLog, panelFull = false }: {
  snapshot: PiNativeSnapshot; bridge: PiNativeBridge; pane: RefObject<HTMLElement | null>; visible: boolean;
  covered: (full: boolean) => void; positionLog?: () => void; panelFull?: boolean;
}) {
  const t = useT();
  const presentation = piPresentation(snapshot.surfaceId);
  const questions = snapshot.projection.questions ?? [];
  const quiet = visible && quietQuestionArrival(pane.current, presentation.draft, presentation.screenshots?.length);
  const state = piQuestionPresentation(presentation, snapshot.generation, snapshot.projection.conversation ?? snapshot.generation, questions, quiet);
  const [, update] = useState(0);
  const refresh = () => update(n => n + 1);
  const submitted = !!state.submittedId && state.submittedId === questions[0]?.id;
  const forms = useRef(new Map<string, HTMLElement>());
  const focusAfter = useRef<(() => void) | undefined>(undefined);
  const pressing = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const answers = () => questions.map(q => piQuestionAnswer(q, state.drafts.get(q.id)!));
  const batchFiles = () => questions.flatMap(q => {
    const draft = state.drafts.get(q.id)!;
    return [...(draft.custom ? draft.images.get(undefined) ?? [] : []), ...q.options.flatMap(o => draft.images.get(o.id) ?? [])];
  }).map(image => image.file);
  const files = batchFiles();
  const ready = answers();
  const blocked = snapshot.phase !== 'live' || !!snapshot.projection.dialogs.length;
  const shown = visible && !blocked && !submitted;
  const contentVisible = shown && !state.collapsed && !panelFull;
  const focus = (q: PiQuestion, selector: string) => {
    focusAfter.current = () => {
      const field = forms.current.get(q.id)?.querySelector<HTMLElement>(selector);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'nearest' });
    };
  };
  useLayoutEffect(() => { const fn = focusAfter.current; focusAfter.current = undefined; fn?.(); });
  const custom = (q: PiQuestion) => {
    const draft = state.drafts.get(q.id)!;
    finishNote(q, draft);
    draft.custom = q.multi ? !draft.custom : true;
    if (!q.multi) draft.selected = [];
    if (draft.custom) focus(q, '[data-custom-text]');
    refresh();
  };
  const select = (q: PiQuestion, option: string) => {
    const draft = state.drafts.get(q.id)!;
    const checked = draft.selected.includes(option);
    finishNote(q, draft);
    if (q.multi && checked) draft.selected = draft.selected.filter(id => id !== option);
    else selectOption(q, draft, option);
    refresh();
  };
  const currentQuestion = questions.find(q => q.id === state.active);
  const active = contentVisible && currentQuestion ? state.drafts.get(currentQuestion.id) : undefined;
  useLayoutEffect(() => {
    if (!active?.editingNote || !currentQuestion) return;
    const form = forms.current.get(currentQuestion.id);
    const outside = (e: MouseEvent) => {
      const target = e.target;
      // Let the choice's own change handler finish the note. Re-rendering a
      // controlled input during click capture can undo the browser's checked state.
      if (target instanceof Element && form?.contains(target)) {
        if (target.closest('.pi-questions__note,[data-note]')) return;
        if (target.closest('label')) {
          // Reaffirming the current radio produces no change event.
          if (target.matches('.is-selected input[type="radio"]')) { active.editingNote = undefined; refresh(); }
          return;
        }
      }
      finishNote(currentQuestion, active);
      refresh();
    };
    // Chromium can blur the field before :active matches. Closing on that blur
    // moves the pointer target and turns a Done click into another Edit click.
    const down = () => { pressing.current = true; };
    const up = () => { pressing.current = false; };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    document.addEventListener('click', outside, true);
    return () => {
      up();
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
      document.removeEventListener('click', outside, true);
    };
  }, [active, active?.editingNote, currentQuestion]);
  const note = (q: PiQuestion, optionId: string, index: number) => {
    const draft = state.drafts.get(q.id)!;
    const opening = draft.editingNote !== optionId;
    finishNote(q, draft);
    if (opening) {
      draft.editingNote = optionId;
      focus(q, `[data-option-index="${index}"] :is(textarea,[role="textbox"])`);
    }
    refresh();
  };
  const closePanel = () => {
    state.panel = undefined; covered(false);
    focusAfter.current = () => {
      const target = state.collapsed ? pane.current?.querySelector<HTMLElement>('.native-questions__collapsed') : opener.current?.isConnected && !opener.current.closest('[hidden]') && (opener.current.checkVisibility?.() ?? true) ? opener.current : pane.current?.querySelector<HTMLElement>(questions.length > 1 ? '[data-question-tab][aria-pressed="true"]' : '[data-fold]');
      queueMicrotask(() => target?.focus({ preventScroll: true }));
    };
    refresh();
  };
  const openPanel = (q: PiQuestion, content: PiQuestionContent, title: string, owner: HTMLElement, optionId?: string, maximized = false) => {
    if (!content.preview) return;
    const key = JSON.stringify([q.id, optionId]);
    state.pages.set(key, { key, questionId: q.id, optionId, html: content.preview.html, title });
    state.panel = { key, maximized }; opener.current = owner; refresh();
  };
  const selectedPreview = currentQuestion?.options.find(o => o.preview && active?.selected.includes(o.id));
  const previewOption = selectedPreview ?? (currentQuestion?.preview ? undefined : currentQuestion?.options.find(o => o.preview));
  const openCurrent = (owner: HTMLElement, maximized = false) => {
    if (currentQuestion) openPanel(currentQuestion, previewOption ?? currentQuestion,
      previewOption?.label ?? currentQuestion.label, owner, previewOption?.id, maximized);
  };
  const fieldText = (text: string, images?: NativeScreenshot<File>[], order = files) => images?.length
    ? withImageReferences(text, images, order.indexOf(images[0].file)) : text;
  const discard = async () => {
    if (!shown || state.pending || !questions.length) return;
    state.submittedId = questions[0].id;
    state.notice = '';
    refresh();
    try {
      await bridge.discardQuestions(snapshot.surfaceId, nativeContext(snapshot), questions.map(q => q.id));
    } catch (error) {
      if (!isCurrentPiPresentation(snapshot.surfaceId, presentation) || presentation.questions !== state || state.submittedId !== questions[0].id) return;
      state.submittedId = undefined;
      state.notice = { key: 'pi.questions.sendError', error: String(error) };
      refresh();
    }
  };
  const send = async () => {
    if (state.pending || submitted || blocked || !questions.length) return;
    // The same click can finish a note during capture and send before React re-renders.
    const batch = answers();
    if (!batch.every((answer): answer is PiQuestionAnswer<File> => !!answer)) return;
    const order = batchFiles();
    const error = screenshotError(order);
    if (error) { state.notice = { key: error }; refresh(); return; }
    const preview = batch.map(({ selected, customText, images, optionNotes }, i) => [
      ...questions[i].options.filter(option => selected.includes(option.id)).map(option => option.label),
      fieldText(customText ?? '', images, order), ...(optionNotes ?? []).map(option => fieldText(option.note, option.images, order)),
    ].filter(Boolean).join(' · ')).join(' · ');
    const submission = previewSubmission(presentation, snapshot, preview, { requestId: questions[0].id });
    state.submittedId = questions[0].id;
    state.pending = true; state.notice = '';
    refresh(); presentation.onPromptSettled?.();
    try {
      const payload = await Promise.all(batch.map(piAnswerBytes));
      if (!isCurrentPiPresentation(snapshot.surfaceId, presentation) || presentation.questions !== state) return;
      const disposition = await bridge.answerQuestions(snapshot.surfaceId, snapshot.generation, state.conversation, payload);
      if (!isCurrentPiPresentation(snapshot.surfaceId, presentation) || presentation.questions !== state) return;
      if (disposition === 'handled') {
        retireSubmission(presentation, submission);
        state.submittedId = undefined;
        state.notice = { key: 'pi.questions.handled' };
      }
    } catch (error) {
      if (isCurrentPiPresentation(snapshot.surfaceId, presentation) && presentation.questions === state) {
        retireSubmission(presentation, submission);
        state.submittedId = undefined;
        state.notice = { key: 'pi.questions.sendError', error: String(error) };
      }
    } finally {
      if (isCurrentPiPresentation(snapshot.surfaceId, presentation) && presentation.questions === state) { state.pending = false; presentation.onPromptSettled?.(); update(n => n + 1); }
    }
  };
  const content = (q: PiQuestion, item: PiQuestionContent, title: string, activeContent: boolean, optionId?: string) => <>
    {item.image && <div className="pi-questions__image"><NativeImage src={item.image} visible={activeContent} /></div>}
    {item.preview?.display === 'inline' && <div className="pi-questions__embed"><Thumbnail key={item.preview.html} html={item.preview.html} visible={activeContent}
      label={optionId ? t('pi.questions.openInPanel').replace('{label}', () => title) : t('pi.questions.openQuestionPreview')}
      open={owner => openPanel(q, item, title, owner, optionId)} /></div>}
  </>;

  return <>
    {!!questions.length && !submitted && <NativeQuestions t={t} view={state} unseen={state.unseen} shown={shown} disabled={!!state.pending || blocked}
      headerAction={currentQuestion && (currentQuestion.preview || previewOption) && <>
        <button data-question-preview disabled={!!state.pending || blocked} aria-label={t('pi.questions.openQuestionPreview')}
          onClick={e => openCurrent(e.currentTarget)}>{t('pi.questions.preview')} ↗</button>
        <PreviewSizeButton disabled={!!state.pending || blocked} onClick={e => openCurrent(e.currentTarget, true)} />
      </>}
      discard={discard} tabs={questions.map((q, i) => ({ id: q.id, label: q.label, prompt: q.prompt, answered: !!ready[i] }))}
      change={patch => { Object.assign(state, patch); refresh(); }} positionLog={panelFull ? undefined : positionLog}
      sendLabel={state.pending ? t('pi.submitting') : questions.length > 1 ? t('pi.questions.sendAll') : t('pi.questions.send')} send={send}>
      {focusContinue => questions.map(q => {
        if (!state.visited.has(q.id)) return null;
        const draft = state.drafts.get(q.id)!;
        const isActive = q.id === state.active;
        const field = (id?: string) => ({
          active: contentVisible && isActive && !state.pending && (id === undefined ? draft.custom : draft.editingNote === id),
          disabled: !!state.pending || blocked,
          draft: id === undefined ? draft.text : draft.notes[id] ?? '',
          screenshots: draft.images.get(id), batchFiles: files,
          onEdit: (text: string, images?: NativeScreenshot<File>[]) => {
            if (id === undefined) draft.text = text;
            else draft.notes[id] = text;
            if (images) draft.images.set(id, images);
            else draft.images.delete(id);
            refresh();
          },
        });
        const visual = q.options.some(o => o.image || o.preview?.display === 'inline');
        return <section key={q.id} ref={el => { if (el) forms.current.set(q.id, el); else forms.current.delete(q.id); }} hidden={!isActive} aria-label={q.label} className="native-questions__question">
          <div className="native-questions__prompt" role="heading" aria-level={3}><Markdown text={q.prompt} /></div>
          {(q.preview?.display === 'inline' || q.image) && <div className="pi-questions__question-content">
            {content(q, q, q.label, contentVisible && isActive)}
          </div>}
          <fieldset disabled={state.pending || blocked} className={`native-questions__options ${visual ? 'is-visual' : ''}`} aria-label={q.prompt}>{q.options.map((option, index) => {
            const editing = draft.editingNote === option.id;
            const feedback = field(option.id);
            const text = fieldText(feedback.draft, feedback.screenshots);
            const hasNote = !!text.trim();
            const deleteLabel = t('pi.questions.deleteNote').replace('{label}', () => option.label);
            const focusNoteButton = () => focus(q, `[data-option-index="${index}"] [data-note]`);
            return <QuestionOption key={option.id} index={index} name={`${snapshot.surfaceId}-${q.id}`} multi={q.multi}
              checked={draft.selected.includes(option.id)} select={() => select(q, option.id)}
              label={<Markdown text={option.label} />} description={option.description && <Markdown text={option.description} />}
              actions={<>
                <button data-note className={hasNote ? 'has-note' : ''} aria-label={t('pi.questions.noteOn').replace('{label}', () => option.label)} aria-expanded={editing} onClick={() => note(q, option.id, index)}>{editing ? t('pi.questions.doneNote') : hasNote ? t('pi.questions.editNote') : t('pi.questions.addNote')}</button>
                {option.preview?.display === 'panel' && <button className="pi-questions__open" aria-label={t('pi.questions.openInPanel').replace('{label}', () => option.label)} aria-pressed={state.panel?.key === JSON.stringify([q.id, option.id])} onClick={e => openPanel(q, option, option.label, e.currentTarget, option.id)}>{t('pi.questions.open')}</button>}
              </>}>
              <div className="pi-questions__note" hidden={!editing} onBlur={e => {
                // Wait for click during a press: shrinking here can move its target or interrupt a file drop.
                if (e.currentTarget.contains(e.relatedTarget) || pressing.current || document.documentElement.matches(':active') || draft.editingNote !== option.id) return;
                finishNote(q, draft);
                refresh();
              }}>
                <NativeDraftEditor {...feedback} rows={1} aria-label={t('pi.questions.feedbackOn').replace('{label}', () => option.label)} maxLength={16000}
                  placeholder={t('pi.questions.feedbackPlaceholder')} onKeyDown={e => {
                    if (e.target !== e.currentTarget || e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.shiftKey) return;
                    e.preventDefault(); e.stopPropagation();
                    if (e.repeat) return;
                    if (e.ctrlKey) {
                      const el = e.currentTarget;
                      if (el instanceof HTMLDivElement) {
                        document.execCommand('insertText', false, '\n');
                        return;
                      }
                      if (el.value.length >= el.maxLength && el.selectionStart === el.selectionEnd) return;
                      el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
                      draft.notes[option.id] = el.value;
                    } else {
                      finishNote(q, draft);
                      if (piQuestionAnswer(q, draft)) focusContinue();
                      else focus(q, `[data-option-index="${index}"] input`);
                    }
                    refresh();
                  }} />
              </div>
              {!editing && hasNote && <div className="pi-questions__saved-note">
                <button className="pi-questions__note-text" onClick={() => note(q, option.id, index)}>{text}</button>
                <button className="pi-questions__delete-note" aria-label={deleteLabel} title={deleteLabel} onClick={() => {
                  delete draft.notes[option.id]; draft.images.delete(option.id); state.notice = ''; focusNoteButton(); refresh();
                }}>
                  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                  </svg>
                </button>
              </div>}
              {content(q, option, option.label, contentVisible && isActive, option.id)}
            </QuestionOption>;
          })}</fieldset>
          <div className={`native-questions__option native-questions__custom ${draft.custom ? 'is-selected' : ''}`} data-option-index={q.options.length}>
            {!!q.options.length && <div className="native-questions__bar"><label><input type={q.multi ? 'checkbox' : 'radio'} name={`${snapshot.surfaceId}-${q.id}`} disabled={state.pending || blocked} checked={draft.custom} onChange={() => custom(q)} />{q.multi ? t('pi.questions.addOwnAnswer') : t('pi.questions.ownAnswer')}</label></div>}
            <NativeDraftEditor {...field()} data-custom-text maxLength={32000} hidden={!draft.custom} aria-label={t('pi.questions.customAnswer')}
              placeholder={q.options.length ? t('pi.questions.anotherApproach') : t('pi.questions.yourAnswer')} />
          </div>
        </section>;
      })}
    </NativeQuestions>}
    {state.notice && <div role="status" className="native-agent__notice">{piNoticeText(state.notice, t)}</div>}
    <PiQuestionPanel state={state} questions={questions} anchor={pane} visible={shown} refresh={refresh} close={closePanel} covered={covered} />
  </>;
}
