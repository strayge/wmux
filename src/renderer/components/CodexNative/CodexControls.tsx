/** Codex-only, transient controls. Main remains authoritative for requests and CLI configuration. */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { blocksCodexTurn } from '../../../shared/codex-native-state';
import type { CodexAnswer, CodexBridge, CodexModel, CodexQuestion, CodexRequest, CodexSnapshot, CodexThread } from '../../../shared/codex-native-state';
import { useBuiltinT, type TranslationKey } from '../../i18n';
import PiPopup from '../PiNative/PiPopup';
import NativeModelPicker from '../NativeAgent/NativeModelPicker';
import NativeAnswerField from '../NativeAgent/NativeAnswerField';
import NativeQuestions, { QuestionOption, type QuestionView } from '../NativeAgent/NativeQuestions';
import NativeFooter, { NativeStop, numeric } from '../NativeAgent/NativeFooter';
import '../../styles/pi-native.css';
import '../../styles/codex-native.css';

export interface CodexControlProps { snapshot: CodexSnapshot; bridge: CodexBridge; visible: boolean; beforeStop?: () => void; blockSwitch?: boolean }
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
  useLayoutEffect(() => {
    if (custom && question.options.length) other.current?.querySelector<HTMLElement>('[data-custom-text]')?.focus();
  }, [custom, question.options.length]);
  return <section className="pi-questions__question" aria-label={question.header} hidden={!active}>
    {single && <strong>{question.header}</strong>}
    <div className="pi-questions__prompt" role="heading" aria-level={3}>{question.question}</div>
    <fieldset className="pi-questions__options" disabled={disabled} aria-label={question.question}>
      {question.options.map((option, index) => <QuestionOption key={index} index={index} name={name}
        checked={value?.option === index} select={() => select({ option: index })} label={option.label} description={option.description} />)}
    </fieldset>
    {(question.other || !question.options.length) && <div ref={other} className={`pi-questions__option pi-questions__custom${custom ? ' is-selected' : ''}`} data-option-index={question.options.length}>
      {!!question.options.length && <div className="pi-questions__bar"><label>
        <input type="radio" name={name} disabled={disabled} checked={custom} onChange={() => select({ option: -1 })} />{t('codex.otherAnswer')}
      </label></div>}
      {custom && <NativeAnswerField t={t} data-custom-text disabled={disabled} type={question.secret ? 'password' : 'text'} aria-label={question.secret ? t('codex.secretAnswer') : t('codex.answer')}
        value={value?.text ?? ''} autoComplete="off" spellCheck={!question.secret} canDrop={canDrop} onValue={text => select({ option: -1, text })}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); } }} />}
    </div>}
  </section>;
}

