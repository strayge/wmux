/** Codex-only, transient controls. Main remains authoritative for requests and CLI configuration. */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { blocksCodexTurn } from '../../../shared/codex-native-state';
import type { CodexAnswer, CodexBridge, CodexModel, CodexQuestion, CodexRequest, CodexSnapshot } from '../../../shared/codex-native-state';
import { useBuiltinT, type TranslationKey } from '../../i18n';
import NativePopup from '../NativeAgent/NativePopup';
import { NativePickerButton, useNativePicker, useSessionPending } from '../NativeAgent/NativePicker';
import NativeModelPicker from '../NativeAgent/NativeModelPicker';
import NativeAnswerField from '../NativeAgent/NativeAnswerField';
import { SubmittedRows } from '../NativeAgent/NativeSteerList';
import { piPresentation } from '../../utils/pi-native-presentation';
import NativeQuestions, { NativeDialogActions, QuestionOption, type QuestionView } from '../NativeAgent/NativeQuestions';
import NativeFooter, { NativeEffortOptions, NativeStop, effortText, numeric } from '../NativeAgent/NativeFooter';
import '../../styles/native-agent.css';
import '../../styles/codex-native.css';

export interface CodexControlProps { snapshot: CodexSnapshot; bridge: CodexBridge; visible: boolean; beforeStop?: () => void }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const scope = (snapshot: CodexSnapshot) => JSON.stringify([snapshot.surfaceId, snapshot.generation, snapshot.projection.threadId ?? null]);
const requestKey = (snapshot: CodexSnapshot, request: CodexRequest) => JSON.stringify([scope(snapshot), request.kind === 'questions' ? request : request.token]);
const requestTitles: Record<CodexRequest['kind'], TranslationKey> = {
  mcp: 'pi.toolCall', command: 'codex.request.command', file: 'codex.request.file', permissions: 'codex.request.permissions', questions: 'codex.request.questions',
};

type RequestProps = CodexControlProps & { quiet?: boolean; positionLog?: () => void };
type Choice = { option: number; text?: string };

/** Codex labels are literal and scoped to one request, including requests from child threads. */
function Question({ question, active, single, value, select, disabled, canDrop }: {
  question: CodexQuestion; active: boolean; single: boolean; value?: Choice; select: (value: Choice) => void; disabled: boolean; canDrop: () => boolean;
}) {
  const t = useBuiltinT();
  const name = useId();
  const custom = !question.options.length || value?.option === -1;
  const other = useRef<HTMLDivElement>(null);
  const focusOther = useRef(false);
  useLayoutEffect(() => {
    if (custom && focusOther.current) other.current?.querySelector<HTMLElement>('[data-custom-text]')?.focus();
    focusOther.current = false;
  }, [custom]);
  return <section className="native-questions__question" aria-label={question.header} hidden={!active}>
    {single && <strong>{question.header}</strong>}
    <div className="native-questions__prompt" role="heading" aria-level={3}>{question.question}</div>
    <fieldset className="native-questions__options" disabled={disabled} aria-label={question.question}>
      {question.options.map((option, index) => <QuestionOption key={index} index={index} name={name}
        checked={value?.option === index} select={() => select({ option: index })} label={option.label} description={option.description} />)}
    </fieldset>
    {(question.other || !question.options.length) && <div ref={other} className={`native-questions__option native-questions__custom${custom ? ' is-selected' : ''}`} data-option-index={question.options.length}>
      {!!question.options.length && <div className="native-questions__bar"><label>
        <input type="radio" name={name} disabled={disabled} checked={custom} onChange={() => { focusOther.current = true; select({ option: -1 }); }} />{t('codex.otherAnswer')}
      </label></div>}
      {custom && <NativeAnswerField t={t} data-custom-text disabled={disabled} type={question.secret ? 'password' : 'text'} aria-label={question.secret ? t('codex.secretAnswer') : t('codex.answer')}
        value={value?.text ?? ''} autoComplete="off" spellCheck={!question.secret} canDrop={canDrop} onValue={text => select({ option: -1, text })}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); } }} />}
    </div>}
  </section>;
}

