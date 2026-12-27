/** Only the visible selection requests a snapshot; child text is never parsed as parent events. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PiNativeBridge } from '../../../shared/pi-native-state';
import type { PiChildAction, PiSubagent } from '../../../shared/pi-native-subagents';
import type { PiPresentation } from '../../utils/pi-native-presentation';
import { renderPiMarkdown } from './pi-markdown';
import { makeT, useT, type Translator } from '../../i18n';

type State = NonNullable<PiPresentation['subagents']>;
export function subagentStatus(agent: PiSubagent, t: Translator = makeT('en')): string {
  return t(`pi.subagents.status.${agent.status}`);
}
type ChildView = { surface: string; generation?: string; bridge?: PiNativeBridge; visible: boolean };
export function ChildActions({ agent, bridge, surface, generation, conversation }: {
  agent: PiSubagent; bridge: PiNativeBridge; surface: string; generation: string; conversation: string;
}) {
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
    if (pending || !agent.token || !agent.actions?.includes(op)) return;
    setNotice('pending');
    try {
      const accepted = await bridge.childAction(surface, { generation, conversation }, agent.token, op, op === 'stop' ? undefined : message);
      if (!accepted) { setNotice('rejected'); return; }
      if (op !== 'stop') setMessage('');
      setNotice(op === 'stop' ? 'stopping' : op === 'resume' ? 'resuming' : 'steered');
    } catch { setNotice('uncertain'); }
  };
  if (!agent.actions?.length && !notice) return <div>{t('pi.readOnlyDetails')}</div>;
  return <div className="pi-native__child-actions">
    {(agent.actions?.includes('steer') || agent.actions?.includes('resume')) && <textarea rows={2} maxLength={16384} disabled={pending}
      aria-label={t('pi.subagents.message')} placeholder={t('pi.subagents.message')} value={message} onChange={e => setMessage(e.target.value)} />}
    {agent.actions?.map(op => <button key={op} disabled={pending || op !== 'stop' && !message.trim()} onClick={() => void perform(op)}>{t(`pi.subagents.${op}`)}</button>)}
    {notice && <span role="status">{t(`pi.subagents.${notice}`)}</span>}
  </div>;
}
function Transcript({ surface, generation, bridge, visible, conversation, token, status }: ChildView & { conversation: string; token: string; status: PiSubagent['status'] }) {
  const t = useT();
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(8192);
  const log = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const previousHeight = useRef(0);
  useEffect(() => {
    if (!bridge || !generation || !visible) return;
    let retired = false, timer: ReturnType<typeof setTimeout>, retries = 4;
    const refresh = async () => {
      try {
        const snapshot = await bridge.inspectChild(surface, { generation, conversation }, token);
        if (!retired) { setText(snapshot); setFailed(false); }
      } catch {
        if (retired) return;
        setFailed(true);
        // A previous selection may still own the channel, or the final turn may not be flushed.
        if (retries-- > 0) { timer = setTimeout(refresh, 1500); return; }
      }
      if (!retired && (status === 'active' || status === 'accepted')) timer = setTimeout(refresh, 1500);
    };
    void refresh();
    return () => { retired = true; clearTimeout(timer); };
  }, [bridge, surface, generation, conversation, visible, token, status]);
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || !visible) return;
    if (previousHeight.current) { el.scrollTop += el.scrollHeight - previousHeight.current; previousHeight.current = 0; }
    else if (follow) el.scrollTop = el.scrollHeight;
  }, [text, limit, follow, visible]);
  return <section className="pi-native__transcript">
    <h4>{t('pi.subagents.transcript')}</h4>
    {failed ? <p role="status">{t('pi.subagents.delayed')}</p> : !text && <p>{t('pi.subagents.loading')}</p>}
    {text && <>
      {text.length > limit && <button onClick={() => { previousHeight.current = log.current?.scrollHeight ?? 0; setFollow(false); setLimit(n => n + 8192); }}>{t('pi.subagents.earlier')}</button>}
      <div tabIndex={0} ref={log} onScroll={e => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24); }}>{text.slice(-limit)}</div>
      {!follow && <button onClick={() => setFollow(true)}>{t('pi.jumpLatest')}</button>}
    </>}
  </section>;
}
export function PiSubagentDetails({ agent, state, visible, bridge, generation, surface }: ChildView & { agent?: PiSubagent; state: State }) {
  const t = useT();
  const body = useRef<HTMLDivElement>(null);
  const promptHtml = useMemo(() => agent?.prompt ? renderPiMarkdown(agent.prompt, false) : '', [agent?.prompt]);
  const resultHtml = useMemo(() => agent?.result ? renderPiMarkdown(agent.result, true) : '', [agent?.result]);
  useLayoutEffect(() => { if (body.current && visible) body.current.scrollTop = state.scroll.get(state.selected!) ?? 0; }, [state, state.selected, visible]);
  return <div ref={body} className="pi-native__log pi-native__child pi-native__markdown" tabIndex={0} aria-label={t('pi.subagents.detailsLabel')} onScroll={e => { if (visible) state.scroll.set(state.selected!, e.currentTarget.scrollTop); }}>
    <h3 tabIndex={0}>{t('pi.subagents.detailsTitle').replace('{name}', () => agent?.name ?? t('pi.subagents.fallbackName'))}</h3>
    {!agent?.token && <p>{t('pi.subagents.readOnly')}</p>}
    {!agent ? <p>{t('pi.subagents.unavailable')}</p> : <>
      <p><strong>{subagentStatus(agent, t)}</strong>{agent.status === 'accepted' && !agent.token ? t('pi.subagents.liveUnavailable') : agent.status === 'unknown' ? t('pi.subagents.historical') : ''}</p>
      {agent.description && <p>{agent.description}</p>}
      {agent.prompt && <><h4 tabIndex={0}>{t('pi.subagents.task')}</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: promptHtml }} /></>}
      {(agent.activity || agent.turnLimit) && <><h4 tabIndex={0}>{t('pi.subagents.progress')}</h4>{agent.activity && <p>{agent.activity}</p>}{agent.turnLimit && <p>{t('pi.subagents.turnLimit')}</p>}</>}
      {agent.inspect && agent.token && generation && <Transcript key={agent.token} surface={surface} generation={generation} conversation={state.generation} bridge={bridge} visible={visible} token={agent.token} status={agent.status} />}
      {agent.error && <p role="status">{agent.error}</p>}
      {agent.result && <><h4 tabIndex={0}>{t('pi.subagents.result')}</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: resultHtml }} /></>}
      {agent.truncated && <p>{t('pi.subagents.truncated')}</p>}
      {(agent.model || agent.tokens || agent.toolUses !== undefined || agent.durationMs !== undefined) && <><h4 tabIndex={0}>{t('pi.subagents.metadata')}</h4><p>{[agent.model, agent.tokens, agent.toolUses !== undefined && t('pi.subagents.toolUses').replace('{count}', String(agent.toolUses)), agent.durationMs !== undefined && t('pi.subagents.duration').replace('{ms}', String(agent.durationMs))].filter(v => v !== undefined && v !== false && v !== '').join(' · ')}</p></>}
    </>}
  </div>;
}
function elapsed(agent: PiSubagent, now: number) {
  const running = agent.status === 'active' || agent.status === 'accepted';
  const end = running ? now : agent.finishedAt;
  const measured = agent.startedAt !== undefined && end !== undefined ? end - agent.startedAt : undefined;
  const ms = running ? measured : agent.durationMs ?? measured;
  if (ms === undefined) return;
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export default function PiSubagents({ agents, state, provider, visible, refresh, navigate }: {
  agents: PiSubagent[]; state: State; provider: 'pi' | 'codex'; visible: boolean; refresh: () => void; navigate: (id?: string) => void;
}) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = state.listTop; }, [state, state.expanded]);
  const ordered: PiSubagent[] = state.selected ? state.order.map(id => agents.find(a => a.id === id) ?? { id, name: t('pi.subagents.fallbackName'), status: 'unknown' }) : agents;
  const latest = agents.reduce((max, a) => Math.max(max, a.group ?? 0), 0);
  const group = agents.filter(a => (a.group ?? 0) === latest);
  const completed = group.filter(a => a.status === 'completed').length;
  const failed = group.filter(a => a.status === 'failed').length;
  const progress = provider === 'pi'
    ? `${t('pi.subagents.title')} · ${completed}/${group.length} ${t('pi.subagents.status.completed').toLowerCase()}`
      + (failed ? ` · ${failed} ${t('pi.subagents.status.failed').toLowerCase()}` : '')
    : t('pi.subagents.summary').replace('{count}', String(agents.length))
      .replace('{active}', String(agents.filter(a => a.status === 'active').length)).replace('{failed}', String(failed));
  const summary = <>{progress} <span>{state.expanded ? '⌄' : '›'}</span></>;
  const [, tick] = useState(0);
  const now = Date.now();
  const current: PiSubagent[] = [], archived: PiSubagent[] = [];
  // Keep the way back to the parent visible while reading a child, even after it finishes.
  let hideIn = provider === 'pi' && !state.selected ? 0 : Infinity;
  let delay = Infinity;
  for (const agent of ordered) {
    const running = agent.status === 'active' || agent.status === 'accepted';
    const remaining = agent.finishedAt === undefined ? 0 : agent.finishedAt + 5000 - now;
    hideIn = running ? Infinity : Math.max(hideIn, remaining);
    if (!state.expanded) continue;
    if (provider === 'pi' && agent.status === 'completed' && remaining <= 0 && (state.selected !== agent.id || state.showCompleted)) archived.push(agent);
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
  const row = (agent: PiSubagent) => {
    const selected = state.selected === agent.id;
    const name = agent.name ?? t('pi.subagents.fallbackName');
    return <button key={agent.id} className={`pi-native__subagent-row${selected ? ' is-selected' : ''}`} aria-pressed={selected}
      aria-label={t(selected ? 'pi.subagents.backFrom' : 'pi.subagents.openAgent').replace('{name}', () => name)}
      onClick={() => navigate(selected ? undefined : agent.id)}>
      <span className={`pi-native__subagent-dot is-${agent.status}`} aria-hidden="true">●</span>
      <span className="pi-native__subagent-name" title={agent.description ?? agent.prompt}>{name}{agent.description ? ` · ${agent.description}` : ''}</span>
      {agent.model && <span className="pi-native__subagent-model" title={agent.model}>{agent.model}</span>}
      <span className="pi-native__subagent-time">{elapsed(agent, now)}</span>
      <span className="pi-native__subagent-status">{subagentStatus(agent, t)}</span>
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
    {state.selected ? <div className="pi-native__subagent-summary">{summary}</div> : <button className="pi-native__subagent-summary" aria-expanded={state.expanded} onClick={() => { state.expanded = !state.expanded; refresh(); }}>{summary}</button>}
  </div>;
}
