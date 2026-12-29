import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { NativeAgent, NativeBlock, NativeEntry } from '../../../shared/native-agent';
import { makeT, useT, type TranslationKey, type Translator } from '../../i18n';
import { positionFold, type LogPresentation } from '../../utils/pi-native-presentation';
import { useStore } from '../../store';
import NativeImage, { type ChildImageLoader } from './NativeImage';
import NativePopup from './NativePopup';
import { renderNativeMarkdown } from './native-markdown';
import { plain } from './native-text';
import { answersHeader } from './native-input-history';
import { lineCount, MAX_TOOL_CHARS, nativeToolOutput } from './NativeToolOutput';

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
  return <div className="native-agent__markdown" data-streaming={!complete || undefined} dangerouslySetInnerHTML={{ __html: html }} />;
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

function CompactToolHeader({ name, args, summary, outcome, detail, background }: {
  name: string; args: unknown; summary: string; outcome: keyof typeof toolGlyph; detail?: string; background?: boolean;
}) {
  const t = useT();
  const fields = args && typeof args === 'object' ? args as Record<string, unknown> : undefined;
  const path = fields?.path ?? fields?.file_path ?? fields?.paths ?? fields?.savedPath;
  const target = fields?.command ?? fields?.pattern ?? fields?.query ?? path ?? fields?.description;
  const full = plain(typeof target === 'string' ? target : summary);
  const label = target === path && typeof path === 'string'
    ? full.split(/\r?\n/).map(file => file.split(/[\\/]/).pop() || file).join(', ') : full;
  const shortName = name === 'commandExecution' ? 'shell' : name === 'fileChange' ? 'edit' : name;
  const info = outcome === 'pending' ? t('native.toolRunning') : detail || (outcome === 'error' ? t('native.toolFailed') : '');
  return <>
    <span className="native-agent__glyph">{background ? '↳' : toolGlyph[outcome]}</span>
    <strong title={name}>{shortName}</strong>
    <span className="native-agent__keyarg" title={full}>{label}</span>
    {info && <span className="native-agent__tool-info">{info}</span>}
    <FoldHint open={false} />
  </>;
}

function FoldHint({ open, lines = 0 }: { open: boolean; lines?: number }) {
  const t = useT();
  return <>
    {!open && lines > 0 && <span className="native-agent__hidden-lines">{t(lines === 1 ? 'pi.hiddenLine' : 'pi.hiddenLines').replace('{count}', String(lines))}</span>}
    <span className="native-agent__chevron" aria-hidden="true" />
  </>;
}

/** A result owns its whole article, but inline calls and Thinking own only their disclosure. */
function useFolding(state: LogPresentation, onFollowChange?: (following: boolean) => void) {
  const press = useRef<{ x: number; y: number; selection: boolean } | null>(null);
  const anchor = useRef<{ log: HTMLElement; header: HTMLElement; offset: number } | null>(null);
  const [, refresh] = useState(0);
  useLayoutEffect(() => {
    const pending = anchor.current;
    anchor.current = null;
    if (!pending) return;
    const { log, header, offset } = pending;
    // Re-anchor before the transcript ResizeObserver can follow the expanded tail.
    const following = state.follow;
    positionFold(log, state, header, offset);
    if (following !== state.follow) onFollowChange?.(state.follow);
  });
  const toggle = (id: string, open: boolean) => {
    if (open === state.expanded.has(id)) return;
    if (open) state.expanded.add(id); else state.expanded.delete(id);
    refresh(n => n + 1);
  };
  // For initially open blocks the stored toggle means a manual collapse.
  const disclosure = (id: string, defaultOpen = false) => {
    const open = state.expanded.has(id) !== defaultOpen;
    return { open, onToggle: (e: React.SyntheticEvent<HTMLDetailsElement>) => {
      // A native reveal (e.g. find-in-page) can change the DOM independently.
      if (e.currentTarget.open !== open) toggle(id, e.currentTarget.open !== defaultOpen);
    } };
  };
  const fold = (id: string, open = state.expanded.has(id)) => ({
    onMouseDownCapture(e: MouseEvent<HTMLElement>) {
      // Chromium clears the previous selection before dispatching click.
      press.current = { x: e.clientX, y: e.clientY, selection: window.getSelection()?.isCollapsed === false };
    },
    onClick(e: MouseEvent<HTMLElement>) {
      const down = press.current;
      press.current = null;
      const target = e.target as Element;
      if (e.defaultPrevented || !e.currentTarget.contains(target) || target.closest('a,button,input,textarea,select,dialog,[contenteditable]')) return;
      // Native Enter/Space on summary also dispatches click. Own that default
      // once, so preview, body and keyboard all take the same synchronous path.
      e.preventDefault();
      if (e.button !== 0 || e.detail > 1 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.detail || !e.isTrusted) && (window.getSelection()?.isCollapsed === false
        || down && (down.selection || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4))) return;
      const header = e.currentTarget.querySelector('summary');
      const log = header?.closest<HTMLElement>('.native-agent__log');
      if (header && log?.clientHeight) {
        const offset = header.getBoundingClientRect().top - log.getBoundingClientRect().top;
        anchor.current = { log, header, offset: open ? Math.max(0, offset) : offset };
      }
      toggle(id, !state.expanded.has(id));
    },
  });
  return { fold, disclosure };
}