function RequestCard({ snapshot, bridge, request, current, quiet, positionLog, suspended }: RequestProps & { request: CodexRequest; current: () => boolean; suspended: boolean }) {
  const t = useBuiltinT();
  const [values, setValues] = useState<Record<string, Choice>>({});
  const presentation = piPresentation(snapshot.surfaceId);
  const key = requestKey(snapshot, request);
  const preview = presentation.codexAnswerPreviews?.get(key);
  const [view, setView] = useState<QuestionView>(() => ({ active: request.kind === 'questions' ? request.questions[0]?.id : undefined, collapsed: !!quiet }));
  const [state, setState] = useState<'idle' | 'pending' | 'sent' | 'failed'>('idle');
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const sending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Preserve only this mounted request's local state, never a hidden password field or drop target.
  if (suspended) return null;
  const disabled = snapshot.phase !== 'live' || state === 'pending' || state === 'sent';
  const answers = request.kind === 'questions' ? request.questions.map(question => {
    const value = values[question.id];
    const option = value?.option;
    return { id: question.id, value: option !== undefined && option >= 0 ? question.options[option]?.label ?? '' : value?.text ?? '' };
  }) : [];
  const respond = async (answer: CodexAnswer) => {
    if (sending.current || disabled || !current()) return;
    sending.current = true; setState('pending'); setError('');
    if (request.kind === 'questions') {
      const text = answers.map((answer, i) => request.questions[i].secret ? '••••' : answer.value).join(' · ');
      (presentation.codexAnswerPreviews ??= new Map()).set(key, text.slice(0, 4000));
    }
    try {
      await bridge.respond(snapshot.surfaceId, snapshot.generation, request.token, answer);
      if (mounted.current && current()) { setValues({}); setState('sent'); }
    } catch (failure) {
      if (presentation.codexAnswerPreviews?.delete(key)) presentation.onPromptSettled?.();
      if (mounted.current && current()) {
        const secrets = request.kind === 'questions' ? answers.filter(answer => request.questions.some(question => question.id === answer.id && question.secret)).map(answer => answer.value).filter(Boolean) : [];
        setState('failed'); setError(secrets.reduce((message, secret) => message.split(secret).join('••••'), errorText(failure)));
      }
    } finally { sending.current = false; }
  };
  const child = request.threadId !== snapshot.projection.threadId;
  const asking = request.kind === 'questions';
  // Codex consumes an answer as a tool response, not a user entry. Its request owns the preview lifetime.
  if (asking && preview !== undefined) {
    return <SubmittedRows rows={[child ? `${t('codex.requestChild')} · ${preview}` : preview]} />;
  }
  return <section className={asking ? 'codex-native__question-request' : 'native-agent__dialog codex-native__request'} aria-label={t(requestTitles[request.kind])} data-request-token={request.token}>
    {!asking && <strong>{request.kind === 'mcp' ? 'MCP · ' : ''}{t(requestTitles[request.kind])}</strong>}
    {child && <span className="codex-native__source">{t('codex.requestChild')} · {request.threadId}</span>}
    <details className="codex-native__identity">
      <summary>{t('codex.requestDetails')}</summary>
      <span>{t(child ? 'codex.requestChild' : 'codex.requestParent')}</span>
      <span>{t('codex.requestIdentity').replace('{token}', request.token)}</span>
      <span>{t('codex.requestThread').replace('{thread}', request.threadId)}</span>
      <span>{t('codex.requestTurn').replace('{turn}', request.turnId)}</span>
      {request.kind !== 'questions' && request.summary && <pre>{request.detail}</pre>}
    </details>
    {asking ? <NativeQuestions t={t} view={view} change={patch => setView(old => ({ ...old, ...patch }))} positionLog={positionLog}
      tabs={request.questions.map((q, i) => ({ id: q.id, label: q.header, prompt: q.question, answered: !!answers[i].value.trim() }))}
      disabled={disabled} sendLabel={t('codex.sendAnswers')} send={() => void respond({ answers })}>
      {() => request.questions.map(question => <Question key={question.id} question={question} single={request.questions.length === 1} active={view.active === question.id}
        value={values[question.id]} disabled={disabled} select={value => setValues(old => ({ ...old, [question.id]: value }))}
        canDrop={() => !view.collapsed && view.active === question.id && !disabled && !sending.current && current()} />)}
    </NativeQuestions> : <>
      {request.reason && <div><strong>{t('codex.requestReason')}</strong><pre>{request.reason}</pre></div>}
      <pre>{request.summary ?? request.detail}</pre>
      {!request.canAllow && <p>{t('codex.allowUnavailable')}</p>}
      <NativeDialogActions>
        <button type="button" disabled={disabled} onClick={() => void respond({ decision: 'decline' })}>{t('codex.decline')}</button>
        <button type="button" disabled={disabled || !request.canAllow} onClick={() => void respond({ decision: 'allow' })}>{t(request.kind === 'permissions' ? 'codex.allowTurn' : 'codex.allow')}</button>
      </NativeDialogActions>
    </>}
    {state === 'pending' && <p role="status">{t('codex.responsePending')}</p>}
    {state === 'sent' && <p role="status">{t('codex.responseSent')}</p>}
    {state === 'failed' && <p role="alert">{t('codex.responseFailed').replace('{error}', error)}</p>}
  </section>;
}

