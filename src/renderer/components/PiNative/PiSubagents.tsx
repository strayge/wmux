/** Navigation uses only parent observations, never a child session or control handle. */
import { useLayoutEffect, useRef } from 'react';
import type { PiSubagent } from '../../../shared/pi-native-subagents';
import type { PiPresentation } from '../../utils/pi-native-presentation';
import { renderPiMarkdown } from './pi-markdown';

type State = NonNullable<PiPresentation['subagents']>;
export function subagentStatus(agent: PiSubagent): string {
  return ({ accepted: 'Accepted', active: 'Active', completed: 'Completed', failed: 'Failed', stopped: 'Stopped', unknown: 'Unknown' })[agent.status];
}
export function PiSubagentDetails({ agent, state, visible }: { agent?: PiSubagent; state: State; visible: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (body.current && visible) body.current.scrollTop = state.scroll.get(state.selected!) ?? 0; }, [state, state.selected, visible]);
  return <div ref={body} className="pi-native__log pi-native__child pi-native__markdown" tabIndex={0} aria-label="Subagent details and results" onScroll={e => { if (visible) state.scroll.set(state.selected!, e.currentTarget.scrollTop); }}>
    <h3 tabIndex={0}>{agent?.name ?? 'Subagent'} · details / results</h3>
    <p>Read-only observations from the parent. Full live child conversation and controls are unavailable via this RPC.</p>
    {!agent ? <p>Observation no longer available.</p> : <>
      <p><strong>{subagentStatus(agent)}</strong>{agent.status === 'accepted' ? ' · Live status unavailable' : agent.status === 'unknown' ? ' · Live status unavailable / historical observation' : ''}</p>
      {agent.description && <p>{agent.description}</p>}
      {agent.prompt && <><h4 tabIndex={0}>Task</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: renderPiMarkdown(agent.prompt, false) }} /></>}
      {agent.activity && <><h4 tabIndex={0}>Observed progress</h4><p>{agent.activity}</p></>}
      {agent.error && <p role="status">{agent.error}</p>}
      {agent.result && <><h4 tabIndex={0}>Result</h4><div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: renderPiMarkdown(agent.result, true) }} /></>}
      {(agent.model || agent.tokens || agent.toolUses !== undefined || agent.durationMs !== undefined) && <><h4 tabIndex={0}>Metadata</h4><p>{[agent.model, agent.tokens, agent.toolUses !== undefined && `${agent.toolUses} tool uses`, agent.durationMs !== undefined && `${agent.durationMs} ms reported duration`].filter(v => v !== undefined && v !== false && v !== '').join(' · ')}</p></>}
    </>}
  </div>;
}
export default function PiSubagents({ agents, state, refresh, navigate }: { agents: PiSubagent[]; state: State; refresh: () => void; navigate: (id?: string) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = state.listTop; }, [state, state.expanded]);
  const ordered = state.selected ? state.order.map(id => agents.find(a => a.id === id) ?? { id, name: 'Subagent', status: 'unknown' as const }) : agents;
  const summary = <>Subagents · {agents.length} · {agents.filter(a => a.status === 'active').length} active · {agents.filter(a => a.status === 'failed').length} failed <span>{state.expanded ? '⌄' : '›'}</span></>;
  return <div className="pi-native__subagents">
    {state.expanded && <div ref={list} className="pi-native__subagent-list" aria-label="Subagents" onScroll={e => { state.listTop = e.currentTarget.scrollTop; }}>
      {ordered.map(agent => <div key={agent.id} className={`pi-native__subagent-row${state.selected === agent.id ? ' is-selected' : ''}`}>
        <span className={`pi-native__subagent-dot is-${agent.status}`} aria-hidden="true">●</span><span className="pi-native__subagent-name" title={agent.description ?? agent.prompt}>{agent.name}{agent.description ? ` · ${agent.description}` : ''}</span><span className="pi-native__subagent-status">{subagentStatus(agent)}</span><button aria-label={`${state.selected === agent.id ? 'Back from' : 'Open'} ${agent.name}`} onClick={() => navigate(state.selected === agent.id ? undefined : agent.id)}>{state.selected === agent.id ? 'Back' : 'Open'}</button>
      </div>)}
    </div>}
    {state.selected ? <div className="pi-native__subagent-summary">{summary}</div> : <button className="pi-native__subagent-summary" aria-expanded={state.expanded} onClick={() => { state.expanded = !state.expanded; refresh(); }}>{summary}</button>}
  </div>;
}