export type BranchAction = (entryId: string, adjacent: boolean) => void;
export const Entry = memo(function Entry({ entry, state, visible, executions, provider, cwd, branch, forkOnly, latestReply, readOnly, loadImage, onFollowChange, onQuote }: {
  onQuote?: (selection: string) => void;
  entry: NativeEntry; state: LogPresentation; visible: boolean; executions: ReadonlySet<string>; provider: NativeAgent; cwd?: string;
  onFollowChange?: (following: boolean) => void;
  branch?: BranchAction; forkOnly?: boolean; latestReply?: boolean; readOnly?: boolean; loadImage?: ChildImageLoader;
}) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number; owner: HTMLElement; selection: string; text: string; confirm?: boolean }>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useEffect(() => { if (!visible) closeMenu(); }, [visible, closeMenu]);
  const { fold, disclosure } = useFolding(state, onFollowChange);
  const { toolDisplay, thinkingVisibility } = useStore(s => s.nativeDisplayPrefs);
  const compact = toolDisplay === 'compact';
  const text = rawPiText(entry, t);
  const outputId = `${entry.id}:output`;
  const outputExpanded = state.expanded.has(outputId);
  const answers = useMemo(() => provider === 'pi' && entry.message.role === 'user'
    ? parsePiAnswers(text, t, outputExpanded) : undefined, [provider, entry.message.role, text, t, outputExpanded]);
  const summary = provider === 'pi' ? summaryTitle(entry.message.role, t) : undefined;
  const custom = provider === 'pi' && entry.message.role === 'custom';
  const customType = typeof entry.message.customType === 'string' ? entry.message.customType.trim() : '';
  const peer = custom && customType === 'intercom_message' ? intercomPreview(text, entry.message.details) : undefined;
  const shell = entry.message.role === 'bashExecution';
  const command = shell && typeof entry.message.command === 'string' ? `$ ${entry.message.command}` : '';
  const displayedText = command ? text.slice(command.length + 1) : summary ? text.slice(summary.length + 2) : peer?.body ?? answers?.text ?? text;
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  const tool = entry.message.role === 'toolResult';
  const outcome = toolState(entry);
  const large = !outcome && !summary && entry.message.role !== 'assistant' && displayedText.length > outputLimit;
  const expanded = state.expanded.has(entry.id);
  const errorMessage = typeof entry.message.errorMessage === 'string' ? entry.message.errorMessage : '';
  const assistantFailure = entry.message.role === 'assistant' &&
    (entry.message.stopReason === 'error' || entry.message.stopReason === 'aborted' || !!errorMessage);
  const blocks = entryBlocks(content, entry.message.role === 'assistant', t).filter(({ block }) => {
    if (typeof block === 'string') return true;
    if (block.type === 'thinking') return thinkingVisibility !== 'hidden';
    return block.type !== 'toolCall' || typeof block.id !== 'string' || !executions.has(block.id);
  });
  const inlineText = blocks.some(({ block }) => typeof block === 'string');
  const imageCount = provider === 'codex' && entry.message.role === 'user' && typeof entry.message.imageCount === 'number'
    ? Math.max(0, entry.message.imageCount - content.filter(block => block?.type === 'image').length) : 0;
  const hasBody = tool || imageCount || text.trim() || assistantFailure || blocks.some(({ block }) => typeof block !== 'string');
  if (entry.message.role === 'system' || entry.message.display === false || !hasBody) return null;
  const openMenu = (owner: HTMLElement, x: number, y: number) => {
    // Chromium omits the body of closed details from innerText.
    const hiddenSummary = summary && owner.querySelector('.pi-native__summary:not([open]) .native-agent__markdown')?.textContent?.trim();
    const plain = hiddenSummary ? `${summary}\n\n${hiddenSummary}` : answers?.text ?? owner.innerText ?? owner.textContent ?? '';
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    const selected = selection && range && !range.collapsed && range.intersectsNode(owner)
      && owner.closest('.native-agent__log')?.contains(range.commonAncestorContainer) ? selection.toString() : '';
    setMenu({ owner, x, y, selection: selected, text: plain });
  };
  const literal = shell || provider === 'codex' && tool;
  const clipped = outcome && displayedText.length > MAX_TOOL_CHARS;
  const previewOnly = summary ? !expanded : large && !outputExpanded;
  const output = clipped ? displayedText.slice(0, MAX_TOOL_CHARS) : previewOnly ? displayedText.slice(0, outputLimit) : displayedText;
  const toolError = outcome === 'error' && !output && errorMessage;
  const customHeader = custom && <div className="pi-native__custom-header">
    <strong>{peer ? `Intercom · ${peer.sender}` : customType || t('pi.role.custom')}</strong>
    {peer?.cwd && <span>{peer.cwd}</span>}
  </div>;
  const outputBody = answers ? <AnswerRail answers={answers} />
    : output && !inlineText && (literal ? <pre>{output}</pre> : <Text text={output} complete={entry.complete} highlight={!tool} cwd={cwd} />);
  const formatted = tool ? nativeToolOutput(entry, provider, expanded, t, compact) : undefined;
  const read = tool && entry.message.toolName === 'read';
  // Standard mode shows tool images even while folded; compact rows defer them until opened.
  const toolImages: ReactNode[] = [];
  const body = <>
    {assistantFailure && <pre className="native-agent__failure">
      {entry.message.stopReason === 'aborted' ? t('pi.aborted') : t('pi.assistantError')}{errorMessage ? `: ${errorMessage}` : ''}
    </pre>}
    {formatted ? formatted.body : <>
      {(!outcome || expanded) && !read && entry.message.args !== undefined && <pre className="native-agent__args">{displayValue(entry.message.args, t)}</pre>}
      {toolError && <pre>{toolError}</pre>}
      {imageCount > 0 && <span className="native-agent__args">{t('pi.unsupportedImage')} × {imageCount}</span>}
      {large ? <details className="native-agent__output" {...disclosure(outputId)} {...fold(outputId)}>
        <summary aria-label={outputExpanded ? t('pi.collapseOutput') : t('pi.expandOutput')}>
          {customHeader}
          {outputBody}
          <FoldHint open={outputExpanded} lines={outputExpanded ? 0 : lineCount(displayedText) - lineCount(output)} />
        </summary>
      </details> : outputBody}
      {clipped && <small>{t('pi.outputTruncated')}</small>}
      {provider === 'codex' && typeof entry.message.exitCode === 'number' && <small>{t('pi.exitCode').replace('{code}', String(entry.message.exitCode))}</small>}
    </>}
    {blocks.map(({ block, index }) => {
      const key = `${entry.id}:${index}`;
      if (typeof block === 'string') return <Text key={key} text={block} complete={entry.complete} highlight cwd={cwd} />;
      if (block.type === 'thinking') {
        const initiallyOpen = thinkingVisibility === 'expanded';
        const thoughtId = initiallyOpen ? `${key}:collapsed` : key;
        const thought = disclosure(thoughtId, initiallyOpen);
        const thinking = String(block.thinking);
        return <details className="native-agent__thinking" key={key} {...thought} {...fold(thoughtId, thought.open)}>
          <summary>
            {thought.open ? <Text text={thinking} complete={entry.complete} highlight cwd={cwd} /> : `${t('pi.thinking')}…`}
            <FoldHint open={thought.open} lines={!thought.open && thinking.includes('\n') ? lineCount(thinking) : 0} />
          </summary>
        </details>;
      }
      if (block.type === 'toolCall') {
        const status = entry.message.stopReason === 'aborted' ? 'interrupted' : assistantFailure ? 'unknown' : 'pending';
        const call = disclosure(key);
        const args = displayValue(block.arguments ?? block.argumentsText, t);
        const name = String(block.name ?? t('pi.toolCall'));
        return <details className="native-agent__tool" data-tool={status} key={key} {...call} {...fold(key)}>
          <summary>{compact && !call.open
            ? <CompactToolHeader name={name} args={block.arguments} summary={args.slice(0, 100)} outcome={status} />
            : <><span className="native-agent__glyph">{toolGlyph[status]}</span><strong>{name}</strong>
              <span className="native-agent__keyarg">{args.slice(0, 100)}</span><FoldHint open={call.open} lines={call.open ? 0 : lineCount(args) - 1} /></>}
          </summary>
          {call.open && <pre>{args}</pre>}
        </details>;
      }
      if (block.type === 'image') {
        if (tool && compact && !expanded) return null;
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
  const argText = shell ? command : formatted?.summary ?? (read && typeof fields?.path === 'string'
    ? [fields.path, ...['offset', 'limit'].filter(k => typeof fields[k] === 'number').map(k => `${k}=${fields[k]}`)].join(' ')
    : fields ? String(Object.values(fields)[0] ?? '') : String(args ?? ''));
  const backgroundLaunch = provider === 'pi' && entry.message.toolName === 'Agent' && (entry.message.details as NativeBlock | undefined)?.status === 'background';
  const errorPreview = !compact && entry.message.isError ? (text.split(/\r?\n/).find(line => line.trim())?.trim() || errorMessage) : '';
  const prompt = entry.message.role === 'user';
  const style = prompt ? 'user' : custom ? 'custom' : summary ? 'summary' : 'plain';
  const tokens = entry.message.tokensBefore;
  const canBranch = provider === 'codex' ? !!entry.branch : provider === 'pi' && !answers && (prompt || entry.message.role === 'assistant'
    && entry.message.stopReason === 'stop' && !content.some(b => b?.type === 'toolCall'));
  const canRewind = branch && canBranch && !forkOnly && !latestReply;
  const choose = (adjacent: boolean) => { closeMenu(); branch?.(entry.id, adjacent); };
  const copy = (value: string) => {
    void navigator.clipboard.writeText(value).catch(() => {});
    closeMenu();
    menu?.owner.focus({ preventScroll: true });
  };
  const sample = !compact && outcome && !expanded && !formatted && !toolImages.length && !errorPreview
    ? read ? displayedText.slice(0, 480).split('\n', 3).join('\n') : displayedText.slice(-480).trimEnd().split('\n').slice(-3).join('\n') : '';
  const preview = !errorPreview && (formatted ? formatted.preview : sample && <pre className="native-agent__tool-tail">{sample}</pre>);
  const hiddenLines = !outcome || expanded || entry.message.truncated ? undefined : errorPreview ? lineCount(text) - 1
    : formatted ? formatted.hiddenLines : lineCount(displayedText) - lineCount(sample);
  const name = shell ? t('pi.role.bashExecution') : backgroundLaunch ? t('pi.agentLaunch') : String(entry.message.toolName ?? t('pi.tool'));
  const compactDetail = () => {
    if (typeof entry.message.exitCode === 'number') return t('pi.exitCode').replace('{code}', String(entry.message.exitCode));
    if (outcome !== 'success') return;
    if (formatted?.changes && !entry.message.truncated) return formatted.changes;
    if (!hiddenLines || hiddenLines < 1) return;
    const offset = fields?.offset;
    if (read && typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0
      && !(entry.message.details as NativeBlock | undefined)?.truncation && (typeof fields?.limit !== 'number' || hiddenLines <= fields.limit)) {
      return hiddenLines === 1 ? String(offset) : `${offset}–${offset + hiddenLines - 1}`;
    }
    return t(hiddenLines === 1 ? 'native.toolLine' : 'native.toolLines').replace('{count}', String(hiddenLines));
  };
  return <article className={`native-agent__entry native-agent__entry--${style}`} data-compact-tools={compact || undefined} data-entry={entry.id} {...(outcome && fold(entry.id))}
    data-menu-open={!!menu && visible || undefined} data-tool={outcome} tabIndex={0} aria-label={t('pi.message').replace('{role}', () => Object.hasOwn(roleKeys, String(entry.message.role)) ? t(roleKeys[String(entry.message.role)]) : String(entry.message.role))} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); openMenu(e.currentTarget, e.clientX, e.clientY); }} onKeyDown={e => {
    if (e.key === 'ContextMenu' || e.key === 'F10' && e.shiftKey) { e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); openMenu(e.currentTarget, r.left + 12, r.top + 12); }
  }}>
    {!large && customHeader}
    {summary ? <details className="native-agent__output pi-native__summary" {...disclosure(entry.id)} {...fold(entry.id)}>
      <summary>{summary}{typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 && <span> {t('pi.tokens').replace('{count}', tokens.toLocaleString())}</span>}
        <FoldHint open={expanded} lines={expanded ? 0 : lineCount(displayedText)} />
      </summary>
      {body}
    </details> : outcome ? <details className="native-agent__tool" {...disclosure(entry.id)}>
      <summary>
        {compact && !expanded
          ? <CompactToolHeader name={shell ? 'bash' : name} args={args} summary={argText || (name === 'webSearch' ? text : '')}
              outcome={outcome} detail={compactDetail()} background={backgroundLaunch} />
          : <>
            <span className="native-agent__glyph">{backgroundLaunch ? '↳' : toolGlyph[outcome]}</span>
            <strong>{name}</strong>
            <span className="native-agent__keyarg">{argText}</span><FoldHint open={expanded} lines={hiddenLines} />
            {!expanded && errorPreview && <span className="native-agent__error-preview">{errorPreview.slice(0, 200)}</span>}
          </>}
      </summary>
      {expanded && body}
    </details> : body}
    {peer && <details className="pi-native__peer-meta" {...disclosure(entry.id)}>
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
        {menu.selection && <button role="menuitem" onClick={() => copy(menu.selection)}>{t('pi.copySelection')}</button>}
        {onQuote && menu.selection.trim() && <button role="menuitem" onClick={() => { closeMenu(); onQuote(menu.selection); }}>{t('native.quote')}</button>}
        <button role="menuitem" onClick={() => copy(text)}>{t('pi.copyMarkdown')}</button>
        <button role="menuitem" onClick={() => copy(menu.text)}>{t('pi.copyText')}</button>
        {!readOnly && entry.complete && (prompt || entry.message.role === 'assistant') && <>
          <hr />
          <button role="menuitem" disabled={!branch || !canBranch} title={!canBranch ? t('native.branchBoundary') : !branch ? t('native.branchUnavailable') : undefined} onClick={() => choose(true)}>{t('native.fork')}</button>
          {!latestReply && <button role="menuitem" disabled={!canRewind} title={!canBranch ? t('native.branchBoundary') : !canRewind ? t('native.branchUnavailable') : undefined} onClick={() => setMenu({ ...menu, confirm: true })}>{t('native.rewind')}</button>}
        </>}
      </>}
    </NativePopup>}
  </article>;
});