export function CodexRequests(props: RequestProps) {
  const t = useBuiltinT();
  const latest = useRef(props); latest.current = props;
  // Main owns arrival order and removal. A blocking request can interrupt the oldest
  // optional question; keep its keyed draft until main withdraws it or the pane hides.
  const { requests } = props.snapshot.projection;
  const previews = piPresentation(props.snapshot.surfaceId).codexAnswerPreviews;
  if (previews?.size) {
    const live = new Set(requests.map(request => requestKey(props.snapshot, request)));
    for (const key of previews.keys()) if (!live.has(key)) previews.delete(key);
  }
  const head = requests[0];
  const active = requests.find(blocksCodexTurn) ?? head;
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Never inherit a previous approval's scroll offset and skip the next request's identity.
    if (slot.current) slot.current.scrollTop = 0;
  }, [active?.token]);
  if (!props.visible || !active) return null;
  const card = (request: CodexRequest) => {
    const key = requestKey(props.snapshot, request);
    return <RequestCard {...props} request={request} key={key} suspended={request !== active} current={() => {
      const now = latest.current;
      return now.visible && now.bridge === props.bridge && now.snapshot.phase === 'live'
        && now.snapshot.projection.requests.some(candidate => requestKey(now.snapshot, candidate) === key);
    }} />;
  };
  return <div className="native-agent__request-slot codex-native__requests" ref={slot} data-question-slot={active.kind === 'questions' || undefined} aria-label={t('codex.requests').replace('{count}', String(requests.length))}>
    {head !== active && card(head)}
    {card(active)}
  </div>;
}

