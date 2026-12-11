/** Main owns conversation/lifetime; this document owns only transient presentation. */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { SurfaceRef } from '../../../shared/types';
import type { PiEntry, PiModel, PiNativeBridge, PiNativeSnapshot, PiRecord } from '../../../shared/pi-native-state';
import { renderPiMarkdown } from './pi-markdown';
import { openLinkFromBridge } from '../../utils/open-link';
import { isCurrentPiPresentation, piPresentation } from '../../utils/pi-native-presentation';
import PiImage from './PiImage';
import PiSubagents, { PiSubagentDetails } from './PiSubagents';
import PiPopup from './PiPopup';
import PiDialogs from './PiDialogs';
import { attachPi } from './attach-pi';
import { piBridge, startNativePi } from './open-pi';
import '../../styles/pi-native.css';

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

export function plainStatus(text: string): string {
  // Strip terminal control sequences, including OSC hyperlinks, without interpreting HTML.
  // eslint-disable-next-line no-control-regex -- Terminal controls must be removed from extension text.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}
export function rawPiText(entry: PiEntry): string {
  return typeof entry.message.content === 'string' ? entry.message.content
    : entry.message.content.filter(c => c.type === 'text').map(c => String(c.text ?? '')).join('\n');
}
export function piImageSource(block: PiRecord): string | undefined {
  return /^image\/(png|jpeg|gif|webp)$/.test(String(block.mimeType)) && typeof block.data === 'string'
    && block.data.length > 0 && block.data.length <= 20_000_000 && block.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(block.data)
    ? `data:${block.mimeType};base64,${block.data}` : undefined;
}
const Text = memo(function Text({ text, complete, highlight }: { text: string; complete: boolean; highlight: boolean }) {
  return complete ? <div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: renderPiMarkdown(text, highlight) }} /> : <pre>{text}</pre>;
});
const Entry = memo(function Entry({ entry, surfaceId, visible, executions }: { entry: PiEntry; surfaceId: string; visible: boolean; executions: Set<string> }) {
  const [menu, setMenu] = useState<{ x: number; y: number; owner: HTMLElement; selection: string; text: string }>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useEffect(() => { if (!visible) closeMenu(); }, [visible, closeMenu]);
  const state = piPresentation(surfaceId);
  const [, refresh] = useState(0);
  const text = rawPiText(entry);
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  const toggle = (id: string, open: boolean) => { if (open) state.expanded.add(id); else state.expanded.delete(id); };
  const large = text.length > 2400;
  const expanded = state.expanded.has(entry.id);
  const outputExpanded = state.expanded.has(`${entry.id}:output`);
  const errorMessage = typeof entry.message.errorMessage === 'string' ? entry.message.errorMessage : '';
  const assistantFailure = entry.message.role === 'assistant' &&
    (entry.message.stopReason === 'error' || entry.message.stopReason === 'aborted' || !!errorMessage);
  const blocks = content.filter(block => block.type !== 'toolCall' || typeof block.id !== 'string' || !executions.has(block.id));
  const tool = entry.message.role === 'toolResult';
  const hasBody = tool || text.trim() || assistantFailure || blocks.some(b =>
    b.type === 'thinking' && String(b.thinking ?? '').trim() || b.type === 'toolCall' || b.type === 'image');
  if (entry.message.role === 'system' || entry.message.display === false || !hasBody) return null;
  const openMenu = (owner: HTMLElement, x: number, y: number) => setMenu({ owner, x, y, selection: window.getSelection()?.toString() ?? '', text: owner.innerText ?? owner.textContent ?? '' });
  const body = <>
    {assistantFailure && <pre className="pi-native__failure">
      {entry.message.stopReason === 'aborted' ? 'Aborted' : 'Assistant error'}{errorMessage ? `: ${errorMessage}` : ''}
    </pre>}
    {entry.message.args !== undefined && <pre className="pi-native__args">{JSON.stringify(entry.message.args)}</pre>}
    {text && <Text text={large && !outputExpanded ? text.slice(0, 2400) : text} complete={entry.complete} highlight={!tool} />}
    {large && <button aria-expanded={outputExpanded} onClick={() => { toggle(`${entry.id}:output`, !outputExpanded); refresh(n => n + 1); }}>{outputExpanded ? 'Collapse output' : 'Expand output'}</button>}
    {blocks.map(block => {
      const key = `${entry.id}:${content.indexOf(block)}`;
      if (block.type === 'thinking' && String(block.thinking ?? '').trim()) return <details key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}><summary>Thinking</summary><pre>{String(block.thinking ?? '')}</pre></details>;
      if (block.type === 'toolCall') {
        const args = block.arguments === undefined ? String(block.argumentsText ?? '') : JSON.stringify(block.arguments);
        return <details className="pi-native__tool is-pending" key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}><summary><span className="pi-native__glyph">◌</span><strong>{String(block.name ?? 'Tool call')}</strong><span className="pi-native__keyarg">{args.slice(0, 100)}</span><span className="pi-native__chevron">›</span></summary><pre>{args}</pre></details>;
      }
      // Execution entries are the authoritative tool results, not another card here.
      if (block.type === 'image') {
        const src = piImageSource(block);
        return src ? (
          <details key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}>
            <summary>Output image (expand)</summary>
            <PiImage src={src} visible={visible} />
          </details>
        ) : <span key={key}>Unsupported image</span>;
      }
      return null;
    })}
  </>;
  const args = entry.message.args;
  const argText = args && typeof args === 'object' ? String(Object.values(args)[0] ?? '') : String(args ?? '');
  const backgroundLaunch = entry.message.toolName === 'Agent' && (entry.message.details as PiRecord | undefined)?.status === 'background';
  const errorPreview = entry.message.isError ? (text.split(/\r?\n/).find(line => line.trim())?.trim() || errorMessage) : '';
  return <article className={`pi-native__entry pi-native__entry--${entry.message.role === 'user' ? 'user' : 'plain'}`} data-entry={entry.id} tabIndex={0} aria-label={`${entry.message.role} message`} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); openMenu(e.currentTarget, e.clientX, e.clientY); }} onKeyDown={e => {
    if (e.key === 'ContextMenu' || e.key === 'F10' && e.shiftKey) { e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); openMenu(e.currentTarget, r.left + 12, r.top + 12); }
  }}>
    {tool ? <details className={`pi-native__tool ${entry.message.isError ? 'is-error' : !entry.complete ? 'is-pending' : ''}`} open={expanded} onToggle={e => toggle(entry.id, e.currentTarget.open)}><summary><span className="pi-native__glyph">{backgroundLaunch ? '↳' : entry.message.isError ? '✕' : entry.complete ? '✓' : '◌'}</span><strong>{backgroundLaunch ? 'Agent launch' : String(entry.message.toolName ?? 'Tool')}</strong><span className="pi-native__keyarg" title={argText}>{argText}</span><span className="pi-native__chevron">›</span>{errorPreview && <span className="pi-native__error-preview" title={errorPreview}>{errorPreview.slice(0, 200)}</span>}</summary>{body}</details> : body}
    {menu && visible && <PiPopup anchor={menu} close={closeMenu} label="Message actions">{[...(menu.selection ? [['Copy selection', menu.selection]] : []), ['Copy Markdown', text], ['Copy text', menu.text]].map(([label, value]) => <button key={label} role="menuitem" onClick={() => { void navigator.clipboard.writeText(value).catch(() => {}); closeMenu(); menu.owner.focus({ preventScroll: true }); }}>{label}</button>)}</PiPopup>}
  </article>;
});
export default function PiNativePane({ surface, visible = true, bridge = piBridge() }: { surface: SurfaceRef; visible?: boolean; bridge?: PiNativeBridge }) {
  const id = surface.id;
  const presentation = piPresentation(id);
  const [snapshot, setSnapshot] = useState<PiNativeSnapshot>();
  const currentGeneration = useRef<string | undefined>(undefined);
  currentGeneration.current = snapshot?.generation;
  if (snapshot && presentation.subagents?.generation !== snapshot.generation) {
    presentation.subagents = { generation: snapshot.generation, expanded: false, order: [], listTop: 0, scroll: new Map() };
  }
  const subagents = presentation.subagents;
  const childSelected = !!subagents?.selected;
  const tail = useRef<HTMLDivElement>(null);
  const auxiliary = useRef<HTMLDivElement>(null);
  const focusQuestion = useRef(false);
  const [notice, setNotice] = useState('');
  const [, refreshPresentation] = useState(0);
  const draft = presentation.draft;
  const [models, setModels] = useState<PiModel[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const filteredModels = useMemo(() => models.filter(model => `${model.provider} ${model.name ?? ''} ${model.id}`.toLowerCase().includes(modelFilter.trim().toLowerCase())), [models, modelFilter]);
  const [picker, setPicker] = useState<{ kind: 'model' | 'thinking'; x: number; y: number; owner: HTMLElement }>();
  const closePicker = useCallback(() => setPicker(undefined), []);
  const [selectionPending, setSelectionPending] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [editorHeight, setEditorHeight] = useState(58);
  const maxEditor = () => Math.max(58, (pane.current?.clientHeight || 600) * .4);
  const resizeEditor = (height: number) => { presentation.editorHeight = Math.max(58, Math.min(maxEditor(), height)); setEditorHeight(presentation.editorHeight); };
  useEffect(() => { if (!visible) closePicker(); }, [visible, closePicker]);
  useEffect(() => { closePicker(); setSelectionPending(false); setModels([]); setModelFilter(''); }, [snapshot?.generation, closePicker]);
  const startResize = (e: PointerEvent<HTMLElement>) => {
    e.preventDefault(); const owner = e.currentTarget; const start = e.clientY; const height = editorHeight; owner.setPointerCapture(e.pointerId);
    owner.onpointermove = ev => resizeEditor(height + start - ev.clientY);
    owner.onpointerup = owner.onpointercancel = () => { owner.onpointermove = null; };
  };
  useLayoutEffect(() => {
    const refresh = () => refreshPresentation(n => n + 1);
    presentation.onPromptSettled = refresh;
    return () => {
      if (presentation.onPromptSettled === refresh) presentation.onPromptSettled = undefined;
    };
  }, [presentation]);
  const [following, setFollowing] = useState(presentation.follow);
  const composing = useRef(false);
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setNotice('');
    return attachPi(bridge, id, setSnapshot, () => {});
  }, [bridge, id, presentation.startRevision]);
  const position = () => {
    const el = log.current;
    if (!el || !visible || presentation.subagents?.selected || !el.clientHeight) return;
    const anchor = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(row => row.dataset.entry === presentation.anchor?.id);
    el.scrollTop = presentation.follow ? el.scrollHeight : anchor && presentation.anchor
      ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - presentation.anchor.offset
      : presentation.top;
  };
  useLayoutEffect(position, [snapshot, visible, editorHeight, notice, childSelected]);
  useLayoutEffect(() => {
    if (!childSelected && visible && focusQuestion.current) {
      focusQuestion.current = false;
      const question = auxiliary.current?.querySelector<HTMLElement>('.pi-native__dialog :is(input,textarea,select,button):not(:disabled)');
      question?.scrollIntoView({ block: 'nearest' });
      question?.focus({ preventScroll: true });
    }
  }, [childSelected, visible]);
  const fitEditor = () => {
    const el = editor.current;
    if (!el || !visible || presentation.subagents?.selected) return;
    el.style.height = '0px';
    const height = Math.min(maxEditor(), presentation.editorHeight ?? Math.max(58, el.scrollHeight));
    el.style.height = '100%';
    setEditorHeight(height);
  };
  useLayoutEffect(fitEditor, [draft, visible, presentation, presentation.editorHeight, childSelected]);
  useLayoutEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { fitEditor(); position(); if (presentation.subagents?.selected) refreshPresentation(n => n + 1); });
    observer.observe(el);
    if (log.current) observer.observe(log.current);
    if (pane.current) observer.observe(pane.current);
    return () => observer.disconnect();
  }, [id, visible]);
  const action = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { setNotice(String(e)); } };
  const send = async () => {
    if (childSelected || presentation.promptPending || !draft.trim() || snapshot?.phase !== 'live') return;
    presentation.promptPending = true;
    presentation.promptNotice = '';
    refreshPresentation(n => n + 1);
    const sent = draft;
    try {
      const disposition = await bridge.prompt(id, sent);
      if (!isCurrentPiPresentation(id, presentation)) return;
      if (presentation.draft === sent) presentation.draft = '';
      presentation.promptNotice = `Accepted: ${disposition} (not completion)`;
    } catch (e) {
      if (!isCurrentPiPresentation(id, presentation)) return;
      presentation.promptNotice = String(e);
    } finally {
      if (isCurrentPiPresentation(id, presentation)) {
        presentation.promptPending = false;
        presentation.onPromptSettled?.();
      }
    }
  };
  const target = snapshot?.target ?? surface.piTarget;
  const projection = snapshot?.projection;
  const observedSubagents = useMemo(() => {
    const priority = { failed: 0, active: 1, accepted: 2, unknown: 2, completed: 3, stopped: 3 };
    return (projection?.subagents ?? []).map(agent => snapshot?.phase !== 'live' && (agent.status === 'active' || agent.status === 'accepted') ? { ...agent, status: 'unknown' as const } : agent)
      .sort((a, b) => priority[a.status] - priority[b.status]);
  }, [projection?.subagents, snapshot?.phase]);
  if (subagents?.selected) {
    for (const agent of observedSubagents) if (!subagents.order.includes(agent.id)) subagents.order.push(agent.id);
  }
  const navigateChild = (selected?: string) => {
    if (!subagents) return;
    closePicker();
    if (selected && !subagents.selected) {
      subagents.order = observedSubagents.map(a => a.id);
      subagents.tailHeight = tail.current?.getBoundingClientRect().height;
      subagents.nonEditorTailHeight = Math.max(0, (subagents.tailHeight ?? editorHeight + 40) - editorHeight);
      subagents.expanded = true;
    }
    if (!selected) focusQuestion.current = snapshot?.phase === 'live' && !!projection?.dialogs.length;
    subagents.selected = selected;
    refreshPresentation(n => n + 1);
  };
  const executionIds = JSON.stringify((projection?.entries ?? []).filter(e => e.message.role === 'toolResult' && typeof e.message.toolCallId === 'string').map(e => e.message.toolCallId));
  const executions = useMemo(() => new Set<string>(JSON.parse(executionIds)), [executionIds]);
  const targetText = target ? `${target.host === 'wsl' ? `WSL ${target.distro}${target.user ? ` · ${target.user}` : ''}` : 'Windows'} · ${target.cwd}` : 'Target resolving / not started';
  const mutate = async (fn: () => Promise<unknown>) => {
    const generation = snapshot?.generation;
    setSelectionPending(true);
    try { await fn(); } catch (e) { if (isCurrentPiPresentation(id, presentation) && generation === currentGeneration.current) setNotice(String(e)); }
    finally { if (isCurrentPiPresentation(id, presentation) && generation === currentGeneration.current) setSelectionPending(false); }
  };
  const openPicker = (kind: 'model' | 'thinking', owner: HTMLElement) => {
    const rect = owner.getBoundingClientRect(); setPicker({ kind, owner, x: rect.right - 240, y: rect.top - 4 });
    if (kind === 'model') {
      setModelFilter('');
      const generation = snapshot?.generation;
      void mutate(async () => {
        const available = await bridge.models(id);
        if (isCurrentPiPresentation(id, presentation) && generation === currentGeneration.current) setModels(available);
      });
    }
  };
  const stats = projection?.stats;
  const numeric = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const context = stats?.contextUsage;
  return <section ref={pane} className="pi-native" data-native-pi="" data-child-view={childSelected || undefined} aria-label="Native Pi" onKeyDown={e => {
    if (childSelected && e.altKey && e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !picker && !(e.target as Element).closest('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"]')) {
      e.preventDefault(); e.stopPropagation(); navigateChild();
    }
  }} onAuxClick={e => { if ((e.target as Element).closest('a')) e.preventDefault(); }} onClick={e => {
    const anchor = (e.target as Element).closest('a');
    if (anchor) { e.preventDefault(); openLinkFromBridge(anchor.getAttribute('href')); }
  }}>
    {!childSelected && !snapshot && !surface.piSessionFile && !presentation.startError && <button disabled={presentation.startPending} onClick={() => void startNativePi(id, 'new', undefined, bridge)}>Start Native Pi</button>}
    {!childSelected && (presentation.startError || snapshot?.phase === 'failed' || snapshot?.phase === 'stopped' || !snapshot && surface.piSessionFile) && <div className="pi-native__notice">
      <button disabled={presentation.startPending} onClick={() => void startNativePi(id, 'retry', undefined, bridge)}>Retry</button>
      <button disabled={presentation.startPending} onClick={() => void startNativePi(id, 'new', undefined, bridge)}>Start new</button>
    </div>}
    {[presentation.startError, snapshot?.error, notice, presentation.promptNotice].filter(Boolean).map((text, index) => <div key={index} role="status" className="pi-native__notice">{childSelected ? 'Parent notice: ' : ''}{text}</div>)}
    {childSelected && subagents && <PiSubagentDetails state={subagents} visible={visible} agent={observedSubagents.find(a => a.id === subagents.selected)} />}
    <div hidden={childSelected} className="pi-native__log" ref={log} tabIndex={0} role="log" aria-label="Conversation" onScroll={() => {
      const el = log.current;
      if (!el || !visible || childSelected || !el.clientHeight) return;
      presentation.top = el.scrollTop;
      const row = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(node => node.getBoundingClientRect().bottom > el.getBoundingClientRect().top);
      if (row) presentation.anchor = { id: row.dataset.entry!, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top };
      presentation.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      setFollowing(presentation.follow);
    }}><div ref={content}>{snapshot?.projection.entries.map(entry => <Entry key={entry.id} entry={entry} surfaceId={id} visible={visible && !childSelected} executions={executions} />)}</div></div>
    <div ref={auxiliary} className="pi-native__auxiliary" hidden={childSelected} inert={childSelected}>
      {snapshot && <PiDialogs snapshot={snapshot} bridge={bridge} />}
      {!!snapshot?.projection.notifications?.length && <details className="pi-native__notice"><summary>Notifications · {snapshot.projection.notifications.length}</summary>{snapshot.projection.notifications.map(n => <div key={n.id}>{n.kind}: {n.message}</div>)}</details>}
    </div>
    {!childSelected && !following && <button className="pi-native__latest" onClick={() => { presentation.follow = true; setFollowing(true); position(); }}>Jump to latest</button>}
    <div className="pi-native__dock">
    {subagents && (!!projection?.subagents?.length || childSelected) && <PiSubagents agents={observedSubagents} state={subagents} refresh={() => refreshPresentation(n => n + 1)} navigate={navigateChild} />}
    {childSelected && <div className="pi-native__child-tail" style={{ height: Math.min(subagents?.tailHeight || editorHeight + 40, maxEditor() + (subagents?.nonEditorTailHeight ?? 40)) }}>
      {!!projection?.dialogs.length && snapshot?.phase === 'live' && <div role="status">Parent needs you · {projection.dialogs.length} questions — use Back</div>}
      <div>Read-only details / results. Use Back in the selected row to return to the parent.</div>
      <div role="status">Parent: {snapshot?.phase !== 'live' ? snapshot?.phase : projection?.busy ? 'Working' : 'Idle'}</div>
    </div>}
    <div ref={tail} hidden={childSelected} inert={childSelected}>
    {(projection?.busy || presentation.promptPending) && <div className="pi-native__busy">{presentation.promptPending ? 'Submitting…' : 'Working · Enter to steer'}</div>}
    <div className="pi-native__composer" style={{ height: editorHeight }}>
      <div className="pi-native__resize-edge" aria-hidden="true" onPointerDown={startResize} onDoubleClick={() => { presentation.editorHeight = undefined; setEditorHeight(58); }} />
      <button className="pi-native__grip" role="separator" aria-label="Resize editor upward" aria-orientation="horizontal" aria-valuemin={58} aria-valuemax={Math.round(maxEditor())} aria-valuenow={Math.round(editorHeight)} title="Drag upward · Arrow keys resize · Home or double-click resets" onPointerDown={startResize} onDoubleClick={() => { presentation.editorHeight = undefined; setEditorHeight(58); refreshPresentation(n => n + 1); }} onKeyDown={e => {
        if (['ArrowUp', 'ArrowDown', 'Home'].includes(e.key)) { e.preventDefault(); if (e.key === 'Home') { presentation.editorHeight = undefined; setEditorHeight(58); } else resizeEditor(editorHeight + (e.key === 'ArrowUp' ? 20 : -20)); }
      }}>↕</button>
    <textarea ref={editor} aria-label="Message Pi" title="Enter sends or steers · Shift+Enter newline" value={draft} onChange={e => { presentation.draft = e.target.value; refreshPresentation(n => n + 1); }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !composing.current && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void send(); }
    }} />
    </div>
    <div className="pi-native__controls">
      <span className="pi-native__target" title={targetText}>{targetText}</span>
      <button className="pi-native__model" aria-label="Select model" aria-haspopup="dialog" aria-expanded={picker?.kind === 'model'} title={projection?.model ? `${projection.model.provider}/${projection.model.id}` : 'Model unavailable'} disabled={snapshot?.phase !== 'live' || selectionPending} onClick={e => openPicker('model', e.currentTarget)}>{projection?.model?.name ?? projection?.model?.id ?? 'Model'} ⌃</button>
      <button aria-label="Select thinking level" aria-haspopup="listbox" aria-expanded={picker?.kind === 'thinking'} disabled={snapshot?.phase !== 'live' || selectionPending || !projection?.thinkingLevels?.length} title={projection?.thinkingLevel ?? 'Thinking unavailable'} onClick={e => openPicker('thinking', e.currentTarget)}>{projection?.thinkingLevel ?? 'Thinking'} ⌃</button>
      {snapshot?.phase === 'live' && (projection?.busy || !!projection?.dialogs.length) && <button className="pi-native__stop" onClick={() => void action(() => bridge.abort(id))}>Stop</button>}
      <span className="pi-native__info" tabIndex={0} aria-label="RPC limitations" title="Experimental RPC UI · Custom TUI widgets (including pi-ask) unavailable. No extension parity.">ⓘ</span>
    </div>
    <footer className="pi-native__statuses" aria-label="Session status">
      {projection?.statuses?.map(s => <span key={s.key} title={`${s.key}: ${plainStatus(s.text)}`} aria-label={`${s.key}: ${plainStatus(s.text)}`}>{plainStatus(s.text)}</span>)}
      <span className="pi-native__stats">
        {context && numeric(context.percent) && <span className="pi-native__context-meter" role="img" aria-label={`Context usage ${context.percent}%`}><span style={{ width: `${Math.min(100, Math.max(0, context.percent))}%` }} /></span>}
        {context && numeric(context.tokens) && <span title={`${context.tokens.toLocaleString()} tokens`} aria-label={`${context.tokens.toLocaleString()} tokens`}>{compactTokens.format(context.tokens).toLowerCase()}</span>}
        {context && numeric(context.percent) && <span> ({context.percent.toFixed(1)}%)</span>}{numeric(stats?.cost) && <span> · ${stats.cost.toFixed(3)}</span>}
      </span>
    </footer>
    </div>
    </div>
    {picker && visible && !childSelected && <PiPopup anchor={picker} above close={closePicker} role={picker.kind === 'model' ? 'dialog' : 'listbox'} label={picker.kind === 'model' ? 'Select model' : 'Thinking levels'}>
      {picker.kind === 'model' ? <>
        <input type="search" aria-label="Filter models" placeholder="Filter models" value={modelFilter} onChange={e => setModelFilter(e.target.value)} />
        <div className="pi-native__model-options" role="listbox" aria-label="Models">{filteredModels.map(model => <button role="option" key={`${model.provider}/${model.id}`} aria-selected={projection?.model?.id === model.id && projection?.model?.provider === model.provider} disabled={selectionPending} onClick={() => { closePicker(); picker.owner.focus({ preventScroll: true }); void mutate(() => bridge.setModel(id, model.provider, model.id)); }}>{model.provider} · {model.name ?? model.id}</button>)}</div>
        {!filteredModels.length && <span>{selectionPending ? 'Loading…' : models.length ? 'No matching models' : 'No models available'}</span>}
      </> : projection?.thinkingLevels?.map(level => <button key={level} role="option" aria-selected={projection.thinkingLevel === level} disabled={selectionPending} onClick={() => { closePicker(); picker.owner.focus({ preventScroll: true }); void mutate(() => bridge.setThinking(id, level)); }}>{level}</button>)}
    </PiPopup>}
  </section>;
}
