/** Only the visible selection requests a snapshot; child text is never parsed as parent events. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PiChildTranscript } from '../../../shared/pi-native-state';
import type { CodexSubagent } from '../../../shared/codex-native-state';
import type { NativeSubagent } from '../../../shared/native-subagents';
import type { NativeContext } from '../../../shared/native-agent';
import type { NativeConnection } from './native-context';
import type { PiChildAction, PiSubagent } from '../../../shared/pi-native-subagents';
import { positionLog, rememberLog, type PiPresentation } from '../../utils/pi-native-presentation';
import { Entry, rawPiText } from './NativeEntry';
import { toolExecutionsFor } from './native-tool-executions';
import { renderNativeMarkdown } from './native-markdown';
import { useT, type Translator } from '../../i18n';

type State = NonNullable<PiPresentation['subagents']>;
const statusIcon = { active: '●', accepted: '○', completed: '✓', failed: '✕', stopped: '■', unknown: '?' };
function subagentStatus(agent: NativeSubagent, t: Translator): string {
  return t(`pi.subagents.status.${agent.status}`);
}
type ChildView = { surface: string; context?: NativeContext; connection: NativeConnection; visible: boolean };

/** A Codex inspection token is never a substitute for its one-shot action token. */
export function ChildActions({ agent, connection, surface, context }: {
  agent: PiSubagent | CodexSubagent; connection: NativeConnection; surface: string; context: NativeContext;
}) {
  const token = connection.provider === 'codex' ? 'actionToken' in agent && agent.actionToken
    : 'provider' in agent && agent.provider === 'gotgenes' && agent.token;
  const actions = token ? agent.actions : undefined;
  const t = useT();
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState<'pending' | 'rejected' | 'uncertain' | 'steered' | 'stopping' | 'resuming'>();
  useEffect(() => {
    if (notice !== 'steered' && notice !== 'stopping' && notice !== 'resuming') return;
    const timer = setTimeout(() => setNotice(current => current === notice ? undefined : current), 3500);
    return () => clearTimeout(timer);
  }, [notice]);
  const pending = notice === 'pending';
  const perform = async (op: PiChildAction) => {
    if (pending || !token || !actions?.some(action => action === op)) return;
    setNotice('pending');
    try {
      const accepted = op === 'resume'
        ? connection.provider === 'pi' && await connection.bridge.childAction(surface, context, token, op, message)
        : await connection.bridge.childAction(surface, context, token, op, op === 'stop' ? undefined : message);
      if (!accepted) { setNotice('rejected'); return; }
      if (op !== 'stop') setMessage('');
      setNotice(op === 'stop' ? 'stopping' : op === 'resume' ? 'resuming' : 'steered');
    } catch { setNotice('uncertain'); }
  };
  if (!actions?.length && !notice) return <div>{t('pi.readOnlyDetails')}</div>;
  return <div className="pi-native__child-actions">
    {actions?.some(op => op !== 'stop') && <textarea rows={2} maxLength={16384} disabled={pending}
      aria-label={t('pi.subagents.message')} placeholder={t('pi.subagents.message')} value={message} onChange={e => setMessage(e.target.value)} />}
    {actions?.map(op => <button key={op} disabled={pending || op !== 'stop' && !message.trim()} onClick={() => void perform(op)}>{t(`pi.subagents.${op}`)}</button>)}
    {notice && <span role="status">{t(`pi.subagents.${notice}`)}</span>}
  </div>;
}