function RequestCard({ snapshot, bridge, request, current, quiet, positionLog }: RequestProps & { request: CodexRequest; current: () => boolean }) {
  const t = useBuiltinT();
  const [values, setValues] = useState<Record<string, Choice>>({});
  const [view, setView] = useState<QuestionView>(() => ({ active: request.kind === 'questions' ? request.questions[0]?.id : undefined, collapsed: !!quiet }));
  const [state, setState] = useState<'idle' | 'pending' | 'sent' | 'failed'>('idle');
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const sending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const disabled = snapshot.phase !== 'live' || state === 'pending' || state === 'sent';
  const answers = request.kind === 'questions' ? request.questions.map(question => {
    const value = values[question.id];
    const option = value?.option;
    return { id: question.id, value: option !== undefined && option >= 0 ? question.options[option]?.label ?? '' : value?.text ?? '' };
  }) : [];
  const respond = async (answer: CodexAnswer) => {
    if (sending.current || disabled || !current()) return;
    sending.current = true; setState('pending'); setError('');
    try {
      await bridge.respond(snapshot.surfaceId, snapshot.generation, request.token, answer);
      if (mounted.current && current()) { setValues({}); setState('sent'); }
    } catch (failure) {
      if (mounted.current && current()) {
        const secrets = request.kind === 'questions' ? answers.filter(answer => request.questions.some(question => question.id === answer.id && question.secret)).map(answer => answer.value).filter(Boolean) : [];
        setState('failed'); setError(secrets.reduce((message, secret) => message.split(secret).join('••••'), errorText(failure)));
      }
    } finally { sending.current = false; }
  };
  const child = request.threadId !== snapshot.projection.threadId;
  const asking = request.kind === 'questions';
  return <section className={asking ? 'codex-native__question-request' : 'pi-native__dialog codex-native__request'} data-question-slot={asking || undefined}
    aria-label={t(requestTitles[request.kind])} data-request-token={request.token}>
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
      tabs={request.questions.map((q, i) => ({ id: q.id, label: q.header, prompt: q.question, answered: state === 'sent' || !!answers[i].value.trim() }))}
      disabled={disabled} sendLabel={t('codex.sendAnswers')} send={() => void respond({ answers })}>
      {() => request.questions.map(question => <Question key={question.id} question={question} single={request.questions.length === 1} active={view.active === question.id}
        value={values[question.id]} disabled={disabled} select={value => setValues(old => ({ ...old, [question.id]: value }))}
        canDrop={() => !view.collapsed && view.active === question.id && !disabled && !sending.current && current()} />)}
    </NativeQuestions> : <>
      {request.reason && <div><strong>{t('codex.requestReason')}</strong><pre>{request.reason}</pre></div>}
      <pre>{request.summary ?? request.detail}</pre>
      {!request.canAllow && <p>{t('codex.allowUnavailable')}</p>}
      <div className="pi-native__dialog-actions codex-native__request-actions">
        <button type="button" disabled={disabled} onClick={() => void respond({ decision: 'decline' })}>{t('codex.decline')}</button>
        <button type="button" disabled={disabled || !request.canAllow} onClick={() => void respond({ decision: 'allow' })}>{t(request.kind === 'permissions' ? 'codex.allowTurn' : 'codex.allow')}</button>
      </div>
    </>}
    {state === 'pending' && <p role="status">{t('codex.responsePending')}</p>}
    {state === 'sent' && <p role="status">{t('codex.responseSent')}</p>}
    {state === 'failed' && <p role="alert">{t('codex.responseFailed').replace('{error}', error)}</p>}
  </section>;
}

export function CodexRequests(props: RequestProps) {
  const t = useBuiltinT();
  const latest = useRef(props); latest.current = props;
  // Hiding/unmounting discards answers, including secrets; never write them to a store or session.
  if (!props.visible || !props.snapshot.projection.requests.length) return null;
  // Main publishes outstanding requests in arrival order and removes answered or withdrawn
  // requests. Mount only the head so queued questions have no draft, focus or drop target.
  const { requests } = props.snapshot.projection;
  const question = requests.find(request => request.kind === 'questions');
  const approvals = requests.filter(request => request.kind !== 'questions');
  const card = (request: CodexRequest) => {
    const key = requestKey(props.snapshot, request);
    return <RequestCard {...props} request={request} key={key} current={() => {
      const now = latest.current;
      return now.visible && now.bridge === props.bridge && now.snapshot.phase === 'live'
        && now.snapshot.projection.requests.some(candidate => requestKey(now.snapshot, candidate) === key);
    }} />;
  };
  return <div className="codex-native__requests" aria-label={t('codex.requests').replace('{count}', String(requests.length))}>
    {question && card(question)}
    {!!approvals.length && <div className="codex-native__approvals">{approvals.map(card)}</div>}
  </div>;
}

