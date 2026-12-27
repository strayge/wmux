import { memo, useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import type { NativeAgent, NativeBlock, NativeEntry } from '../../../shared/native-agent';
import { makeT, useT, type TranslationKey, type Translator } from '../../i18n';
import type { LogPresentation } from '../../utils/pi-native-presentation';
import NativeImage, { type ChildImageLoader } from './NativeImage';
import NativePopup from './NativePopup';
import { renderNativeMarkdown } from './native-markdown';
import { answersHeader } from './native-input-history';
import { nativeToolOutput } from './NativeToolOutput';

const roleKeys: Record<string, TranslationKey> = {
  user: 'pi.role.user', assistant: 'pi.role.assistant', toolResult: 'pi.role.toolResult', bashExecution: 'pi.role.bashExecution',
  compactionSummary: 'pi.role.compactionSummary', branchSummary: 'pi.role.branchSummary', custom: 'pi.role.custom',
};
function displayValue(value: unknown, t: Translator): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return t('pi.unreadableContent'); }
}
function contentText(value: unknown, t: Translator): string {
  if (Array.isArray(value)) return value.map(block => contentText(block, t)).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return displayValue(value, t);
  const block = value as Record<string, unknown>;
  if (['image', 'thinking', 'toolCall'].includes(String(block.type))) return '';
  return block.type === 'text' ? displayValue(block.text, t) : displayValue(block, t);
}
/** Adjacent prose shares Markdown context, but a disclosure must stay at its original stream index. */
function entryBlocks(content: NativeBlock[], assistant: boolean, t: Translator) {
  const parts: { index: number; block: NativeBlock | string }[] = [];
  content.forEach((block, index) => {
    if (block?.type === 'thinking' && !String(block.thinking ?? '').trim()) return;
    if (block?.type === 'thinking' || block?.type === 'image' || block?.type === 'toolCall') {
      parts.push({ index, block });
    } else if (assistant) {
      const text = contentText(block, t);
      if (!text) return;
      const previous = parts.at(-1);
      if (previous && typeof previous.block === 'string') previous.block += '\n' + text;
      else parts.push({ index, block: text });
    }
  });
  return parts;
}
function summaryTitle(role: string, t: Translator) {
  if (role === 'compactionSummary') return t('pi.compactionSummary');
  if (role === 'branchSummary') return t('pi.branchSummary');
}

