/** Main owns conversation/lifetime; this document owns only transient presentation. */
import { Component, Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { PaneId, SplitNode, SurfaceRef } from '../../../shared/types';
import type { PiSubagent } from '../../../shared/pi-native-subagents';
import type { PiModel, PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { isNativeAgent, type NativeAgent, type NativeBlock, type NativeContext, type NativeEntry } from '../../../shared/native-agent';
import NativeComposer, { promptText } from './NativeComposer';
import { NativeSteers, answersHeader, nativeContext, slashName } from './native-steers';
import NativeSteerList from './NativeSteerList';
import NativeModelPicker from './NativeModelPicker';
import { NativeHistory } from './NativeHistory';
import { resumeNative } from './resume-native';
import { branchNative, restoreBranchDraft } from './native-branch';
import type { CodexBridge, CodexSnapshot } from '../../../shared/codex-native-state';
import { renderPiMarkdown } from '../PiNative/pi-markdown';
import { NativeTargetPath, useNativeLinks } from './NativeLinks';
import { nativeToolOutput } from './NativeToolOutput';
import { useStore } from '../../store';
import { isCurrentPiPresentation, piNoticeText, piPresentation } from '../../utils/pi-native-presentation';
import { makeT, useT, type TranslationKey, type Translator } from '../../i18n';
import PiImage from '../PiNative/PiImage';
import PiSubagents, { ChildActions, PiSubagentDetails } from '../PiNative/PiSubagents';
import PiPopup from '../PiNative/PiPopup';
import PiDialogs from '../PiNative/PiDialogs';
import PiQuestions from '../PiNative/PiQuestions';
import { attachPi } from '../PiNative/attach-pi';
import { piBridge, startNativePi } from '../PiNative/open-pi';
import { attachCodex, startNativeCodex } from '../CodexNative/open-codex';
import { CodexControls, CodexRequests } from '../CodexNative/CodexControls';
import '../../styles/pi-native.css';

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const roleKeys: Record<string, TranslationKey> = {
  user: 'pi.role.user', assistant: 'pi.role.assistant', toolResult: 'pi.role.toolResult', bashExecution: 'pi.role.bashExecution',
  compactionSummary: 'pi.role.compactionSummary', branchSummary: 'pi.role.branchSummary', custom: 'pi.role.custom',
};
const notificationKeys: Record<string, TranslationKey> = {
  info: 'pi.notification.info', warning: 'pi.notification.warning', error: 'pi.notification.error',
};
const thinkingKeys: Record<string, TranslationKey> = {
  off: 'pi.thinking.off', minimal: 'pi.thinking.minimal', low: 'pi.thinking.low', medium: 'pi.thinking.medium',
  high: 'pi.thinking.high', xhigh: 'pi.thinking.xhigh', max: 'pi.thinking.max',
};
function thinkingText(level: string, t: Translator): string {
  return Object.hasOwn(thinkingKeys, level) ? t(thinkingKeys[level]) : level;
}

export function plainStatus(text: string): string {
  // Strip terminal control sequences, including OSC hyperlinks, without interpreting HTML.
  // eslint-disable-next-line no-control-regex -- Terminal controls must be removed from extension text.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}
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
function questionNotificationText(message: string, kind: string, t: Translator): string {
  // Only the launch-local wmux-ask warning is app-owned; other extension text stays verbatim.
  return kind === 'warning' && message === 'Pi still has queued messages. If you stopped Pi, send a message to resume before switching branches.'
    ? t('pi.questions.error.queuedMessages') : message;
}

/** Seed from the pre-send transcript once. Later echoes may contain expanded templates instead of the typed command. */
function resumedInputs(entries: NativeEntry[]) {
  const items: string[] = [];
  for (const { message } of entries) {
    if (message.role !== 'user' || message.display === false) continue;
    const { content } = message;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.flatMap(block =>
      block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '';
    if (!text.trim() || answersHeader.test(text)) continue;
    const skill = /^<skill name="([\w.:-]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]*))?$/.exec(text);
    items.push(skill ? `/skill:${skill[1]}${skill[2] ? ' ' + skill[2] : ''}` : text);
  }
  return items;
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
  const html = useMemo(() => renderPiMarkdown(text, complete && highlight, cwd), [text, complete, highlight, cwd]);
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

type BranchAction = (entryId: string, adjacent: boolean) => void;
const Entry = memo(function Entry({ entry, surfaceId, visible, executions, provider, cwd, branch, latestReply }: {
  entry: NativeEntry; surfaceId: string; visible: boolean; executions: Set<string>; provider: NativeAgent; cwd?: string;
  branch?: BranchAction; latestReply: boolean;
}) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number; owner: HTMLElement; selection: string; text: string; confirm?: boolean }>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useEffect(() => { if (!visible) closeMenu(); }, [visible, closeMenu]);
  const state = piPresentation(surfaceId);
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
  const imageCount = provider === 'codex' && entry.message.role === 'user' && typeof entry.message.imageCount === 'number' ? entry.message.imageCount : 0;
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
      {imageCount > 0 && <span className="pi-native__args">🖼 × {imageCount}</span>}
      {answers ? <AnswerRail answers={answers} />
        : text && !inlineText && (literal ? <pre>{output}</pre> : <Text text={output} complete={entry.complete} highlight={!tool} cwd={cwd} />)}
      {provider === 'codex' && typeof entry.message.exitCode === 'number' && <small>{t('pi.exitCode').replace('{code}', String(entry.message.exitCode))}</small>}
      {large && <button aria-expanded={outputExpanded} onClick={toggleOutput}>{outputExpanded ? t('pi.collapseOutput') : t('pi.expandOutput')}</button>}
    </>}
    {blocks.map(({ block, index }) => {
      const key = `${entry.id}:${index}`;
      if (typeof block === 'string') return <Text key={key} text={block} complete={entry.complete} highlight cwd={cwd} />;
      if (block.type === 'thinking') return <details className="pi-native__thinking" key={key} open={state.expanded.has(key)} onToggle={e => {
        toggle(key, e.currentTarget.open); refresh(n => n + 1);
      }}>
        <summary>{t('pi.thinking')}</summary>
        {state.expanded.has(key) && <Text text={String(block.thinking)} complete={entry.complete} highlight cwd={cwd} />}
      </details>;
      if (block.type === 'toolCall') {
        const args = block.arguments === undefined ? displayValue(block.argumentsText, t) : displayValue(block.arguments, t);
        const status = entry.message.stopReason === 'aborted' ? 'interrupted' : assistantFailure ? 'unknown' : 'pending';
        return <details className="pi-native__tool" data-tool={status} key={key} open={state.expanded.has(key)} onToggle={e => toggle(key, e.currentTarget.open)}><summary><span className="pi-native__glyph">{toolGlyph[status]}</span><strong>{String(block.name ?? t('pi.toolCall'))}</strong><span className="pi-native__keyarg">{args.slice(0, 100)}</span><span className="pi-native__chevron">›</span></summary><pre>{args}</pre></details>;
      }
      if (block.type === 'image') {
        const src = piImageSource(block);
        const image = src ? <PiImage key={key} src={src} visible={visible} /> : <span key={key}>{t('pi.unsupportedImage')}</span>;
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
  const canBranch = provider === 'codex' ? !!entry.branch : !answers && (prompt || entry.message.role === 'assistant'
    && entry.message.stopReason === 'stop' && !content.some(b => b?.type === 'toolCall'));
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
      <summary onClick={e => {
        const selection = window.getSelection();
        if (e.detail && selection && !selection.isCollapsed && e.currentTarget.contains(selection.anchorNode)) e.preventDefault();
      }}>
        <span className="pi-native__glyph">{backgroundLaunch ? '↳' : toolGlyph[outcome]}</span>
        <strong>{backgroundLaunch ? t('pi.agentLaunch') : String(entry.message.toolName ?? t('pi.tool'))}</strong>
        <span className="pi-native__keyarg" title={argText.slice(0, 2400)}>{argText}</span><span className="pi-native__chevron">›</span>
        {errorPreview && <span className="pi-native__error-preview" title={errorPreview}>{errorPreview.slice(0, 200)}</span>}
      </summary>
      {body}
    </details> : body}
    {peer && <details className="pi-native__peer-meta" open={expanded} onToggle={e => toggle(entry.id, e.currentTarget.open)}>
      <summary>{t('pi.subagents.metadata')}{peer.replyTo && ` · ↩ ${peer.replyTo}`}</summary>
      <pre>{peer.metadata}</pre>
    </details>}
    {preview}
    {toolImages}
    {menu && visible && <PiPopup anchor={menu} close={closeMenu} role={menu.confirm ? 'alertdialog' : 'menu'} label={t('pi.messageActions')}>
      {menu.confirm ? <>
        <p>{t(prompt ? 'native.rewindPrompt' : 'native.rewindReply')} {t('native.rewindKept')}</p>
        <button onClick={closeMenu}>{t('pi.dialog.cancel')}</button>
        <button disabled={!branch || !canBranch || latestReply} onClick={() => choose(false)}>{t('native.rewindConfirm')}</button>
      </> : <>
        {[...(menu.selection ? [[t('pi.copySelection'), menu.selection]] : []), [t('pi.copyMarkdown'), text], [t('pi.copyText'), menu.text]].map(([label, value]) => <button key={label} role="menuitem" onClick={() => { void navigator.clipboard.writeText(value).catch(() => {}); closeMenu(); menu.owner.focus({ preventScroll: true }); }}>{label}</button>)}
        {entry.complete && (prompt || entry.message.role === 'assistant') && <>
          <hr />
          <button role="menuitem" disabled={!branch || !canBranch} title={!canBranch ? t('native.branchBoundary') : !branch ? t('native.branchUnavailable') : undefined} onClick={() => choose(true)}>{t('native.fork')}</button>
          {!latestReply && <button role="menuitem" disabled={!branch || !canBranch} title={!canBranch ? t('native.branchBoundary') : !branch ? t('native.branchUnavailable') : undefined} onClick={() => setMenu({ ...menu, confirm: true })}>{t('native.rewind')}</button>}
        </>}
      </>}
    </PiPopup>}
  </article>;
});

export type PiPaneProps = { surface: SurfaceRef; visible?: boolean; bridge?: PiNativeBridge };
type PaneProps = { surface: SurfaceRef; visible?: boolean; focused?: boolean; onForkPane?: (pane: PaneId) => void };
type ContentProps = PaneProps & ({ provider: 'pi'; bridge: PiNativeBridge } | { provider: 'codex'; bridge: CodexBridge });
class PaneErrorBoundary extends Component<{ children: ReactNode; t: Translator; provider: NativeAgent }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    const { t, provider } = this.props;
    return this.state.failed ? <section className="pi-native pi-native__render-error" aria-label={t(provider === 'pi' ? 'pi.title' : 'codex.title')}>
      <p role="alert">{t(provider === 'pi' ? 'pi.renderError' : 'codex.renderError')}</p>
      <button onClick={() => this.setState({ failed: false })}>{t('pi.retryDisplay')}</button>
      <p>{t(provider === 'pi' ? 'pi.sessionUnaffected' : 'codex.sessionUnaffected')}</p>
    </section> : this.props.children;
  }
}
export function PiNativePane({ bridge = piBridge(), ...props }: PiPaneProps) {
  const t = useT();
  return <PaneErrorBoundary key={props.surface.id} provider="pi" t={t}><NativeContent {...props} provider="pi" bridge={bridge} /></PaneErrorBoundary>;
}
export default function NativePane(props: PaneProps) {
  const t = useT();
  const provider = props.surface.type === 'codex' ? 'codex' : 'pi';
  return <PaneErrorBoundary key={`${provider}:${props.surface.id}`} provider={provider} t={t}>
    {provider === 'pi' ? <NativeContent {...props} provider="pi" bridge={piBridge()} /> : <NativeContent {...props} provider="codex" bridge={window.wmux.codexNative as CodexBridge} />}
  </PaneErrorBoundary>;
}
function attachConversation(
  props: ContentProps,
  receive: (snapshot: PiNativeSnapshot | CodexSnapshot) => void,
  failure: (error: unknown) => void,
) {
  const { id } = props.surface;
  const { setSidebarSubagents } = useStore.getState();
  const p = piPresentation(id);
  const steers = p.steers ??= new NativeSteers(id, p);
  let previous: PiSubagent[] | undefined;
  const publish = (next: PiNativeSnapshot | CodexSnapshot) => {
    const agents = next.phase === 'live' ? next.projection.subagents : undefined;
    if (agents !== previous) {
      previous = agents;
      setSidebarSubagents(id, (agents ?? []).flatMap(({ id, name, status }, index) =>
        status === 'active' || status === 'accepted' ? [{ id, name: name?.trim(), ordinal: index + 1, status }] : []));
    }
    if (p.branchDraft && (p.branchDraft.generation !== next.generation || p.branchDraft.conversation !== nativeContext(next).conversation)) p.branchDraft = undefined;
    steers.observe(props, next);
    receive(next);
  };
  const failed = (error: unknown) => {
    steers.pause(); steers.detach(props);
    previous = undefined;
    setSidebarSubagents(id, []);
    failure(error);
  };
  const detach = props.provider === 'pi'
    ? attachPi(props.bridge, id, publish, failed)
    : attachCodex(props.bridge, id, publish, failed);
  return () => { steers.detach(props); detach(); setSidebarSubagents(id, []); };
}

/** Zoom removes sibling panes from React, but their runtimes still report child activity. */
export function ZoomedOutAgents({ tree, zoomed }: { tree: SplitNode; zoomed: PaneId }) {
  if (tree.type === 'branch') return <>{tree.children.map((child, i) => <ZoomedOutAgents key={i} tree={child} zoomed={zoomed} />)}</>;
  if (tree.paneId === zoomed) return null;
  return <>{tree.surfaces.map(surface => isNativeAgent(surface.type) && <BackgroundAgent key={surface.id} surface={surface} />)}</>;
}

function BackgroundAgent({ surface }: PaneProps) {
  useEffect(() => attachConversation(surface.type === 'pi'
    ? { surface, provider: 'pi', bridge: piBridge() }
    : { surface, provider: 'codex', bridge: window.wmux.codexNative }, () => {}, () => {}), [surface.id, surface.type]);
  return null;
}

function NativeContent(props: ContentProps) {
  const { surface, visible = true, provider } = props;
  const bridge = props.provider === 'pi' ? props.bridge : undefined;
  const codexBridge = props.provider === 'codex' ? props.bridge : undefined;
  const t = useT();
  const id = surface.id;
  const fontFamily = useStore(s => s.terminalPrefs.fontFamily);
  const fontSize = useStore(s => s.terminalPrefs.fontSize);
  const presentation = piPresentation(id);
  const [snapshot, setSnapshot] = useState<PiNativeSnapshot | CodexSnapshot>();
  const piSnapshot = provider === 'pi' ? snapshot as PiNativeSnapshot | undefined : undefined;
  const codexSnapshot = provider === 'codex' ? snapshot as CodexSnapshot | undefined : undefined;
  const latestSnapshot = useRef<PiNativeSnapshot | CodexSnapshot | undefined>(undefined);
  const currentGeneration = useRef<string | undefined>(undefined);
  currentGeneration.current = snapshot?.generation;
  const conversation = codexSnapshot ? JSON.stringify([codexSnapshot.generation, codexSnapshot.projection.threadId ?? null])
    : piSnapshot?.projection.conversation ?? snapshot?.generation;
  const inputEpoch = piSnapshot ? piSnapshot.projection.inputEpoch ?? piSnapshot.generation : conversation;
  if (inputEpoch && presentation.inputEpoch !== inputEpoch) {
    if (presentation.recall && presentation.draft === presentation.recall.items[presentation.recall.index]) presentation.draft = '';
    presentation.inputEpoch = inputEpoch;
    presentation.recall = undefined;
    presentation.inputHistory = undefined;
  }
  if (conversation && presentation.subagents?.generation !== conversation) {
    if (presentation.subagents) {
      presentation.expanded.clear();
      presentation.dialogs.clear();
      presentation.dialogNotice = '';
      presentation.screenshots = undefined;
      presentation.anchor = undefined;
      presentation.top = 0;
      presentation.follow = true;
      if (provider === 'codex') presentation.promptNotice = '';
    }
    presentation.subagents = { generation: conversation, expanded: false, order: [], listTop: 0, scroll: new Map() };
  }
  const restored = presentation.branchDraft;
  if (restored && snapshot && restored.generation === snapshot.generation && restored.conversation === nativeContext(snapshot).conversation) {
    if (restored.keptImages) presentation.screenshots = restored.keptImages;
    else restoreBranchDraft(presentation, restored);
    presentation.branchDraft = undefined;
  }
  const steers = presentation.steers;
  const subagents = presentation.subagents;
  const childSelected = !!subagents?.selected;
  const tail = useRef<HTMLDivElement>(null);
  const auxiliary = useRef<HTMLDivElement>(null);
  const focusQuestion = useRef(false);
  const [notice, setNotice] = useState('');
  const [, refreshPresentation] = useState(0);
  const refresh = () => refreshPresentation(n => n + 1);
  const [models, setModels] = useState<PiModel[]>([]);
  const [picker, setPicker] = useState<{ kind: 'model' | 'thinking'; x: number; y: number; owner: HTMLElement; context: NativeContext }>();
  const closePicker = useCallback(() => setPicker(undefined), []);
  const [selectionPending, setSelectionPending] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const [questionPanelFull, setQuestionPanelFull] = useState(false);
  const editor = useRef<HTMLTextAreaElement | HTMLDivElement>(null);
  // Match the inherited line height, vertical padding and top border in pi-native.css.
  const lineHeight = (fontSize || 13) * 1.6;
  const editorChrome = 2 * 6 + 1;
  const minEditor = Math.ceil(lineHeight) + editorChrome;
  const [editorHeight, setEditorHeight] = useState(minEditor);
  const maxEditor = () => Math.max(minEditor, Math.floor((pane.current?.clientHeight || 600) * .4));
  const resizeEditor = (height: number) => {
    const next = Math.min(maxEditor(), height);
    if (next <= minEditor) { resetEditor(); return; }
    presentation.editorHeight = next;
    setEditorHeight(next);
  };
  useEffect(() => { if (!visible) closePicker(); }, [visible, closePicker]);
  useEffect(() => { closePicker(); setSelectionPending(false); setModels([]); }, [snapshot?.generation, conversation, closePicker]);
  const startResize = (e: PointerEvent<HTMLElement>) => {
    e.preventDefault(); const owner = e.currentTarget; const start = e.clientY; const height = editorHeight; owner.setPointerCapture(e.pointerId);
    // A click or a sideways wobble on the resize edge must not pin the auto-fit height.
    let dragging = false;
    owner.onpointermove = ev => {
      const delta = start - ev.clientY;
      if (!dragging && Math.abs(delta) < 4) return;
      dragging = true;
      resizeEditor(height + delta);
    };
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
  useEffect(() => { setFollowing(presentation.follow); }, [conversation, presentation]);
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setNotice('');
    const receive = (next: PiNativeSnapshot | CodexSnapshot) => { latestSnapshot.current = next; setSnapshot(next); };
    return attachConversation(props, receive, error => { if (provider === 'codex') setNotice(String(error)); });
  }, [props.bridge, provider, id, presentation.startRevision]);
  const position = () => {
    const el = log.current;
    if (!el || !visible || presentation.subagents?.selected || !el.clientHeight || el.hasAttribute('data-history')) return;
    if (presentation.follow) { el.scrollTop = el.scrollHeight; return; }
    const anchor = presentation.anchor && Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(row => row.dataset.entry === presentation.anchor?.id);
    el.scrollTop = anchor && presentation.anchor
      ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - presentation.anchor.offset
      : presentation.top;
  };
  useLayoutEffect(position, [snapshot, visible, editorHeight, notice, childSelected]);
  useLayoutEffect(() => {
    if (!childSelected && visible && focusQuestion.current) {
      focusQuestion.current = false;
      const requestRoot = provider === 'pi' ? auxiliary.current : tail.current;
      const question = requestRoot?.querySelector<HTMLElement>('.pi-native__dialog :is(input,textarea,select,button):not(:disabled)');
      question?.scrollIntoView({ block: 'nearest' });
      question?.focus({ preventScroll: true });
    }
  }, [childSelected, visible]);
  const fitEditor = () => {
    const el = editor.current;
    if (!el || !visible || presentation.subagents?.selected) return;
    let height = presentation.editorHeight;
    if (height === undefined) {
      // Measure at full width: a temporary scrollbar would wrap a nearly full line.
      el.style.overflowY = 'hidden';
      el.style.height = '0px';
      height = Math.min(el.scrollHeight + 1, Math.ceil(10 * lineHeight) + editorChrome);
      el.style.height = '100%';
      el.style.overflowY = '';
    }
    setEditorHeight(Math.max(minEditor, Math.min(maxEditor(), height)));
  };
  const resetEditor = () => { presentation.editorHeight = undefined; fitEditor(); };
  useLayoutEffect(fitEditor, [presentation.draft, presentation.screenshots, visible, presentation, presentation.editorHeight, childSelected, fontSize, fontFamily]);
  useLayoutEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { fitEditor(); position(); if (presentation.subagents?.selected) refreshPresentation(n => n + 1); });
    observer.observe(el);
    if (log.current) observer.observe(log.current);
    if (pane.current) observer.observe(pane.current);
    return () => observer.disconnect();
  }, [id, visible, fontSize, fontFamily]);
  const action = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { setNotice(String(e)); } };
  const commands = async () => {
    const observed = latestSnapshot.current;
    if (!observed || observed.phase !== 'live') return [];
    const list = await props.bridge.commands(id, nativeContext(observed));
    const local = [{ name: 'model', description: t('native.modelCommand'), source: 'wmux' }];
    if (provider === 'pi') local.push({ name: 'copy', description: t('pi.copyMarkdown'), source: 'wmux' });
    return [...local, ...list.filter(c => !local.some(item => item.name === c.name))];
  };
  const changingSession = provider === 'pi' && (presentation.commandPending?.name === 'new' || presentation.commandPending?.name === 'reload');
  const history = () => presentation.inputHistory ?? resumedInputs(snapshot?.projection.entries ?? []);
  const send = async () => {
    if (presentation.branching || changingSession) return;
    if (steers?.editing) { steers.finishEdit(true); return; }
    const { draft, screenshots = [] } = presentation;
    const files = screenshots.map(s => s.file);
    if (childSelected || presentation.promptPending || (!draft.trim() && !files.length) || snapshot?.phase !== 'live') return;
    const remember = () => {
      if (presentation.inputEpoch !== inputEpoch || !draft.trim() || answersHeader.test(draft)) return;
      (presentation.inputHistory ??= history()).push(draft);
    };
    const command = slashName(draft);
    if (command) {
      if (files.length || steers?.items.length) {
        presentation.promptNotice = { key: files.length ? 'native.commandImages' : 'native.commandBusy' }; refresh(); return;
      }
      if (presentation.commandPending) return;
      const pending = presentation.commandPending = { name: command, generation: snapshot.generation, draftEdited: false };
      const previousHeight = presentation.editorHeight;
      presentation.draft = '';
      presentation.editorHeight = undefined;
      presentation.promptNotice = '';
      refresh();
      try {
        if (command === 'model') {
          const button = pane.current?.querySelector<HTMLButtonElement>('.pi-native__model');
          if (button && !button.disabled && draft.trim() === '/model') button.click();
          else throw Error(t('native.modelUnavailable'));
        } else if (provider === 'pi' && command === 'copy') {
          if (draft.trim() !== '/copy') throw Error('Usage: /copy');
          const reply = snapshot.projection.entries.findLast(entry => entry.message.role === 'assistant' && entry.message.display !== false && rawPiText(entry, t).trim());
          if (!reply) throw Error('No assistant message to copy');
          await navigator.clipboard.writeText(rawPiText(reply, t));
        } else await props.bridge.command(id, nativeContext(snapshot), draft);
        if (presentation.commandPending !== pending) return;
        remember();
        if (!pending.draftEdited) {
          presentation.promptNotice = command === 'model' || provider === 'pi' && (command === 'session' || command === 'new')
            ? '' : { key: 'native.commandDone' };
        }
      } catch (error) {
        if (presentation.commandPending !== pending) return;
        if (!pending.draftEdited && !presentation.draft && !presentation.screenshots?.length && !steers?.editing) {
          presentation.draft = draft;
          presentation.editorHeight ??= previousHeight;
        }
        presentation.promptNotice = String(error);
      } finally {
        if (presentation.commandPending === pending) presentation.commandPending = undefined;
        presentation.onPromptSettled?.();
      }
      return;
    }
    if (steers && (busy || steers.items.length)) {
      const current = latestSnapshot.current;
      if (!current || current.generation !== snapshot.generation || nativeContext(current).turnId !== nativeContext(snapshot).turnId
          || nativeContext(current).conversation !== nativeContext(snapshot).conversation) {
        presentation.promptNotice = { key: 'codex.turnChanged' }; refresh(); return;
      }
      presentation.inputHistory ??= history();
      steers.add(); return;
    }
    presentation.promptPending = true;
    presentation.promptNotice = '';
    refreshPresentation(n => n + 1);
    const sent = promptText(draft, screenshots);
    const sameConversation = () => isCurrentPiPresentation(id, presentation) && presentation.subagents?.generation === conversation;
    // Pi text commands can themselves change the conversation before their reply arrives.
    const acceptsReply = () => provider === 'pi' && !files.length ? isCurrentPiPresentation(id, presentation) : sameConversation();
    try {
      let images: Uint8Array[] | undefined;
      if (files.length) {
        try { images = await Promise.all(files.map(async file => new Uint8Array(await file.arrayBuffer()))); }
        catch { if (sameConversation()) presentation.promptNotice = { key: 'native.screenshotInvalid' }; return; }
        if (!sameConversation() || !files.every(file => presentation.screenshots?.some(s => s.file === file))) return;
      }
      if (props.provider === 'pi') {
        const disposition = images ? await props.bridge.prompt(id, sent, { images, generation: snapshot.generation, conversation: conversation! })
          : await props.bridge.prompt(id, sent);
        if (!acceptsReply()) return;
        presentation.promptNotice = { key: `pi.accepted.${disposition}` };
        if (images && disposition === 'handled') return;
      } else {
        const observed = codexSnapshot!;
        const latest = latestSnapshot.current as CodexSnapshot | undefined;
        // Never reinterpret an idle submit or an old turn's steer against a newer turn.
        if (latest?.generation !== observed.generation || latest.phase !== 'live'
          || latest.projection.threadId !== observed.projection.threadId || latest.projection.turnId !== observed.projection.turnId) {
          presentation.promptNotice = { key: 'codex.turnChanged' };
          return;
        }
        if (images) await props.bridge.prompt(id, observed.generation, sent, observed.projection.turnId, images);
        else await props.bridge.prompt(id, observed.generation, sent, observed.projection.turnId);
        const current = latestSnapshot.current as CodexSnapshot | undefined;
        if (!sameConversation() || current?.generation !== observed.generation || current.projection.threadId !== observed.projection.threadId) return;
        presentation.promptNotice = { key: 'codex.accepted' };
      }
      remember();
      const remaining = presentation.screenshots?.filter(s => !files.includes(s.file));
      // A screenshot pasted while a text-only prompt is in flight outlives that text.
      if (presentation.draft === draft) {
        presentation.draft = '';
        presentation.editorHeight = undefined;
        presentation.screenshots = remaining?.length ? remaining.map(s => ({ ...s, offset: 0 })) : undefined;
      } else if (files.length) {
        presentation.screenshots = remaining?.length ? remaining : undefined;
      }
    } catch (e) {
      if (!acceptsReply()) return;
      presentation.promptNotice = String(e);
    } finally {
      if (isCurrentPiPresentation(id, presentation)) {
        presentation.promptPending = false;
        presentation.onPromptSettled?.();
      }
    }
  };
  useEffect(() => {
    const accepted = presentation.promptNotice;
    if (!accepted || typeof accepted === 'string') return;
    const timer = setTimeout(() => {
      if (presentation.promptNotice === accepted) { presentation.promptNotice = ''; refreshPresentation(n => n + 1); }
    }, 3500);
    return () => clearTimeout(timer);
  }, [presentation, presentation.promptNotice]);
  const target = snapshot?.target ?? (provider === 'pi' ? surface.piTarget : surface.codexTarget);
  const projection = piSnapshot?.projection;
  const inlineNotices = new Map<string | undefined, ReactNode[]>();
  for (const n of projection?.notifications ?? []) {
    const rows = inlineNotices.get(n.after) ?? [];
    const label = Object.hasOwn(notificationKeys, n.kind) ? t(notificationKeys[n.kind]) : n.kind;
    rows.push(<div key={n.id} className="pi-native__info" data-kind={n.kind}>
      {n.kind !== 'info' && `${label}: `}{questionNotificationText(n.message, n.kind, t)}
    </div>);
    inlineNotices.set(n.after, rows);
  }
  const busy = projection?.busy || !!codexSnapshot?.projection.turnId;
  const activity = presentation.promptPending ? t('pi.submitting') : busy ? t(provider === 'pi' ? 'pi.working' : 'codex.workingSteer') : undefined;
  const requests = provider === 'pi' ? (projection?.dialogs.length ?? 0) + (projection?.questions?.length ?? 0) : codexSnapshot?.projection.requests.length ?? 0;
  const branch = useCallback<BranchAction>((entryId, adjacent) => {
    const current = latestSnapshot.current;
    if (!current?.target || current.phase !== 'live' || current.generation !== currentGeneration.current || !isCurrentPiPresentation(id, presentation)) return;
    void branchNative(provider, props.bridge, id, current.target, nativeContext(current), entryId, adjacent, props.onForkPane)
      .catch(error => setNotice(String(error)));
  }, [provider, props.bridge, props.onForkPane, id, presentation]);
  const branchReady = snapshot?.phase === 'live' && !busy && !requests && !presentation.promptPending && !presentation.commandPending && !presentation.branching && !steers?.items.length;
  const lastMessage = snapshot?.projection.entries.findLast(e => e.message.role === 'user' || e.message.role === 'assistant');
  const observedSubagents = useMemo(() => {
    const priority = { failed: 0, active: 1, accepted: 2, unknown: 2, completed: 3, stopped: 3 };
    return (snapshot?.projection.subagents ?? []).map(agent => snapshot?.phase !== 'live' && (agent.status === 'active' || agent.status === 'accepted') ? { ...agent, status: 'unknown' as const } : agent)
      .sort((a, b) => priority[a.status] - priority[b.status]);
  }, [snapshot?.projection.subagents, snapshot?.phase]);
  if (subagents?.selected) {
    const selected = subagents.selected;
    const ids = new Set(observedSubagents.map(agent => agent.id));
    if (selected.startsWith('child:') && !ids.has(selected)) {
      subagents.selected = observedSubagents.find(a => a.token === selected.slice(6))?.id ?? selected;
    }
    // Preserve reading order, not retired aliases. Only a missing selection needs a Back row.
    const retained = subagents.order.filter(id => ids.delete(id) || id === subagents.selected);
    subagents.order = [...retained, ...ids];
  }
  const selectedChild = childSelected ? observedSubagents.find(a => a.id === subagents?.selected) : undefined;
  const navigateChild = (selected?: string) => {
    if (!subagents) return;
    closePicker();
    if (selected && !subagents.selected) {
      subagents.order = observedSubagents.map(a => a.id);
      subagents.tailHeight = tail.current?.getBoundingClientRect().height;
      subagents.nonEditorTailHeight = Math.max(0, (subagents.tailHeight ?? editorHeight + 40) - editorHeight);
      subagents.expanded = true;
    }
    if (!selected) focusQuestion.current = snapshot?.phase === 'live' && requests > 0;
    subagents.selected = selected;
    refreshPresentation(n => n + 1);
  };
  // Keep the Set stable across streamed text updates so completed rows stay memoized.
  const executionIds = useMemo(() => JSON.stringify((snapshot?.projection.entries ?? [])
    .filter(e => e.message.role === 'toolResult' && typeof e.message.toolCallId === 'string')
    .map(e => e.message.toolCallId)), [snapshot?.projection.entries]);
  const executions = useMemo(() => new Set<string>(JSON.parse(executionIds)), [executionIds]);
  const currentPicker = () => isCurrentPiPresentation(id, presentation) && snapshot?.generation === currentGeneration.current
    && presentation.subagents?.generation === conversation;
  const mutate = async (fn: () => Promise<unknown>) => {
    setSelectionPending(true);
    try { await fn(); } catch (e) { if (currentPicker()) setNotice(String(e)); }
    finally { if (currentPicker()) setSelectionPending(false); }
  };
  const openPicker = (kind: 'model' | 'thinking', owner: HTMLElement) => {
    if (!piSnapshot || piSnapshot.phase !== 'live') return;
    const rect = owner.getBoundingClientRect();
    setPicker({ kind, owner, context: nativeContext(piSnapshot), x: rect.right - (kind === 'model' ? 360 : 240), y: rect.top - 4 });
    if (kind === 'model') {
      setModels([]);
      void mutate(async () => {
        const available = await bridge!.models(id);
        if (currentPicker()) setModels(available);
      });
    }
  };
  const failure = (presentation.startError || piSnapshot?.error)?.replace(/^(?:Error: )?(?:Error invoking remote method '(?:pi|codex)-native:start': )?(?:Error: )?/, '');
  const savedSession = provider === 'pi' ? surface.piSessionFile : surface.codexSessionId;
  const showHistory = visible && !childSelected && branchReady && !presentation.startPending && !failure && !savedSession
    && !piSnapshot?.sessionFile && !codexSnapshot?.sessionId && !snapshot.projection.entries.length && !projection?.hasCommandOutput
    && !observedSubagents.some(child => child.status === 'accepted' || child.status === 'active');
  const loadHistory = useCallback((allFolders: boolean) => {
    const current = latestSnapshot.current;
    if (!current || current.phase !== 'live') return Promise.resolve([]);
    return props.bridge.recent(id, nativeContext(current), allFolders);
  }, [props.bridge, id]);
  useLayoutEffect(() => {
    if (!props.focused || !visible || childSelected || presentation.branching || requests) return;
    const active = document.activeElement;
    if (!active || active === document.body || active.closest('[data-hidden-layer]')) editor.current?.focus({ preventScroll: true });
  }, [props.focused, visible, childSelected, presentation.branching, requests, snapshot?.phase]);
  const start = (mode: 'new' | 'retry') => props.provider === 'pi'
    ? startNativePi(id, mode, undefined, props.bridge)
    : startNativeCodex(id, mode, undefined, props.bridge);
  const stats = projection?.stats;
  const numeric = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const context = stats?.contextUsage;
  const links = useNativeLinks(id, provider, snapshot?.phase === 'live' ? nativeContext(snapshot) : undefined, visible && !childSelected && !questionPanelFull);
  return <section {...links.handlers} ref={pane} className="pi-native" inert={questionPanelFull} style={{ fontFamily: fontFamily || undefined, fontSize: fontSize || 13 }} data-native-pi={provider === 'pi' ? '' : undefined} data-native-codex={provider === 'codex' ? '' : undefined} data-child-view={childSelected || undefined} aria-label={t(provider === 'pi' ? 'pi.title' : 'codex.title')} onKeyDown={e => {
    if (childSelected && e.altKey && e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !picker && !(e.target as Element).closest('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"]')) {
      e.preventDefault(); e.stopPropagation(); navigateChild();
    }
  }} onAuxClick={e => { if ((e.target as Element).closest('a')) e.preventDefault(); }}>
    {links.overlays}
    {presentation.branching && <div role="status" className="pi-native__notice">{t('native.branchBusy')}</div>}
    {!childSelected && !presentation.branching && !snapshot && !savedSession && !presentation.startError && <button disabled={presentation.startPending} onClick={() => void start('new')}>{t(provider === 'pi' ? 'pi.start' : 'codex.start')}</button>}
    {!childSelected && !presentation.branching && (presentation.startError || snapshot?.phase === 'failed' || snapshot?.phase === 'stopped' || !snapshot && savedSession) && <div className="pi-native__notice">
      {(savedSession || presentation.startMode !== 'history') && <button disabled={presentation.startPending} onClick={() => void start('retry')}>{t(provider === 'pi' ? 'pi.retry' : 'codex.retry')}</button>}
      <button disabled={presentation.startPending} onClick={() => void start('new')}>{t(provider === 'pi' ? 'pi.startNew' : 'codex.startNew')}</button>
    </div>}
    {[failure, notice, presentation.promptNotice].map((notice, index) => {
      if (!notice) return null;
      const text = provider === 'pi' || typeof notice !== 'string' ? piNoticeText(notice, t) : notice;
      return <div key={index} role="status" className="pi-native__notice">{childSelected ? t('pi.parentNotice').replace('{notice}', () => text) : text}</div>;
    })}
    {childSelected && subagents && <PiSubagentDetails surface={id} bridge={bridge} generation={piSnapshot?.phase === 'live' ? piSnapshot.generation : undefined} state={subagents} visible={visible} agent={selectedChild} />}
    <div hidden={childSelected} className="pi-native__log" ref={log} data-history={showHistory || undefined} tabIndex={0} role={showHistory ? undefined : 'log'} aria-label={t('pi.conversation')} onScroll={() => {
      const el = log.current;
      if (!el || !visible || childSelected || showHistory || !el.clientHeight) return;
      presentation.top = el.scrollTop;
      // Only allow for subpixel scrollTop rounding. Following sooner fights thumb drags during streaming.
      presentation.follow = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
      if (!presentation.follow) {
        const top = el.getBoundingClientRect().top;
        const row = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(node => node.getBoundingClientRect().bottom > top);
        if (row) presentation.anchor = { id: row.dataset.entry!, offset: row.getBoundingClientRect().top - top };
      }
      setFollowing(presentation.follow);
    }}><div ref={content}>
      {inlineNotices.get(undefined)}
      {showHistory && <NativeHistory key={`${snapshot.generation}:${conversation}`} load={loadHistory} pending={selectionPending}
        onSelect={item => {
          if (snapshot !== latestSnapshot.current || !isCurrentPiPresentation(id, presentation)) return;
          void resumeNative(provider, props.bridge, id, nativeContext(snapshot), item, props.onForkPane)
            .catch(() => setNotice(t('native.history.unavailable')));
        }} />}
      {snapshot?.projection.entries.map(entry => <Fragment key={entry.id}>
        <Entry entry={entry} surfaceId={id} cwd={snapshot?.phase === 'live' ? snapshot.target?.cwd : undefined} visible={visible && !childSelected} executions={executions} provider={provider} branch={branchReady ? branch : undefined} latestReply={branchReady && entry === lastMessage && entry.message.role === 'assistant'} />
        {inlineNotices.get(entry.id)}
      </Fragment>)}</div></div>
    {!childSelected && !showHistory && !following && <div className="pi-native__latest-anchor">
      <button className="pi-native__latest" onClick={() => { presentation.follow = true; setFollowing(true); position(); }}>{t('pi.jumpLatest')}</button>
    </div>}
    <div ref={auxiliary} className="pi-native__auxiliary" hidden={childSelected} inert={childSelected}>
      {piSnapshot && bridge && <PiDialogs snapshot={piSnapshot} bridge={bridge} />}
    </div>
    <div className="pi-native__dock">
    {subagents && (!!snapshot?.projection.subagents?.length || childSelected) && <PiSubagents agents={observedSubagents} state={subagents} provider={provider} visible={visible} refresh={() => refreshPresentation(n => n + 1)} navigate={navigateChild} />}
    {childSelected && <div className="pi-native__child-tail" style={{ height: Math.min(subagents?.tailHeight || editorHeight + 40, maxEditor() + (subagents?.nonEditorTailHeight ?? 40)) }}>
      {requests > 0 && snapshot?.phase === 'live' && <div role="status">{t(provider === 'pi' ? 'pi.parentNeedsYou' : 'codex.parentNeedsYou').replace('{count}', String(requests))}</div>}
      {selectedChild?.token && selectedChild.provider === 'gotgenes' && bridge && piSnapshot?.phase === 'live' && subagents
        ? <ChildActions key={selectedChild.token} surface={id} bridge={bridge} generation={piSnapshot.generation} conversation={subagents.generation} agent={selectedChild} />
        : <div>{t('pi.readOnlyDetails')}</div>}
      <div role="status">{t('pi.parentStatus').replace('{status}', snapshot?.phase && snapshot.phase !== 'live' ? t(`pi.phase.${snapshot.phase}`) : busy ? t('pi.working') : t('pi.idle'))}</div>
    </div>}
    <div ref={tail} hidden={childSelected} inert={childSelected} data-thinking={projection?.thinkingLevel}>
    {presentation.commandPending && <div role="status" className="pi-native__notice">{t('native.commandRunning').replace('{name}', () => '/' + presentation.commandPending!.name)}</div>}
    {provider === 'codex' && activity && <div className="pi-native__busy">{activity}</div>}
    {piSnapshot && bridge && <PiQuestions snapshot={piSnapshot} bridge={bridge} pane={pane} visible={visible && !childSelected} panelFull={questionPanelFull} covered={setQuestionPanelFull} />}
    {codexSnapshot && codexBridge && <CodexRequests snapshot={codexSnapshot} bridge={codexBridge} visible={visible && !childSelected} />}
    {piSnapshot?.phase === 'live' && !!projection?.queuedMessages?.length && <div className="native-steers" role="status">
      <div className="native-steers__row"><span>Pi · {t('pi.accepted.queued')}</span></div>
      <div className="native-steers__items">{projection.queuedMessages.map((text, index) => {
        const preview = answersHeader.test(text) ? piAnswersText(text, t) ?? t('pi.questions.answers') : text.trim() || '▧';
        return <div className="native-steers__row" key={index}><span title={preview}>{preview}</span></div>;
      })}</div>
    </div>}
    {!!steers?.items.length && <NativeSteerList queue={steers} focus={() => requestAnimationFrame(() => editor.current?.focus())} />}
    <div className="pi-native__composer" inert={presentation.branching} style={{ height: editorHeight }}>
      {provider === 'pi' && activity && <div className="pi-native__busy" role="status"><span aria-hidden="true" />{activity}</div>}
      <div className="pi-native__resize-edge" aria-hidden="true" onPointerDown={startResize} onDoubleClick={resetEditor} />
      <button className="pi-native__grip" role="separator" aria-label={t('pi.resizeEditor')} aria-orientation="horizontal" aria-valuemin={minEditor} aria-valuemax={maxEditor()} aria-valuenow={Math.round(editorHeight)} title={t('pi.resizeHint')} onPointerDown={startResize} onDoubleClick={resetEditor} onKeyDown={e => {
        if (['ArrowUp', 'ArrowDown', 'Home'].includes(e.key)) { e.preventDefault(); if (e.key === 'Home') resetEditor(); else resizeEditor(editorHeight + (e.key === 'ArrowUp' ? 20 : -20)); }
      }}>↕</button>
    <NativeComposer editor={editor} presentation={presentation} label={t(provider === 'pi' ? 'pi.messagePi' : 'codex.message')}
      history={steers?.editing || presentation.branching ? undefined : history}
      commands={steers?.editing || presentation.branching ? undefined : commands} commandContext={conversation}
      active={visible && !childSelected && !questionPanelFull && !changingSession && snapshot?.phase === 'live'} refresh={refresh} send={send} />
    </div>
    {codexSnapshot && codexBridge && <CodexControls snapshot={codexSnapshot} bridge={codexBridge} visible={visible && !childSelected} beforeStop={() => steers?.pause()} blockSwitch={!!steers?.items.length || presentation.branching} />}
    {provider === 'pi' && <><div className="pi-native__controls">
      <NativeTargetPath target={target} live={snapshot?.phase === 'live' && !!snapshot.target} resolving={t('pi.targetResolving')} />
      <button className="pi-native__model" aria-label={t('pi.selectModel')} aria-haspopup="dialog" aria-expanded={picker?.kind === 'model'} title={projection?.model ? `${projection.model.provider}/${projection.model.id}` : t('pi.modelUnavailable')} disabled={snapshot?.phase !== 'live' || selectionPending} onClick={e => openPicker('model', e.currentTarget)}>{projection?.model?.name ?? projection?.model?.id ?? t('pi.model')}</button>
      <button aria-label={t('pi.selectThinking')} aria-haspopup="listbox" aria-expanded={picker?.kind === 'thinking'} disabled={snapshot?.phase !== 'live' || selectionPending || !projection?.thinkingLevels?.length} title={projection?.thinkingLevel ? thinkingText(projection.thinkingLevel, t) : t('pi.thinkingUnavailable')} onClick={e => openPicker('thinking', e.currentTarget)}>{projection?.thinkingLevel ? thinkingText(projection.thinkingLevel, t) : t('pi.thinking')}</button>
      {snapshot?.phase === 'live' && (projection?.busy || !!projection?.dialogs.length) && <button className="pi-native__stop" onClick={() => { steers?.pause(); void action(() => bridge!.abort(id)); }}>{t('pi.stop')}</button>}
    </div>
    <footer className="pi-native__statuses" aria-label={t('pi.sessionStatus')}>
      {projection?.statuses?.map(s => <span key={s.key} title={`${s.key}: ${plainStatus(s.text)}`} aria-label={`${s.key}: ${plainStatus(s.text)}`}>{plainStatus(s.text)}</span>)}
      <span className="pi-native__stats">
        {context && numeric(context.percent) && <span className="pi-native__context-meter" role="img" aria-label={t('pi.contextUsage').replace('{percent}', String(context.percent))}><span style={{ width: `${Math.min(100, Math.max(0, context.percent))}%` }} /></span>}
        {context && numeric(context.tokens) && <span title={t('pi.tokens').replace('{count}', context.tokens.toLocaleString())} aria-label={t('pi.tokens').replace('{count}', context.tokens.toLocaleString())}>{compactTokens.format(context.tokens).toLowerCase()}</span>}
        {context && numeric(context.percent) && <span> ({context.percent.toFixed(1)}%)</span>}{numeric(stats?.cost) && <span> · ${stats.cost.toFixed(3)}</span>}
      </span>
    </footer></>}
    </div>
    </div>
    {picker && visible && !childSelected && piSnapshot?.phase === 'live' && picker.context.conversation === conversation && <PiPopup anchor={picker} above close={closePicker} role={picker.kind === 'model' ? 'dialog' : 'listbox'} label={picker.kind === 'model' ? t('pi.selectModel') : t('pi.thinkingLevels')}>
      {picker.kind === 'model' ? <NativeModelPicker agent="pi" bridge={bridge!} t={t} models={models} loading={selectionPending}
        current={model => projection?.model?.id === model.id && projection.model.provider === model.provider}
        select={model => { closePicker(); picker.owner.focus({ preventScroll: true }); void mutate(() => bridge!.setModel(id, model.provider, model.id, picker.context)); }} />
      : projection?.thinkingLevels?.slice().reverse().map(level => <button key={level} role="option" aria-selected={projection.thinkingLevel === level} disabled={selectionPending} onClick={() => { closePicker(); picker.owner.focus({ preventScroll: true }); void mutate(() => bridge!.setThinking(id, level, picker.context)); }}>{thinkingText(level, t)}</button>)}
    </PiPopup>}
  </section>;
}
