/** Answer drafts are independent of the composer and are submitted only as one ready batch. */
import { memo, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import type { PiQuestion, PiQuestionContent, PiQuestionAnswer } from '../../../shared/pi-questions';
import { isCurrentPiPresentation, piNoticeText, piPresentation, piQuestionAnswer, piQuestionPresentation } from '../../utils/pi-native-presentation';
import { useT } from '../../i18n';
import NativeAnswerField from '../NativeAgent/NativeAnswerField';
import { previewSubmission, retireSubmission } from '../NativeAgent/native-submissions';
import NativeQuestions, { QuestionOption, quietQuestionArrival } from '../NativeAgent/NativeQuestions';
import { renderNativeMarkdown } from '../NativeAgent/native-markdown';
import { PiQuestionPreview } from './PiQuestionPreview';
import PiQuestionPanel from './PiQuestionPanel';
import NativeImage from '../NativeAgent/NativeImage';

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: renderNativeMarkdown(text, true) }} />;
});

/** Shrinking the tray on mousedown can move the click target or hide a field mid-drag. */
function afterPress(close: () => void) {
  if (!document.documentElement.matches(':active')) return close();
  const controller = new AbortController();
  const { signal } = controller;
  const finish = () => {
    controller.abort();
    setTimeout(close, 0);
  };
  window.addEventListener('mouseup', finish, { capture: true, signal });
  window.addEventListener('dragend', finish, { capture: true, signal });
  window.addEventListener('blur', finish, { signal });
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
  const opener = useRef<HTMLElement | null>(null);
  const answers = questions.map(q => piQuestionAnswer(q, state.drafts.get(q.id)!));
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
    draft.custom = q.multi ? !draft.custom : true;
    if (!q.multi) draft.selected = [];
    if (draft.custom) focus(q, '[data-custom-text]');
    refresh();
  };
  const select = (q: PiQuestion, option: string) => {
    const draft = state.drafts.get(q.id)!;
    draft.selected = q.multi ? draft.selected.includes(option) ? draft.selected.filter(id => id !== option) : [...draft.selected, option] : [option];
    if (!q.multi) draft.custom = false;
    refresh();
  };
  const note = (q: PiQuestion, optionId: string, index: number) => {
    const draft = state.drafts.get(q.id)!;
    if (draft.openNotes.has(optionId)) draft.openNotes.delete(optionId);
    else { draft.openNotes.add(optionId); focus(q, `[data-option-index="${index}"] textarea`); }
    refresh();
  };
  const closePanel = () => {
    state.panel = undefined; covered(false);
    focusAfter.current = () => {
      const target = state.collapsed ? pane.current?.querySelector<HTMLElement>('.pi-questions__collapsed') : opener.current?.isConnected && !opener.current.closest('[hidden]') && (opener.current.checkVisibility?.() ?? true) ? opener.current : pane.current?.querySelector<HTMLElement>(questions.length > 1 ? '[data-question-tab][aria-pressed="true"]' : '[data-fold]');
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
    if (state.pending || submitted || blocked || !questions.length || !answers.every(Boolean)) return;
    const batch = answers as PiQuestionAnswer[];
    const preview = batch.map(({ selected, customText, optionNotes }, i) => [
      ...questions[i].options.filter(option => selected.includes(option.id)).map(option => option.label),
      customText, ...(optionNotes ?? []).map(option => option.note),
    ].filter(Boolean).join(' · ')).join(' · ');
    const submission = previewSubmission(presentation, snapshot, preview, { requestId: questions[0].id });
    state.submittedId = questions[0].id;
    state.pending = true; state.notice = '';
    refresh(); presentation.onPromptSettled?.();
    try {
      const disposition = await bridge.answerQuestions(snapshot.surfaceId, snapshot.generation, state.conversation, batch);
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
    {item.preview?.display === 'inline' && <div className="pi-questions__embed"><PiQuestionPreview html={item.preview.html} title={title} visible={activeContent} onEscape={() => {
      const index = q.options.findIndex(o => o.id === optionId);
      forms.current.get(q.id)?.querySelector<HTMLElement>(index < 0 ? '[data-question-preview]' : `[data-option-index="${index}"] input`)?.focus({ preventScroll: true });
    }} /></div>}
  </>;

  return <>
    {!!questions.length && !submitted && <NativeQuestions t={t} view={state} unseen={state.unseen} shown={shown} disabled={!!state.pending || blocked}
      tabs={questions.map((q, i) => ({ id: q.id, label: q.label, prompt: q.prompt, answered: !!answers[i] }))}
      change={patch => { Object.assign(state, patch); refresh(); }} positionLog={panelFull ? undefined : positionLog}
      sendLabel={state.pending ? t('pi.submitting') : questions.length > 1 ? t('pi.questions.sendAll') : t('pi.questions.send')} send={send}>
      {narrow => questions.map(q => {
        if (!state.visited.has(q.id)) return null;
        const draft = state.drafts.get(q.id)!;
        const isActive = q.id === state.active;
        const canDrop = () => contentVisible && q.id === state.active && !state.pending;
        const visual = q.options.some(o => o.image || o.preview?.display === 'inline');
        return <section key={q.id} ref={el => { if (el) forms.current.set(q.id, el); else forms.current.delete(q.id); }} hidden={!isActive} aria-label={q.label} className="pi-questions__question">
          <div className="pi-questions__prompt" role="heading" aria-level={3}><Markdown text={q.prompt} /></div>
          {(q.preview || q.image) && <div className="pi-questions__question-content">
            {q.preview && <button data-question-preview onClick={e => openPanel(q, q, q.label, e.currentTarget)}>{t('pi.questions.openQuestionPreview')}</button>}
            {content(q, q, q.label, contentVisible && isActive)}
          </div>}
          <fieldset disabled={state.pending || blocked} className={`pi-questions__options ${visual ? 'is-visual' : ''}`} aria-label={q.prompt}>{q.options.map((option, index) => {
            const viewing = !narrow || draft.viewed === option.id;
            return <QuestionOption key={option.id} index={index} name={`${snapshot.surfaceId}-${q.id}`} multi={q.multi}
              checked={draft.selected.includes(option.id)} select={() => select(q, option.id)} viewing={draft.viewed === option.id}
              label={<Markdown text={option.label} />} description={option.description && <Markdown text={option.description} />}
              actions={<>
                <button data-note className={draft.notes[option.id]?.trim() ? 'has-note' : ''} aria-label={t('pi.questions.noteOn').replace('{label}', () => option.label)} aria-expanded={draft.openNotes.has(option.id)} onClick={() => note(q, option.id, index)}>{draft.openNotes.has(option.id) ? t('pi.questions.hideNote') : draft.notes[option.id]?.trim() ? t('pi.questions.editNote') : t('pi.questions.addNote')}</button>
                {(option.image || option.preview?.display === 'inline') && <button className="pi-questions__view" aria-pressed={draft.viewed === option.id} onClick={() => { draft.viewed = option.id; refresh(); }}>{draft.viewed === option.id ? t('pi.questions.viewing') : t('pi.questions.view')}</button>}
                {option.preview && <button className="pi-questions__open" aria-label={t('pi.questions.openInPanel').replace('{label}', () => option.label)} aria-pressed={state.panel?.key === JSON.stringify([q.id, option.id])} onClick={e => openPanel(q, option, option.label, e.currentTarget, option.id)}>{t('pi.questions.open')}</button>}
              </>}>
              <label className="pi-questions__note" hidden={!draft.openNotes.has(option.id)} onBlur={e => {
                if (draft.notes[option.id]?.trim()) return;
                const field = e.target;
                afterPress(() => {
                  if (!field.isConnected || field === document.activeElement || draft.notes[option.id]?.trim()) return;
                  if (draft.openNotes.delete(option.id)) refresh();
                });
              }}>
                {t('pi.questions.noteLabel').replace('{label}', () => option.label)} <small>{t('pi.questions.noteHint')}</small>
                <NativeAnswerField t={t} multiline aria-label={t('pi.questions.feedbackOn').replace('{label}', () => option.label)} maxLength={16000}
                  placeholder={t('pi.questions.feedbackPlaceholder')} value={draft.notes[option.id] ?? ''} canDrop={() => canDrop() && draft.openNotes.has(option.id)}
                  onValue={text => { draft.notes[option.id] = text; refresh(); }} />
              </label>
              {(option.image || option.preview?.display === 'inline') && <div className="pi-questions__demo" hidden={!viewing} data-viewing={draft.viewed === option.id || undefined}>
                <div className="pi-questions__preview-caption">{t('pi.questions.previewLabel').replace('{label}', () => option.label)}{option.preview && <button aria-label={t('pi.questions.openPreview').replace('{label}', () => option.label)} onClick={e => openPanel(q, option, option.label, e.currentTarget, option.id)}>{t('pi.questions.open')}</button>}</div>
                {content(q, option, option.label, contentVisible && isActive && viewing, option.id)}
              </div>}
            </QuestionOption>;
          })}</fieldset>
          <div className={`pi-questions__option pi-questions__custom ${draft.custom ? 'is-selected' : ''}`} data-option-index={q.options.length}>
            {!!q.options.length && <div className="pi-questions__bar"><label><input type={q.multi ? 'checkbox' : 'radio'} name={`${snapshot.surfaceId}-${q.id}`} disabled={state.pending || blocked} checked={draft.custom} onChange={() => custom(q)} />{q.multi ? t('pi.questions.addOwnAnswer') : t('pi.questions.ownAnswer')}</label></div>}
            <NativeAnswerField t={t} multiline data-custom-text maxLength={32000} hidden={!draft.custom} aria-label={t('pi.questions.customAnswer')} disabled={state.pending || blocked}
              placeholder={q.options.length ? t('pi.questions.anotherApproach') : t('pi.questions.yourAnswer')} value={draft.text}
              canDrop={() => canDrop() && draft.custom} onValue={text => { draft.text = text; refresh(); }} />
          </div>
        </section>;
      })}
    </NativeQuestions>}
    {state.notice && <div role="status" className="pi-native__notice">{piNoticeText(state.notice, t)}</div>}
    <PiQuestionPanel state={state} questions={questions} anchor={pane} visible={shown} refresh={refresh} close={closePanel} covered={covered} />
  </>;
}