type Picker = { kind: 'model' | 'effort' | 'threads'; x: number; y: number; owner: HTMLElement; model?: string; effort?: string };
type SessionControlsProps = CodexControlProps & { stopSlot: HTMLElement | null };
function Controls(props: SessionControlsProps) {
  const { snapshot, bridge, visible } = props;
  const p = snapshot.projection;
  const t = useBuiltinT();
  const latest = useRef(props); latest.current = props;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [picker, setPicker] = useState<Picker>();
  const [models, setModels] = useState<CodexModel[]>([]);
  const [threads, setThreads] = useState<CodexThread[]>([]);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const locked = useRef(false);
  const loadId = useRef(0);
  const canChange = visible && snapshot.phase === 'live' && !p.turnId && !p.requests.length;
  const close = useCallback(() => { loadId.current++; setPicker(undefined); setLoading(false); }, []);
  useEffect(() => { close(); }, [visible, p.model, p.effort, canChange, close]);
  const current = () => mounted.current && latest.current.bridge === bridge && scope(latest.current.snapshot) === scope(snapshot);
  const mutable = () => {
    const now = latest.current;
    return current() && now.visible && now.snapshot.phase === 'live' && !now.snapshot.projection.turnId && !now.snapshot.projection.requests.length;
  };
  const mutate = async (action: () => Promise<void>, abort = false) => {
    if (locked.current || (abort ? !current() || !latest.current.visible || latest.current.snapshot.phase !== 'live' || latest.current.snapshot.projection.turnId !== p.turnId : !mutable())) return;
    locked.current = true; setPending(true); setFailure(''); close();
    try { await action(); }
    catch (error) { if (current()) setFailure(errorText(error)); }
    finally { if (current()) { locked.current = false; setPending(false); } }
  };
  const open = async (kind: Picker['kind'], owner: HTMLElement) => {
    if (!mutable() || locked.current) return;
    const rect = owner.getBoundingClientRect();
    const next = { kind, owner, x: rect.right - (kind === 'model' ? 360 : 240), y: rect.top - 4, model: p.model, effort: p.effort };
    setPicker(next); setFilter(''); setModels([]); setThreads([]); setFailure(''); setLoading(true);
    const request = ++loadId.current;
    try {
      if (kind === 'threads') {
        const available = await bridge.threads(snapshot.surfaceId, snapshot.generation);
        if (current() && request === loadId.current && mutable()) setThreads(available);
      } else {
        const available = await bridge.models(snapshot.surfaceId, snapshot.generation);
        if (current() && request === loadId.current && mutable()) setModels(available);
      }
    } catch (error) { if (current() && request === loadId.current) setFailure(errorText(error)); }
    finally { if (current() && request === loadId.current) setLoading(false); }
  };
  const select = (action: () => Promise<void>) => {
    if (!picker || picker.model !== latest.current.snapshot.projection.model || picker.effort !== latest.current.snapshot.projection.effort) { close(); return; }
    const owner = picker.owner;
    void mutate(action);
    if (owner.isConnected && visible) owner.focus({ preventScroll: true });
  };
  const status = snapshot.phase !== 'live' ? t(`codex.phase.${snapshot.phase}`) : p.requests.some(blocksCodexTurn) ? t('codex.waiting') : undefined;
  const threadOptions = threads.filter(thread => `${thread.title} ${thread.id}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const currentModel = models.find(model => model.id === p.model);
  const usage = p.usage;
  const percent = usage && numeric(usage.tokens) && numeric(usage.contextWindow) && usage.contextWindow > 0 ? usage.tokens / usage.contextWindow * 100 : undefined;
  const contextLabel = percent !== undefined && usage ? t('codex.contextUsage').replace('{used}', usage.tokens.toLocaleString()).replace('{total}', usage.contextWindow!.toLocaleString()).replace('{percent}', percent.toFixed(1)) : usage && numeric(usage.tokens) ? t('codex.tokens').replace('{count}', usage.tokens.toLocaleString()) : '';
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
      tokens={usage?.tokens} percent={percent} contextLabel={contextLabel || undefined}>
      <button type="button" className="pi-native__model" aria-label={t('codex.selectModel')} title={p.model ?? t('codex.model')} aria-haspopup="dialog" aria-expanded={picker?.kind === 'model'} disabled={!canChange || pending} onClick={event => void open('model', event.currentTarget)}>{p.model ?? t('codex.model')}</button>
      <button type="button" className="pi-native__effort" aria-label={t('codex.selectEffort')} title={p.effort ?? t('codex.effort')} aria-haspopup="listbox" aria-expanded={picker?.kind === 'effort'} disabled={!canChange || pending || !p.model} onClick={event => void open('effort', event.currentTarget)}>{p.effort ?? t('codex.effort')}</button>
      <button type="button" aria-label={t('codex.sessionActions')} title={t('codex.sessionActions')} aria-haspopup="dialog" aria-expanded={picker?.kind === 'threads'} disabled={!canChange || pending || props.blockSwitch} onClick={event => void open('threads', event.currentTarget)}>⋯</button>
    </NativeFooter>
    {visible && snapshot.phase === 'live' && p.turnId && <NativeStop slot={props.stopSlot} label={t('codex.stop')} disabled={pending} onClick={() => {
      props.beforeStop?.(); void mutate(() => bridge.abort(snapshot.surfaceId, snapshot.generation, p.turnId!), true);
    }} />}
    {!!p.plan?.length && <details className="codex-native__plan"><summary>{t('codex.plan').replace('{count}', String(p.plan.length))}</summary><ol>{p.plan.map((step, index) => <li key={index}><span>{step.step}</span><small>{step.status === 'inProgress' ? t('codex.plan.in_progress') : step.status === 'completed' ? t('codex.plan.completed') : t('codex.plan.pending')}</small></li>)}</ol></details>}
    {p.notice && <div className="codex-native__feedback" role="status">{p.notice}</div>}
    {snapshot.error && <div className="codex-native__feedback" role="alert">{snapshot.error}</div>}
    {failure && <div className="codex-native__feedback" role="alert">{t('codex.actionFailed').replace('{error}', failure)}</div>}
    {picker && visible && canChange && <PiPopup anchor={picker} above close={close} role={picker.kind === 'effort' ? 'listbox' : 'dialog'} label={t(picker.kind === 'model' ? 'codex.selectModel' : picker.kind === 'effort' ? 'codex.selectEffort' : 'codex.sessionActions')}>
      {picker.kind === 'model' ? <NativeModelPicker agent="codex" bridge={bridge} t={t} models={models} loading={loading || pending}
        current={model => model.id === p.model} select={(model, remembered) => {
          if (model.id === p.model) { close(); return; }
          const effort = [remembered, p.effort].find((level): level is string => !!level && model.efforts.includes(level));
          select(() => bridge.configure(snapshot.surfaceId, snapshot.generation, model.id, effort ?? model.defaultEffort));
        }} /> : picker.kind === 'threads' ? <>
        <button type="button" disabled={pending} onClick={() => select(() => bridge.switchThread(snapshot.surfaceId, snapshot.generation, 'new'))}>{t('codex.newThread')}</button>
        <button type="button" disabled={pending || !snapshot.sessionId || snapshot.sessionId !== p.threadId} onClick={() => select(() => bridge.switchThread(snapshot.surfaceId, snapshot.generation, 'fork', p.threadId))}>{t('codex.forkThread')}</button>
        <strong className="codex-native__picker-heading">{t('codex.recentThreads')}</strong>
        <input type="search" aria-label={t('codex.filterThreads')} placeholder={t('codex.filterThreads')} value={filter} onChange={event => setFilter(event.target.value)} />
        <div className="pi-native__model-options" role="listbox" aria-label={t('codex.recentThreads')}>
          {threadOptions.map(thread => <button type="button" role="option" key={thread.id} aria-selected={p.threadId === thread.id} disabled={pending || loading || p.threadId === thread.id} title={`${thread.id}\n${new Date(thread.updatedAt).toLocaleString()}`} onClick={() => select(() => bridge.switchThread(snapshot.surfaceId, snapshot.generation, 'resume', thread.id))}>{thread.title || thread.id}{p.threadId === thread.id ? ` · ${t('codex.currentThread')}` : ''}</button>)}
        </div>
        {!loading && !threadOptions.length && <span>{t(threads.length ? 'codex.noMatchingThreads' : 'codex.noThreads')}</span>}
      </> : <div className="pi-native__model-options" aria-label={t('codex.selectEffort')}>
        {currentModel?.efforts.slice().reverse().map(effort => <button type="button" role="option" key={effort} aria-selected={p.effort === effort} disabled={pending || loading} onClick={() => select(() => bridge.configure(snapshot.surfaceId, snapshot.generation, p.model!, effort))}>{effort}</button>)}
        {!loading && !currentModel?.efforts.length && <span>{t('codex.noEfforts')}</span>}
      </div>}
      {loading && picker.kind !== 'model' && <span role="status">{t('codex.loading')}</span>}
    </PiPopup>}
  </div>;
}

export function CodexControls(props: SessionControlsProps) {
  return <Controls key={scope(props.snapshot)} {...props} />;
}