function useChildTranscript({ connection: { bridge }, context, surface, visible }: ChildView, token?: string, status?: NativeSubagent['status']) {
  const [snapshot, setSnapshot] = useState<PiChildTranscript>();
  const [failed, setFailed] = useState(false);
  // Images and refreshes share one private input. Skip queued reads when their row leaves the viewport.
  const tail = useRef(Promise.resolve());
  const inspect = useCallback((signal: AbortSignal, imageId?: string) => {
    const next = tail.current.then(() => {
      if (signal.aborted || !context || !token) throw new Error('Child unavailable');
      return imageId ? bridge.inspectChild(surface, context, token, imageId) : bridge.inspectChild(surface, context, token);
    });
    tail.current = next.then(() => {}, () => {});
    return next;
  }, [bridge, surface, context?.generation, context?.conversation, context?.turnId, token]);
  const loadImage = useCallback(async (id: string, signal: AbortSignal) => {
    const url = await inspect(signal, id);
    if (typeof url !== 'string' || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(url)) throw new Error('Child image unavailable');
    return url;
  }, [inspect]);
  useEffect(() => {
    if (!visible || !token) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>, retries = 4;
    const refresh = async () => {
      try {
        const snapshot = await inspect(signal);
        if (!signal.aborted) {
          setSnapshot(previous => JSON.stringify(previous) === JSON.stringify(snapshot) ? previous : snapshot);
          setFailed(false);
        }
      } catch {
        if (signal.aborted) return;
        setFailed(true);
        // A previous selection may still own the channel, or the final turn may not be flushed.
        if (retries-- > 0) { timer = setTimeout(refresh, 1500); return; }
      }
      if (!signal.aborted && (status === 'active' || status === 'accepted')) timer = setTimeout(refresh, 1500);
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [visible, token, status, inspect]);
  return { snapshot, failed, loadImage };
}

export function NativeSubagentDetails(props: ChildView & { agent?: PiSubagent | CodexSubagent; state: State }) {
  const { agent, state, visible, context } = props;
  const t = useT();
  const body = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const token = agent?.inspect && context ? agent.token : undefined;
  const { snapshot, failed, loadImage } = useChildTranscript(props, token, agent?.status);
  const entries = token && Array.isArray(snapshot) ? snapshot : undefined;
  // Codex projects tools directly as result rows, never assistant toolCall blocks.
  const executions = toolExecutionsFor(props.connection.provider === 'pi' ? entries : undefined);
  // The token survives late correlation with the parent's tool call, unlike the row ID.
  const key = agent?.token ?? state.selected!;
  const view = useMemo(() => {
    const saved = state.scroll.get(key) ?? { follow: !!token, top: 0, expanded: new Set<string>(), limit: 8192 };
    state.scroll.set(key, saved);
    return saved;
  }, [state, key, token]);
  const [, refreshView] = useState(0);
  const previousHeight = useRef(0);
  const position = () => {
    const el = body.current;
    if (!el) return;
    positionLog(el, view);
    if (view.follow) view.top = el.scrollTop;
  };
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !visible || token && snapshot === undefined) return;
    if (previousHeight.current) {
      el.scrollTop += el.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
      view.top = el.scrollTop;
    }
    position();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(position);
    observer.observe(el);
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [view, visible, token, snapshot, view.limit]);
  const prompt = agent?.prompt, result = agent?.result;
  const promptHtml = useMemo(() => prompt && !entries?.some(e => e.message.role === 'user' && rawPiText(e, t) === prompt)
    ? renderNativeMarkdown(prompt, false) : '', [prompt, entries, t]);
  const last = entries?.at(-1);
  const resultHtml = useMemo(() => result && !(last?.message.role === 'assistant' && rawPiText(last, t) === result)
    ? renderNativeMarkdown(result, true) : '', [result, last, t]);
  const scrolled = (el: HTMLDivElement) => {
    if (!visible) return;
    if (!token) { view.top = el.scrollTop; return; }
    if (snapshot === undefined || !el.clientHeight) return;
    // A pending scroll can arrive after images resize the log, with a pixel of rounding.
    if (view.follow && Math.abs(el.scrollTop - view.top) <= 1) return;
    const following = view.follow;
    rememberLog(el, view);
    if (view.follow !== following) refreshView(n => n + 1);
  };
  const metadata = agent && [
    agent.model,
    'thinkingLevel' in agent && agent.thinkingLevel && `${t('pi.thinking')}: ${t(`pi.thinking.${agent.thinkingLevel}`)}`,
    agent.tokens,
    agent.toolUses !== undefined && t('pi.subagents.toolUses').replace('{count}', String(agent.toolUses)),
    agent.durationMs !== undefined && t('pi.subagents.duration').replace('{ms}', String(agent.durationMs)),
  ].filter(Boolean).join(' · ');
  const header = <div className="pi-native__markdown">
    <h3 tabIndex={0}>{t('pi.subagents.detailsTitle').replace('{name}', () => agent?.name ?? t('pi.subagents.fallbackName'))}</h3>
    {!agent?.token && <p>{t('pi.subagents.readOnly')}</p>}
    {!agent ? <p>{t('pi.subagents.unavailable')}</p> : <>
      <p><strong>{subagentStatus(agent, t)}</strong>{agent.status === 'accepted' && !agent.token ? t('pi.subagents.liveUnavailable') : agent.status === 'unknown' ? t('pi.subagents.historical') : ''}</p>
      {agent.description && <p>{agent.description}</p>}
      {promptHtml && <><h4 tabIndex={0}>{t('pi.subagents.task')}</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: promptHtml }} /></>}
      {(agent.activity || agent.turnLimit) && <><h4 tabIndex={0}>{t('pi.subagents.progress')}</h4>{agent.activity && <p>{agent.activity}</p>}{agent.turnLimit && <p>{t('pi.subagents.turnLimit')}</p>}</>}
      {metadata && <><h4 tabIndex={0}>{t('pi.subagents.metadata')}</h4><p>{metadata}</p></>}
    </>}
  </div>;
  return <>
    <div ref={body} className="pi-native__log pi-native__child" tabIndex={0} aria-label={t('pi.subagents.detailsLabel')} onScroll={e => scrolled(e.currentTarget)}><div ref={content}>
      {header}
      {token && <section className="pi-native__transcript">
        <h4>{t('pi.subagents.transcript')}</h4>
        {failed ? <p role="status">{t('pi.subagents.delayed')}</p> : !snapshot && <p>{t('pi.subagents.loading')}</p>}
        {entries?.map(entry => <Entry key={entry.id} entry={entry} state={view} visible={visible} executions={executions} provider={props.connection.provider} readOnly loadImage={props.connection.provider === 'codex' ? undefined : loadImage} />)}
        {typeof snapshot === 'string' && <>
          {snapshot.length > view.limit && <button onClick={() => {
            previousHeight.current = body.current?.scrollHeight ?? 0;
            view.follow = false;
            view.limit += 8192;
            refreshView(n => n + 1);
          }}>{t('pi.subagents.earlier')}</button>}
          <pre>{snapshot.slice(-view.limit)}</pre>
        </>}
      </section>}
      {agent?.error && <p role="status">{agent.error}</p>}
      {resultHtml && <div className="pi-native__markdown"><h4 tabIndex={0}>{t('pi.subagents.result')}</h4><div dangerouslySetInnerHTML={{ __html: resultHtml }} /></div>}
      {agent?.truncated && <p>{t('pi.subagents.truncated')}</p>}
    </div></div>
    {token && snapshot && !view.follow && <div className="pi-native__latest-anchor">
      <button className="pi-native__latest" onClick={() => {
        view.follow = true;
        position();
        refreshView(n => n + 1);
      }}>{t('pi.jumpLatest')}</button>
    </div>}
  </>;
}
function elapsed(agent: NativeSubagent, now: number) {
  const running = agent.status === 'active' || agent.status === 'accepted';
  const end = running ? now : agent.finishedAt;
  const measured = agent.startedAt !== undefined && end !== undefined ? end - agent.startedAt : undefined;
  const ms = running ? measured : agent.durationMs ?? measured;
  if (ms === undefined) return;
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export default function NativeSubagents({ agents, state, visible, refresh, navigate }: {
  agents: NativeSubagent[]; state: State; visible: boolean; refresh: () => void; navigate: (id?: string) => void;
}) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = state.listTop; }, [state, state.expanded]);
  const ordered: NativeSubagent[] = state.selected ? state.order.map(id => agents.find(a => a.id === id) ?? { id, name: t('pi.subagents.fallbackName'), status: 'unknown' }) : agents;
  const latest = agents.reduce((max, a) => Math.max(max, a.group ?? 0), 0);
  const group = agents.filter(a => (a.group ?? 0) === latest);
  const completed = group.filter(a => a.status === 'completed').length;
  const failed = group.filter(a => a.status === 'failed').length;
  const progress = `${t('pi.subagents.title')} · ${completed}/${group.length} ${t('pi.subagents.status.completed').toLowerCase()}`
    + (failed ? ` · ${failed} ${t('pi.subagents.status.failed').toLowerCase()}` : '');
  const [, tick] = useState(0);
  const now = Date.now();
  const current: NativeSubagent[] = [], archived: NativeSubagent[] = [];
  // Keep the way back to the parent visible while reading a child, even after it finishes.
  let hideIn = state.selected ? Infinity : 0;
  let delay = Infinity;
  for (const agent of ordered) {
    const running = agent.status === 'active' || agent.status === 'accepted';
    const remaining = agent.finishedAt === undefined ? 0 : agent.finishedAt + 5000 - now;
    hideIn = running ? Infinity : Math.max(hideIn, remaining);
    if (!state.expanded) continue;
    if (agent.status === 'completed' && remaining <= 0 && (state.selected !== agent.id || state.showCompleted)) archived.push(agent);
    else current.push(agent);
    if (agent.status === 'completed' && remaining > 0) delay = Math.min(delay, remaining);
    if (agent.startedAt !== undefined && running) delay = Math.min(delay, 1000);
  }
  delay = Math.min(delay, hideIn);
  useEffect(() => {
    if (!visible || !delay || !Number.isFinite(delay)) return;
    const timer = setTimeout(() => tick(n => n + 1), delay);
    return () => clearTimeout(timer);
  }, [visible, delay, now]);
  if (hideIn === 0) return null;
  const row = (agent: NativeSubagent) => {
    const selected = state.selected === agent.id;
    const name = agent.name ?? t('pi.subagents.fallbackName');
    const status = subagentStatus(agent, t);
    return <button key={agent.id} className={`pi-native__subagent-row${selected ? ' is-selected' : ''}`} aria-pressed={selected}
      aria-label={t(selected ? 'pi.subagents.backFrom' : 'pi.subagents.openAgent').replace('{name}', () => name)}
      aria-description={status} title={status} onClick={() => navigate(selected ? undefined : agent.id)}>
      <span className={`pi-native__subagent-icon is-${agent.status}`} aria-hidden="true">{statusIcon[agent.status]}</span>
      <span className="pi-native__subagent-name">{name}{agent.description ? ` · ${agent.description}` : ''}</span>
      {agent.model && <span className="pi-native__subagent-model" title={agent.model}>{agent.model}</span>}
      <span className="pi-native__subagent-time">{elapsed(agent, now)}</span>
    </button>;
  };
  return <div className="pi-native__subagents">
    {state.expanded && <div ref={list} className="pi-native__subagent-list" aria-label={t('pi.subagents.title')} onScroll={e => { state.listTop = e.currentTarget.scrollTop; }}>
      {current.map(row)}
      {archived.length > 0 && <button className="pi-native__subagent-completed" aria-expanded={!!state.showCompleted}
        onClick={() => { state.showCompleted = !state.showCompleted; refresh(); }}>
        {state.showCompleted ? '⌄' : '›'} {t('pi.subagents.status.completed')} ({archived.length})
      </button>}
      {state.showCompleted && archived.map(row)}
    </div>}
    <button type="button" className="pi-native__subagent-summary" aria-expanded={state.expanded} onClick={() => {
      state.expanded = !state.expanded;
      if (state.selected) navigate();
      else refresh();
    }}>{progress} <span>{state.expanded ? '⌄' : '›'}</span></button>
  </div>;
}