type Selection = { model?: string; effort?: string };
type SessionControlsProps = CodexControlProps & { stopSlot: HTMLElement | null; noticeSlot?: HTMLElement | null; onPending: (pending: boolean) => void };
function Controls(props: SessionControlsProps) {
  const { snapshot, bridge, visible } = props;
  const p = snapshot.projection;
  const t = useBuiltinT();
  const latest = useRef(props); latest.current = props;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const locked = useRef(false);
  const canChange = visible && snapshot.phase === 'live' && !p.turnId && !p.requests.length;
  const current = () => mounted.current && latest.current.bridge === bridge && scope(latest.current.snapshot) === scope(snapshot);
  const mutable = () => {
    const now = latest.current;
    return current() && now.visible && now.snapshot.phase === 'live' && !now.snapshot.projection.turnId && !now.snapshot.projection.requests.length;
  };
  const controls = useNativePicker<CodexModel, Selection>(current, error => setFailure(errorText(error)));
  const { picker, models, loading, close } = controls;
  useSessionPending(pending || loading, props.onPending);
  useEffect(() => { close(); }, [visible, p.model, p.effort, canChange, close]);
  const mutate = async (action: () => Promise<void>, abort = false) => {
    if (locked.current || (abort ? !current() || !latest.current.visible || latest.current.snapshot.phase !== 'live' || latest.current.snapshot.projection.turnId !== p.turnId : !mutable())) return;
    locked.current = true; setPending(true); setFailure(''); close();
    try { await action(); }
    catch (error) { if (current()) setFailure(errorText(error)); }
    finally { if (current()) { locked.current = false; setPending(false); } }
  };
  const open = (kind: 'model' | 'effort', owner: HTMLElement) => {
    if (!mutable() || locked.current) return;
    setFailure('');
    void controls.open(kind, owner, { model: p.model, effort: p.effort }, async () => {
      const available = await bridge.models(snapshot.surfaceId, snapshot.generation);
      return mutable() ? available : undefined;
    });
  };
  const select = (action: () => Promise<void>) => {
    if (!picker || picker.context.model !== latest.current.snapshot.projection.model || picker.context.effort !== latest.current.snapshot.projection.effort) { close(); return; }
    controls.select(() => { void mutate(action); });
  };
  const status = snapshot.phase !== 'live' ? t(`codex.phase.${snapshot.phase}`) : undefined;
  const currentModel = models.find(model => model.id === p.model);
  const usage = p.usage;
  const feedback = <>
    {p.notice && <div className="native-agent__notice" role="status">{p.notice}</div>}
    {snapshot.error && <div className="native-agent__notice" role="alert">{snapshot.error}</div>}
    {failure && <div className="native-agent__notice" role="alert">{t('codex.actionFailed').replace('{error}', failure)}</div>}
  </>;
  const statuses = <>
    {status && <span>{status}</span>}
    {pending && <span>{t('codex.actionPending')}</span>}
    {p.limits?.map((limit, index) => numeric(limit.usedPercent) && <span key={index} title={[
      t('codex.rateLimit').replace('{name}', limit.name).replace('{percent}', String(limit.usedPercent)),
      numeric(limit.windowMinutes) ? t('codex.rateWindow').replace('{minutes}', String(limit.windowMinutes)) : '',
      numeric(limit.resetsAt) ? t('codex.rateReset').replace('{time}', new Date(limit.resetsAt * 1000).toLocaleString()) : '',
    ].filter(Boolean).join('\n')}>{t('codex.rateLimit').replace('{name}', limit.name).replace('{percent}', String(limit.usedPercent))}</span>)}
  </>;
  return <div className="codex-native__controls" hidden={!visible} inert={!visible}>
    <NativeFooter target={snapshot.target} live={snapshot.phase === 'live'} statuses={statuses}
      tokens={usage?.tokens} contextWindow={usage?.contextWindow}>
      <NativePickerButton kind="model" active={picker?.kind} open={open} aria-label={t('codex.selectModel')} title={p.model ?? t('codex.model')} disabled={!canChange || pending}>{p.model ?? t('codex.model')}</NativePickerButton>
      <NativePickerButton kind="effort" active={picker?.kind} open={open} aria-label={t('codex.selectEffort')} title={p.effort ? effortText(p.effort, t) : t('codex.effort')} disabled={!canChange || pending || !p.model}>{p.effort ? effortText(p.effort, t) : t('codex.effort')}</NativePickerButton>
    </NativeFooter>
    {visible && snapshot.phase === 'live' && p.turnId && <NativeStop slot={props.stopSlot} label={t('codex.stop')} disabled={pending} onClick={() => {
      props.beforeStop?.(); void mutate(() => bridge.abort(snapshot.surfaceId, snapshot.generation, p.turnId!), true);
    }} />}
    {!!p.plan?.length && <details className="codex-native__plan"><summary>{t('codex.plan').replace('{count}', String(p.plan.length))}</summary><ol>{p.plan.map((step, index) => <li key={index}><span>{step.step}</span><small>{step.status === 'inProgress' ? t('codex.plan.in_progress') : step.status === 'completed' ? t('codex.plan.completed') : t('codex.plan.pending')}</small></li>)}</ol></details>}
    {props.noticeSlot ? createPortal(feedback, props.noticeSlot) : feedback}
    {picker && visible && canChange && <NativePopup anchor={picker} above close={close} role={picker.kind === 'effort' ? 'listbox' : 'dialog'} label={t(picker.kind === 'model' ? 'codex.selectModel' : 'codex.selectEffort')}>
      {picker.kind === 'model' ? <NativeModelPicker agent="codex" bridge={bridge} t={t} models={models} loading={loading || pending}
        current={model => model.id === p.model} select={(model, remembered) => {
          if (model.id === p.model) { close(); return; }
          const effort = [remembered, p.effort].find((level): level is string => !!level && model.efforts.includes(level));
          select(() => bridge.configure(snapshot.surfaceId, snapshot.generation, model.id, effort ?? model.defaultEffort));
        }} /> : <NativeEffortOptions t={t} levels={currentModel?.efforts} active={p.effort} loading={loading} pending={pending}
        select={effort => select(() => bridge.configure(snapshot.surfaceId, snapshot.generation, p.model!, effort))} />}
    </NativePopup>}
  </div>;
}

export function CodexControls(props: SessionControlsProps) {
  return <Controls key={scope(props.snapshot)} {...props} />;
}
