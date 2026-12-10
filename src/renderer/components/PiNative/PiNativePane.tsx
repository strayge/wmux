/** Main owns conversation/lifetime; this document owns only transient presentation. */
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SurfaceRef } from '../../../shared/types';
import type { PiEntry, PiModel, PiNativeBridge, PiNativeSnapshot, PiRecord } from '../../../shared/pi-native-state';
import { renderMarkdown } from '../Markdown/markdown-utils';
import { isHttpUrl, openLinkFromBridge } from '../../utils/open-link';
import { isCurrentPiPresentation, piPresentation } from '../../utils/pi-native-presentation';
import PiImage from './PiImage';
import PiDialogs from './PiDialogs';
import { attachPi } from './attach-pi';
import { piBridge, startNativePi } from './open-pi';
import '../../styles/pi-native.css';

export function rawPiText(entry: PiEntry): string {
  return typeof entry.message.content === 'string' ? entry.message.content
    : entry.message.content.filter(c => c.type === 'text').map(c => String(c.text ?? '')).join('\n');
}
export function piImageSource(block: PiRecord): string | undefined {
  return /^image\/(png|jpeg|gif|webp)$/.test(String(block.mimeType)) && typeof block.data === 'string'
    && block.data.length > 0 && block.data.length <= 20_000_000 && block.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(block.data)
    ? `data:${block.mimeType};base64,${block.data}` : undefined;
}
function safeMarkdown(text: string): string {
  const template = document.createElement('template');
  template.innerHTML = renderMarkdown(text);
  // RPC images have a separate restricted path. Never fetch Markdown/local images.
  template.content.querySelectorAll('img,svg,video,audio,source,iframe,object').forEach(el => el.remove());
  // renderMarkdown already forbids style/forms and sanitizes HTML. Remove the
  // remaining automatic-fetch attributes too; even a table background loads URLs.
  template.content.querySelectorAll('*').forEach(el => {
    for (const attr of ['src', 'srcset', 'poster', 'background', 'ping']) el.removeAttribute(attr);
  });
  template.content.querySelectorAll('a').forEach(el => {
    if (!isHttpUrl(el.getAttribute('href'))) el.removeAttribute('href');
    el.removeAttribute('ping');
    el.removeAttribute('target');
  });
  return template.innerHTML;
}
const Text = memo(function Text({ text, complete }: { text: string; complete: boolean }) {
  return complete ? <div className="pi-native__markdown" dangerouslySetInnerHTML={{ __html: safeMarkdown(text) }} /> : <pre>{text}</pre>;
});
const Entry = memo(function Entry({ entry, surfaceId, visible }: { entry: PiEntry; surfaceId: string; visible: boolean }) {
  const state = piPresentation(surfaceId);
  const [, refresh] = useState(0);
  const text = rawPiText(entry);
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  const toggle = (id: string, open: boolean) => { if (open) state.expanded.add(id); else state.expanded.delete(id); };
  const large = text.length > 2400;
  const expanded = state.expanded.has(entry.id);
  const errorMessage = typeof entry.message.errorMessage === 'string' ? entry.message.errorMessage : '';
  const assistantFailure = entry.message.role === 'assistant' &&
    (entry.message.stopReason === 'error' || entry.message.stopReason === 'aborted' || !!errorMessage);
  return <article className="pi-native__entry" data-entry={entry.id}>
    <header><strong>{entry.message.role === 'toolResult' ? String(entry.message.toolName ?? 'Tool') : entry.message.role}</strong>
      {entry.message.isError === true && <span> · error</span>}
      {text && <button onClick={() => { void navigator.clipboard.writeText(text).catch(() => {}); }}>Copy Markdown</button>}
    </header>
    {assistantFailure && <pre className="pi-native__failure">
      {entry.message.stopReason === 'aborted' ? 'Aborted' : 'Assistant error'}{errorMessage ? `: ${errorMessage}` : ''}
    </pre>}
    {entry.message.args !== undefined && <pre className="pi-native__args">{JSON.stringify(entry.message.args)}</pre>}
    {text && <Text text={large && !expanded ? text.slice(0, 2400) : text} complete={entry.complete} />}
    {large && <button aria-expanded={expanded} onClick={() => { toggle(entry.id, !expanded); refresh(n => n + 1); }}>{expanded ? 'Collapse output' : 'Expand output'}</button>}
    {content.map((block, i) => {
      const key = `${entry.id}:${i}`;
      if (block.type === 'thinking') return <details key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}><summary>Thinking</summary><pre>{String(block.thinking ?? '')}</pre></details>;
      if (block.type === 'toolCall') {
        const args = block.arguments === undefined ? String(block.argumentsText ?? '') : JSON.stringify(block.arguments);
        return <details key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}><summary>{String(block.name ?? 'Tool call')} · {args.slice(0, 100)}</summary><pre>{args}</pre></details>;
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
  </article>;
});
export default function PiNativePane({ surface, visible = true, bridge = piBridge() }: { surface: SurfaceRef; visible?: boolean; bridge?: PiNativeBridge }) {
  const id = surface.id;
  const presentation = piPresentation(id);
  const [snapshot, setSnapshot] = useState<PiNativeSnapshot>();
  const [notice, setNotice] = useState('');
  const [, refreshPresentation] = useState(0);
  const draft = presentation.draft;
  const [models, setModels] = useState<PiModel[]>([]);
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
    if (!el || !visible || !el.clientHeight) return;
    const anchor = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(row => row.dataset.entry === presentation.anchor?.id);
    el.scrollTop = presentation.follow ? el.scrollHeight : anchor && presentation.anchor
      ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - presentation.anchor.offset
      : presentation.top;
  };
  useLayoutEffect(position, [snapshot, visible]);
  useLayoutEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(position);
    observer.observe(el);
    return () => observer.disconnect();
  }, [id, visible]);
  const action = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { setNotice(String(e)); } };
  const send = async () => {
    if (presentation.promptPending || !draft.trim() || snapshot?.phase !== 'live') return;
    presentation.promptPending = true;
    presentation.promptNotice = '';
    setNotice('');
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
  return <section className="pi-native" data-native-pi="" aria-label="Native Pi" onAuxClick={e => { if ((e.target as Element).closest('a')) e.preventDefault(); }} onClick={e => {
    const anchor = (e.target as Element).closest('a');
    if (anchor) { e.preventDefault(); openLinkFromBridge(anchor.getAttribute('href')); }
  }}>
    <header className="pi-native__toolbar"><strong>Native Pi</strong><span>{snapshot?.phase ?? 'inactive'}{snapshot?.projection.busy ? ' · working' : ''}</span>
      <button disabled={snapshot?.phase !== 'live'} onClick={() => void action(async () => setModels(await bridge.models(id)))}>Models</button>
      {models.length > 0 && <select aria-label="Model" value={snapshot?.projection.model ? `${snapshot.projection.model.provider}/${snapshot.projection.model.id}` : ''} onChange={e => {
        const model = models.find(m => `${m.provider}/${m.id}` === e.target.value);
        if (model) void action(async () => { await bridge.setModel(id, model.provider, model.id); setNotice('Model selected'); });
      }}><option value="" disabled>Select model</option>{models.map(m => <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>{m.provider} · {m.name ?? m.id}</option>)}</select>}
      <button disabled={snapshot?.phase !== 'live' || !snapshot.projection.busy && !snapshot.projection.dialogs.length} onClick={() => void action(() => bridge.abort(id))}>Stop</button>
    </header>
    <div className="pi-native__target">{target ? `${target.host === 'wsl' ? `WSL ${target.distro}${target.user ? ` · ${target.user}` : ''}` : 'Windows'} · ${target.cwd}` : 'Target resolving / not started'}</div>
    <div className="pi-native__notice">Experimental RPC UI · Custom TUI widgets (including pi-ask) unavailable. No extension parity.</div>
    {!snapshot && !surface.piSessionFile && !presentation.startError && <button disabled={presentation.startPending} onClick={() => void startNativePi(id, 'new', undefined, bridge)}>Start Native Pi</button>}
    {(presentation.startError || snapshot?.phase === 'failed' || snapshot?.phase === 'stopped' || !snapshot && surface.piSessionFile) && <div className="pi-native__notice">
      <button disabled={presentation.startPending} onClick={() => void startNativePi(id, 'retry', undefined, bridge)}>Retry</button>
      <button disabled={presentation.startPending} onClick={() => void startNativePi(id, 'new', undefined, bridge)}>Start new</button>
    </div>}
    {(presentation.startError || snapshot?.error || notice || presentation.promptNotice) && <div role="status" className="pi-native__notice">{presentation.startError || snapshot?.error || notice || presentation.promptNotice}</div>}
    <div className="pi-native__log" ref={log} tabIndex={0} role="log" aria-label="Conversation" onScroll={() => {
      const el = log.current;
      if (!el || !visible || !el.clientHeight) return;
      presentation.top = el.scrollTop;
      const row = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(node => node.getBoundingClientRect().bottom > el.getBoundingClientRect().top);
      if (row) presentation.anchor = { id: row.dataset.entry!, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top };
      presentation.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      setFollowing(presentation.follow);
    }}><div ref={content}>{snapshot?.projection.entries.map(entry => <Entry key={entry.id} entry={entry} surfaceId={id} visible={visible} />)}</div></div>
    <div className="pi-native__auxiliary">
      {snapshot && <PiDialogs snapshot={snapshot} bridge={bridge} />}
      {!!snapshot?.projection.notifications?.length && <details className="pi-native__notice"><summary>Notifications · {snapshot.projection.notifications.length}</summary>{snapshot.projection.notifications.map(n => <div key={n.id}>{n.kind}: {n.message}</div>)}</details>}
      {!!snapshot?.projection.statuses?.length && <div className="pi-native__notice pi-native__statuses">{snapshot.projection.statuses.map(s => <div key={s.key}>{s.text}</div>)}</div>}
    </div>
    {!following && <button className="pi-native__latest" onClick={() => { presentation.follow = true; setFollowing(true); position(); }}>Jump to latest</button>}
    <textarea aria-label="Message Pi" placeholder="Message Pi · Enter sends · Shift+Enter newline" value={draft} onChange={e => { presentation.draft = e.target.value; refreshPresentation(n => n + 1); }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !composing.current && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void send(); }
    }} />
    <footer><span>{snapshot?.projection.busy ? 'Send to steer ongoing work' : 'Send a prompt'}</span><button disabled={presentation.promptPending || !draft.trim() || snapshot?.phase !== 'live'} onClick={() => void send()}>Send</button></footer>
  </section>;
}