/** Only fold the Intercom envelope when the actual message body matches the stored suffix. */
function intercomPreview(text: string, details: unknown) {
  const data = details as { bodyText?: unknown; from?: { cwd?: unknown }; message?: { replyTo?: unknown } } | undefined;
  const body = data?.bodyText;
  if (typeof body !== 'string' || !body.trim() || !text.endsWith('\n\n' + body)) return;
  const envelope = text.slice(0, -body.length - 2);
  // Use the display header, not the local relay name: it carries cross-machine warnings.
  const header = /^\*\*From ([^\r\n]+?)\*\* (?=\(session ID: )/.exec(envelope);
  if (!header) return;
  const cwd = data?.from?.cwd, replyTo = data?.message?.replyTo;
  return { body, sender: header[1], cwd: typeof cwd === 'string' ? cwd : '',
    replyTo: typeof replyTo === 'string' ? replyTo.slice(0, 8) : '', metadata: envelope.slice(header[0].length) };
}

export function rawPiText(entry: NativeEntry, t: Translator = makeT('en')): string {
  const message = entry.message;
  if (message.role === 'bashExecution') return [
    typeof message.command === 'string' ? `$ ${message.command}` : '',
    contentText(message.output, t),
    typeof message.exitCode === 'number' ? t('pi.exitCode').replace('{code}', String(message.exitCode)) : '',
    message.cancelled === true ? t('pi.cancelled') : '', message.truncated === true ? t('pi.outputTruncated') : '',
  ].filter(Boolean).join('\n') || contentText(message.content, t) || t('pi.bashNoOutput');
  const title = summaryTitle(message.role, t);
  if (title) return `${title}\n\n${contentText(message.summary, t) || contentText(message.content, t) || t('pi.noSummary')}`;
  return contentText(message.content, t) || contentText(message.text ?? message.message ?? message.summary, t);
}
const outputLimit = 2400;
function parsePiAnswers(text: string, t: Translator, expanded = true) {
  if (!answersHeader.test(text)) return;
  try {
    const payload = JSON.parse(text.slice(text.indexOf('\n') + 1));
    if (!Array.isArray(payload?.answers) || !payload.answers.length) return;
    const title = t('pi.questions.answers');
    const sections: { question: string; selected: string[]; notes: string[] }[] = [];
    // Derive the visible fields and the plain-text preview from the same character offsets.
    let plain = title;
    const append = (separator: string, value: string) => {
      plain += separator;
      const start = plain.length;
      plain += value;
      return expanded ? value : value.slice(0, Math.max(0, outputLimit - start));
    };
    for (const answer of payload.answers) {
      if (!answer || typeof answer.question !== 'string') return;
      const selected = (Array.isArray(answer.selected) ? answer.selected : []).flatMap((option: { label?: unknown } | null) => typeof option?.label === 'string' ? [option.label] : []);
      if (typeof answer.customText === 'string' && answer.customText.trim()) selected.push(answer.customText);
      const notes = (Array.isArray(answer.optionNotes) ? answer.optionNotes : []).flatMap((option: { label?: unknown; note?: unknown } | null) => typeof option?.label === 'string' && typeof option.note === 'string' ? [t('pi.questions.answerNote').replace(/\{(label|note)\}/g, (_match, field: string) => field === 'label' ? String(option.label) : String(option.note))] : []);
      const question = append('\n\n', answer.question);
      const replies = selected.map((value: string, index: number) => append(index ? ' · ' : '\n', value)).filter(Boolean);
      const comments = notes.map((note: string) => append('\n', note)).filter(Boolean);
      if (question || replies.length || comments.length) sections.push({ question, selected: replies, notes: comments });
    }
    return { title, sections, count: payload.answers.length, text: plain };
  } catch { return; }
}
export function piAnswersText(text: string, t: Translator = makeT('en')): string | undefined {
  return parsePiAnswers(text, t)?.text;
}

function AnswerRail({ answers }: { answers: NonNullable<ReturnType<typeof parsePiAnswers>> }) {
  return <div className="pi-answers">
    <strong>{answers.title}</strong> <span>{answers.count}</span>
    <dl>{answers.sections.map(({ question, selected, notes }, index) => <div key={index}>
      <dt>{question}</dt>
      <dd>
        {selected.map((reply, i) => <div key={i}>{reply}</div>)}
        {notes.map((note, i) => <div className="pi-answers__note" key={i}>{note}</div>)}
      </dd>
    </div>)}</dl>
  </div>;
}
export function piImageSource(block: NativeBlock): string | undefined {
  return /^image\/(png|jpeg|gif|webp)$/.test(String(block.mimeType)) && typeof block.data === 'string'
    && block.data.length > 0 && block.data.length <= 20_000_000 && block.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(block.data)
    ? `data:${block.mimeType};base64,${block.data}` : undefined;
}
const Text = memo(function Text({ text, complete, highlight, cwd }: { text: string; complete: boolean; highlight: boolean; cwd?: string }) {
  const html = useMemo(() => renderNativeMarkdown(text, complete && highlight, cwd), [text, complete, highlight, cwd]);
  return <div className="pi-native__markdown" data-streaming={!complete || undefined} dangerouslySetInnerHTML={{ __html: html }} />;
});
const toolGlyph = { pending: '◌', success: '✓', error: '✕', interrupted: '◼', unknown: '?' };
function toolState({ message, complete }: NativeEntry): keyof typeof toolGlyph | undefined {
  const shell = message.role === 'bashExecution';
  if (!shell && message.role !== 'toolResult') return;
  if (message.cancelled === true || message.status === 'interrupted') return 'interrupted';
  if (message.status === 'unknown') return 'unknown';
  if (message.isError || (shell && typeof message.exitCode === 'number' && message.exitCode !== 0)) return 'error';
  if (!complete) return 'pending';
  return shell && typeof message.exitCode !== 'number' ? 'unknown' : 'success';
}

function keepSelection(e: MouseEvent<HTMLElement>) {
  const selection = window.getSelection();
  if (e.detail && selection && !selection.isCollapsed && e.currentTarget.contains(selection.anchorNode)) e.preventDefault();
}

export type BranchAction = (entryId: string, adjacent: boolean) => void;
export function useToolExecutions(entries?: NativeEntry[]) {
  // Keep the Set stable across streamed text updates so completed rows stay memoized.
  const ids = useMemo(() => JSON.stringify((entries ?? [])
    .filter(e => e.message.role === 'toolResult' && typeof e.message.toolCallId === 'string')
    .map(e => e.message.toolCallId)), [entries]);
  return useMemo(() => new Set<string>(JSON.parse(ids)), [ids]);
}

export const Entry = memo(function Entry({ entry, state, visible, executions, provider, cwd, branch, forkOnly, latestReply, readOnly, loadImage }: {
  entry: NativeEntry; state: LogPresentation; visible: boolean; executions: Set<string>; provider: NativeAgent; cwd?: string;
  branch?: BranchAction; forkOnly?: boolean; latestReply?: boolean; readOnly?: boolean; loadImage?: ChildImageLoader;
}) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number; owner: HTMLElement; selection: string; text: string; confirm?: boolean }>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useEffect(() => { if (!visible) closeMenu(); }, [visible, closeMenu]);
  const [, refresh] = useState(0);
  const text = rawPiText(entry, t);
  const outputExpanded = state.expanded.has(`${entry.id}:output`);
  const answers = useMemo(() => provider === 'pi' && entry.message.role === 'user'
    ? parsePiAnswers(text, t, outputExpanded) : undefined, [provider, entry.message.role, text, t, outputExpanded]);
  const summary = provider === 'pi' ? summaryTitle(entry.message.role, t) : undefined;
  const custom = provider === 'pi' && entry.message.role === 'custom';
  const customType = typeof entry.message.customType === 'string' ? entry.message.customType.trim() : '';
  const peer = custom && customType === 'intercom_message' ? intercomPreview(text, entry.message.details) : undefined;
  const displayedText = summary ? text.slice(summary.length + 2) : peer?.body ?? answers?.text ?? text;
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  const toggle = (id: string, open: boolean) => { if (open) state.expanded.add(id); else state.expanded.delete(id); };
  const large = entry.message.role !== 'assistant' && displayedText.length > outputLimit;
  const expanded = state.expanded.has(entry.id);
  const errorMessage = typeof entry.message.errorMessage === 'string' ? entry.message.errorMessage : '';
  const assistantFailure = entry.message.role === 'assistant' &&
    (entry.message.stopReason === 'error' || entry.message.stopReason === 'aborted' || !!errorMessage);
  const blocks = entryBlocks(content, entry.message.role === 'assistant', t).filter(({ block }) =>
    typeof block === 'string' || block.type !== 'toolCall' || typeof block.id !== 'string' || !executions.has(block.id));
  const inlineText = blocks.some(({ block }) => typeof block === 'string');
  const tool = entry.message.role === 'toolResult';
  const outcome = toolState(entry);
  const imageCount = provider === 'codex' && entry.message.role === 'user' && typeof entry.message.imageCount === 'number'
    ? Math.max(0, entry.message.imageCount - content.filter(block => block?.type === 'image').length) : 0;
  const hasBody = tool || imageCount || text.trim() || assistantFailure || blocks.some(({ block }) => typeof block !== 'string');
  if (entry.message.role === 'system' || entry.message.display === false || !hasBody) return null;
  const openMenu = (owner: HTMLElement, x: number, y: number) => {
    // Chromium omits the body of closed details from innerText.
    const hiddenSummary = summary && owner.querySelector('.pi-native__summary:not([open]) .pi-native__markdown')?.textContent?.trim();
    const plain = hiddenSummary ? `${summary}\n\n${hiddenSummary}` : answers?.text ?? owner.innerText ?? owner.textContent ?? '';
    setMenu({ owner, x, y, selection: window.getSelection()?.toString() ?? '', text: plain });
  };
  const literal = provider === 'codex' && tool;
  const output = large && !outputExpanded ? displayedText.slice(0, outputLimit) : displayedText;
  const toggleOutput = () => { toggle(`${entry.id}:output`, !outputExpanded); refresh(n => n + 1); };
  const formatted = tool ? nativeToolOutput(entry, provider, expanded, { outputExpanded, toggleOutput, t }) : undefined;
  const read = tool && entry.message.toolName === 'read';
  // Keep tool images visible outside collapsed details, but preserve assistant block order.
  const toolImages: ReactNode[] = [];
  const body = <>
    {assistantFailure && <pre className="pi-native__failure">
      {entry.message.stopReason === 'aborted' ? t('pi.aborted') : t('pi.assistantError')}{errorMessage ? `: ${errorMessage}` : ''}
    </pre>}
    {formatted ? formatted.body : <>
      {!read && entry.message.args !== undefined && <pre className="pi-native__args">{displayValue(entry.message.args, t)}</pre>}
      {imageCount > 0 && <span className="pi-native__args">{t('pi.unsupportedImage')} × {imageCount}</span>}
      {answers ? <AnswerRail answers={answers} />
        : text && !inlineText && (literal ? <pre>{output}</pre> : <Text text={output} complete={entry.complete} highlight={!tool} cwd={cwd} />)}
      {provider === 'codex' && typeof entry.message.exitCode === 'number' && <small>{t('pi.exitCode').replace('{code}', String(entry.message.exitCode))}</small>}
      {large && <button aria-expanded={outputExpanded} onClick={toggleOutput}>{outputExpanded ? t('pi.collapseOutput') : t('pi.expandOutput')}</button>}
    </>}
    {blocks.map(({ block, index }) => {
      const key = `${entry.id}:${index}`;
      if (typeof block === 'string') return <Text key={key} text={block} complete={entry.complete} highlight cwd={cwd} />;
      if (block.type === 'thinking') {
        const open = state.expanded.has(key);
        return <details className="pi-native__thinking" key={key} open={open} onToggle={e => {
          toggle(key, e.currentTarget.open); refresh(n => n + 1);
        }}>
          <summary onClick={keepSelection}>
            {open ? <Text text={String(block.thinking)} complete={entry.complete} highlight cwd={cwd} /> : `${t('pi.thinking')}…`}
          </summary>
        </details>;
      }
      if (block.type === 'toolCall') {
        const args = block.arguments === undefined ? displayValue(block.argumentsText, t) : displayValue(block.arguments, t);
        const status = entry.message.stopReason === 'aborted' ? 'interrupted' : assistantFailure ? 'unknown' : 'pending';
        return <details className="pi-native__tool" data-tool={status} key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}><summary><span className="pi-native__glyph">{toolGlyph[status]}</span><strong>{String(block.name ?? t('pi.toolCall'))}</strong><span className="pi-native__keyarg">{args.slice(0, 100)}</span><span className="pi-native__chevron">›</span></summary><pre>{args}</pre></details>;
      }
      if (block.type === 'image') {
        const src = piImageSource(block);
        const image = loadImage && typeof block.imageId === 'string'
          ? <NativeImage key={block.imageId} imageId={block.imageId} load={loadImage} visible={visible} />
          : src ? <NativeImage key={key} src={src} visible={visible} /> : <span key={key}>{t('pi.unsupportedImage')}</span>;
        if (!tool) return image;
        toolImages.push(image);
      }
      return null;
    })}
  </>;
  const args = entry.message.args;
  const fields = args && typeof args === 'object' ? args as Record<string, unknown> : undefined;
  const argText = formatted?.summary ?? (read && typeof fields?.path === 'string'
    ? [fields.path, ...['offset', 'limit'].filter(k => typeof fields[k] === 'number').map(k => `${k}=${fields[k]}`)].join(' ')
    : fields ? String(Object.values(fields)[0] ?? '') : String(args ?? ''));
  const backgroundLaunch = provider === 'pi' && entry.message.toolName === 'Agent' && (entry.message.details as NativeBlock | undefined)?.status === 'background';
  const errorPreview = entry.message.isError ? (text.split(/\r?\n/).find(line => line.trim())?.trim() || errorMessage) : '';
  const prompt = entry.message.role === 'user';
  const style = prompt ? 'user' : custom ? 'custom' : summary ? 'summary' : 'plain';
  const tokens = entry.message.tokensBefore;
  const canBranch = provider === 'codex' ? !!entry.branch : provider === 'pi' && !answers && (prompt || entry.message.role === 'assistant'
    && entry.message.stopReason === 'stop' && !content.some(b => b?.type === 'toolCall'));
  const canRewind = branch && canBranch && !forkOnly && !latestReply;
  const choose = (adjacent: boolean) => { closeMenu(); branch?.(entry.id, adjacent); };
  const preview = !expanded && !errorPreview && (formatted ? formatted.preview : tool && !toolImages.length && text && (
    <pre className="pi-native__tool-tail">{read ? text.slice(0, 480).split('\n', 3).join('\n') : text.slice(-480).trimEnd().split('\n').slice(-3).join('\n')}</pre>
  ));
  return <article className={`pi-native__entry pi-native__entry--${style}`} data-entry={entry.id}
    data-menu-open={!!menu && visible || undefined} data-tool={outcome} tabIndex={0} aria-label={t('pi.message').replace('{role}', () => Object.hasOwn(roleKeys, String(entry.message.role)) ? t(roleKeys[String(entry.message.role)]) : String(entry.message.role))} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); openMenu(e.currentTarget, e.clientX, e.clientY); }} onKeyDown={e => {
    if (e.key === 'ContextMenu' || e.key === 'F10' && e.shiftKey) { e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); openMenu(e.currentTarget, r.left + 12, r.top + 12); }
  }}>
    {custom && <div className="pi-native__custom-header">
      <strong>{peer ? `Intercom · ${peer.sender}` : customType || t('pi.role.custom')}</strong>
      {peer?.cwd && <span>{peer.cwd}</span>}
    </div>}
    {summary ? <details className="pi-native__summary" open={expanded} onToggle={e => toggle(entry.id, e.currentTarget.open)}>
      <summary>{summary}{typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 && <span> {t('pi.tokens').replace('{count}', tokens.toLocaleString())}</span>}</summary>
      {body}
    </details> : tool && outcome ? <details className="pi-native__tool" open={expanded} onToggle={e => {
      toggle(entry.id, e.currentTarget.open); refresh(n => n + 1);
    }}>
      <summary onClick={keepSelection}>
        <span className="pi-native__glyph">{backgroundLaunch ? '↳' : toolGlyph[outcome]}</span>
        <strong>{backgroundLaunch ? t('pi.agentLaunch') : String(entry.message.toolName ?? t('pi.tool'))}</strong>
        <span className="pi-native__keyarg">{argText}</span><span className="pi-native__chevron">›</span>
        {errorPreview && <span className="pi-native__error-preview">{errorPreview.slice(0, 200)}</span>}
      </summary>
      {body}
    </details> : body}
    {peer && <details className="pi-native__peer-meta" open={expanded} onToggle={e => toggle(entry.id, e.currentTarget.open)}>
      <summary>{t('pi.subagents.metadata')}{peer.replyTo && ` · ↩ ${peer.replyTo}`}</summary>
      <pre>{peer.metadata}</pre>
    </details>}
    {preview}
    {toolImages}
    {menu && visible && <NativePopup anchor={menu} close={closeMenu} role={menu.confirm ? 'alertdialog' : 'menu'} label={t('pi.messageActions')}>
      {menu.confirm ? <>
        <p>{t(prompt ? 'native.rewindPrompt' : 'native.rewindReply')} {t('native.rewindKept')}</p>
        <button onClick={closeMenu}>{t('pi.dialog.cancel')}</button>
        <button disabled={!canRewind} onClick={() => choose(false)}>{t('native.rewindConfirm')}</button>
      </> : <>
        {[...(menu.selection ? [[t('pi.copySelection'), menu.selection]] : []), [t('pi.copyMarkdown'), text], [t('pi.copyText'), menu.text]].map(([label, value]) => <button key={label} role="menuitem" onClick={() => { void navigator.clipboard.writeText(value).catch(() => {}); closeMenu(); menu.owner.focus({ preventScroll: true }); }}>{label}</button>)}
        {!readOnly && entry.complete && (prompt || entry.message.role === 'assistant') && <>
          <hr />
          <button role="menuitem" disabled={!branch || !canBranch} title={!canBranch ? t('native.branchBoundary') : !branch ? t('native.branchUnavailable') : undefined} onClick={() => choose(true)}>{t('native.fork')}</button>
          {!latestReply && <button role="menuitem" disabled={!canRewind} title={!canBranch ? t('native.branchBoundary') : !canRewind ? t('native.branchUnavailable') : undefined} onClick={() => setMenu({ ...menu, confirm: true })}>{t('native.rewind')}</button>}
        </>}
      </>}
    </NativePopup>}
  </article>;
});
