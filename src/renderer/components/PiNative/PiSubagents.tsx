/** Navigation uses only parent observations, never a child session or control handle. */
import { useLayoutEffect, useMemo, useRef } from 'react';
import type { PiSubagent } from '../../../shared/pi-native-subagents';
import type { PiPresentation } from '../../utils/pi-native-presentation';
import { renderPiMarkdown } from './pi-markdown';
import { makeT, useT, type Translator } from '../../i18n';

type State = NonNullable<PiPresentation['subagents']>;
export function subagentStatus(agent: PiSubagent, t: Translator = makeT('en')): string {
  return t(`pi.subagents.status.${agent.status}`);
}
export function PiSubagentDetails({ agent, state, visible }: { agent?: PiSubagent; state: State; visible: boolean }) {
  const t = useT();
  const body = useRef<HTMLDivElement>(null);
  const promptHtml = useMemo(() => agent?.prompt ? renderPiMarkdown(agent.prompt, false) : '', [agent?.prompt]);
  const resultHtml = useMemo(() => agent?.result ? renderPiMarkdown(agent.result, true) : '', [agent?.result]);
  useLayoutEffect(() => { if (body.current && visible) body.current.scrollTop = state.scroll.get(state.selected!) ?? 0; }, [state, state.selected, visible]);
  return <div ref={body} className="pi-native__log pi-native__child pi-native__markdown" tabIndex={0} aria-label={t('pi.subagents.detailsLabel')} onScroll={e => { if (visible) state.scroll.set(state.selected!, e.currentTarget.scrollTop); }}>
    <h3 tabIndex={0}>{t('pi.subagents.detailsTitle').replace('{name}', () => agent?.name ?? t('pi.subagents.fallbackName'))}</h3>
    <p>{t('pi.subagents.readOnly')}</p>
    {!agent ? <p>{t('pi.subagents.unavailable')}</p> : <>
      <p><strong>{subagentStatus(agent, t)}</strong>{agent.status === 'accepted' ? t('pi.subagents.liveUnavailable') : agent.status === 'unknown' ? t('pi.subagents.historical') : ''}</p>
      {agent.description && <p>{agent.description}</p>}
      {agent.prompt && <><h4 tabIndex={0}>{t('pi.subagents.task')}</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: promptHtml }} /></>}
      {(agent.activity || agent.turnLimit) && <><h4 tabIndex={0}>{t('pi.subagents.progress')}</h4>{agent.activity && <p>{agent.activity}</p>}{agent.turnLimit && <p>{t('pi.subagents.turnLimit')}</p>}</>}
      {agent.error && <p role="status">{agent.error}</p>}
      {agent.result && <><h4 tabIndex={0}>{t('pi.subagents.result')}</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: resultHtml }} /></>}
      {(agent.model || agent.tokens || agent.toolUses !== undefined || agent.durationMs !== undefined) && <><h4 tabIndex={0}>{t('pi.subagents.metadata')}</h4><p>{[agent.model, agent.tokens, agent.toolUses !== undefined && t('pi.subagents.toolUses').replace('{count}', String(agent.toolUses)), agent.durationMs !== undefined && t('pi.subagents.duration').replace('{ms}', String(agent.durationMs))].filter(v => v !== undefined && v !== false && v !== '').join(' · ')}</p></>}
    </>}
  </div>;
}
export default function PiSubagents({ agents, state, refresh, navigate }: { agents: PiSubagent[]; state: State; refresh: () => void; navigate: (id?: string) => void }) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = state.listTop; }, [state, state.expanded]);
  const ordered = state.selected ? state.order.map(id => agents.find(a => a.id === id) ?? { id, name: t('pi.subagents.fallbackName'), status: 'unknown' as const }) : agents;
  const summary = <>{t('pi.subagents.summary').replace('{count}', String(agents.length)).replace('{active}', String(agents.filter(a => a.status === 'active').length)).replace('{failed}', String(agents.filter(a => a.status === 'failed').length))} <span>{state.expanded ? '⌄' : '›'}</span></>;
  return <div className="pi-native__subagents">
    {state.expanded && <div ref={list} className="pi-native__subagent-list" aria-label={t('pi.subagents.title')} onScroll={e => { state.listTop = e.currentTarget.scrollTop; }}>
      {ordered.map(agent => <div key={agent.id} className={`pi-native__subagent-row${state.selected === agent.id ? ' is-selected' : ''}`}>
        <span className={`pi-native__subagent-dot is-${agent.status}`} aria-hidden="true">●</span><span className="pi-native__subagent-name" title={agent.description ?? agent.prompt}>{agent.name ?? t('pi.subagents.fallbackName')}{agent.description ? ` · ${agent.description}` : ''}</span><span className="pi-native__subagent-status">{subagentStatus(agent, t)}</span><button aria-label={t(state.selected === agent.id ? 'pi.subagents.backFrom' : 'pi.subagents.openAgent').replace('{name}', () => agent.name ?? t('pi.subagents.fallbackName'))} onClick={() => navigate(state.selected === agent.id ? undefined : agent.id)}>{state.selected === agent.id ? t('pi.subagents.back') : t('pi.subagents.open')}</button>
      </div>)}
    </div>}
    {state.selected ? <div className="pi-native__subagent-summary">{summary}</div> : <button className="pi-native__subagent-summary" aria-expanded={state.expanded} onClick={() => { state.expanded = !state.expanded; refresh(); }}>{summary}</button>}
  </div>;
}
