/** Main owns conversation/lifetime; this document owns only transient presentation. */
import { Component, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { PaneId, SplitNode, SurfaceRef } from '../../../shared/types';
import type { NativeSubagent } from '../../../shared/native-subagents';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { isNativeAgent, nativeSurfaceFields, type NativeAgent } from '../../../shared/native-agent';
import NativeComposer, { promptImages, promptText } from './NativeComposer';
import { btwQuestion, NativeBtwChip, NativeBtwDrawer, useNativeBtw } from './NativeBtw';
import { nativeContext, sameNativeConversation, sameNativeTurn, type NativeConnection, type SessionSnapshot } from './native-context';
import { NativeSteers, slashName } from './native-steers';
import { answersHeader, appendInput, resumedInputs } from './native-input-history';
import NativeSteerList, { FailedDrafts, SubmittedRows } from './NativeSteerList';
import { observeSubmissions, previewSubmission, retireSubmission, submittedRows } from './native-submissions';
import { Entry, rawPiText, piAnswersText, type BranchAction } from './NativeEntry';
import { toolExecutionsFor } from './native-tool-executions';
import { NativeHistory } from './NativeHistory';
import { changeNativeSession, nativeSessionReady } from './native-session';
import { resumeNative } from './resume-native';
import { branchNative, restoreBranchDraft } from './native-branch';
import { blocksCodexTurn, type CodexSnapshot } from '../../../shared/codex-native-state';
import { useNativeLinks } from './NativeLinks';
import { useStore } from '../../store';
import { isCurrentPiPresentation, piNoticeText, piPresentation, positionLog, rememberLog } from '../../utils/pi-native-presentation';
import { useBuiltinT, useT, type TranslationKey, type Translator } from '../../i18n';
import PiControls from '../PiNative/PiControls';
import NativeSubagents, { ChildActions, NativeSubagentDetails } from './NativeSubagents';
import PiDialogs from '../PiNative/PiDialogs';
import PiQuestions from '../PiNative/PiQuestions';
import { quietQuestionArrival } from './NativeQuestions';
import { attachPi } from '../PiNative/attach-pi';
import { piBridge, startNativePi } from '../PiNative/open-pi';
import { attachCodex, startNativeCodex } from '../CodexNative/open-codex';
import { CodexControls, CodexRequests } from '../CodexNative/CodexControls';
import '../../styles/native-agent.css';
import '../../styles/pi-native.css';

const transcriptPage = 100;
const notificationKeys: Record<string, TranslationKey> = {
  info: 'pi.notification.info', warning: 'pi.notification.warning', error: 'pi.notification.error',
};
function questionNotificationText(message: string, kind: string, t: Translator): string {
  // Only the launch-local wmux-ask warning is app-owned; other extension text stays verbatim.
  return kind === 'warning' && message === 'Pi still has queued messages. If you stopped Pi, send a message to resume before switching branches.'
    ? t('pi.questions.error.queuedMessages') : message;
}

export type PiPaneProps = { surface: SurfaceRef; visible?: boolean; bridge?: PiNativeBridge };
type PaneProps = { surface: SurfaceRef; visible?: boolean; focused?: boolean; onForkPane?: (pane: PaneId) => void };
type ContentProps = PaneProps & NativeConnection;
function connection(provider: NativeAgent): NativeConnection {
  switch (provider) {
    case 'pi': return { provider, bridge: piBridge() };
    case 'codex': return { provider, bridge: window.wmux.codexNative };
  }
}

class PaneErrorBoundary extends Component<{ children: ReactNode; t: Translator; provider: NativeAgent }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    const { t, provider } = this.props;
    return this.state.failed ? <section className="native-agent native-agent__render-error" aria-label={t(`${provider}.title`)}>
      <p role="alert">{t(`${provider}.renderError`)}</p>
      <button onClick={() => this.setState({ failed: false })}>{t('pi.retryDisplay')}</button>
      <p>{t(`${provider}.sessionUnaffected`)}</p>
    </section> : this.props.children;
  }
}
export function PiNativePane({ bridge = piBridge(), ...props }: PiPaneProps) {
  const t = useT();
  return <PaneErrorBoundary key={props.surface.id} provider="pi" t={t}><NativeContent {...props} provider="pi" bridge={bridge} /></PaneErrorBoundary>;
}
export default function NativePane(props: PaneProps) {
  const t = useT();
  const provider = props.surface.type;
  if (!isNativeAgent(provider)) return null;
  return <PaneErrorBoundary key={`${provider}:${props.surface.id}`} provider={provider} t={t}>
    <NativeContent {...props} {...connection(provider)} />
  </PaneErrorBoundary>;
}
function attachConversation(
  props: ContentProps,
  receive: (snapshot: SessionSnapshot) => void,
  failure: (error: unknown) => void,
) {
  const { id } = props.surface;
  const { setSidebarSubagents } = useStore.getState();
  const p = piPresentation(id);
  const steers = p.steers ??= new NativeSteers(id, p);
  let previous: NativeSubagent[] | undefined;
  const publish = (next: SessionSnapshot) => {
    const agents = next.phase === 'live' ? next.projection.subagents : undefined;
    if (agents !== previous) {
      previous = agents;
      setSidebarSubagents(id, (agents ?? []).flatMap(({ id, name, status }, index) =>
        status === 'active' || status === 'accepted' ? [{ id, name: name?.trim(), ordinal: index + 1, status }] : []));
    }
    if (p.branchDraft && !sameNativeConversation(p.branchDraft, nativeContext(next))) p.branchDraft = undefined;
    observeSubmissions(p, next);
    steers.observe(props, next);
    receive(next);
  };
  const failed = (error: unknown) => {
    steers.pause(); steers.detach(props);
    previous = undefined;
    setSidebarSubagents(id, []);
    failure(error);
  };
  let detach: () => void;
  switch (props.provider) {
    case 'pi': detach = attachPi(props.bridge, id, publish, failed); break;
    case 'codex': detach = attachCodex(props.bridge, id, publish, failed); break;
  }
  return () => { steers.detach(props); detach(); setSidebarSubagents(id, []); };
}

/** Zoom removes sibling panes from React, but their runtimes still report child activity. */
export function ZoomedOutAgents({ tree, zoomed }: { tree: SplitNode; zoomed: PaneId }) {
  if (tree.type === 'branch') return <>{tree.children.map((child, i) => <ZoomedOutAgents key={i} tree={child} zoomed={zoomed} />)}</>;
  if (tree.paneId === zoomed) return null;
  return <>{tree.surfaces.map(surface => isNativeAgent(surface.type) && <BackgroundAgent key={surface.id} surface={surface} />)}</>;
}

function BackgroundAgent({ surface }: PaneProps) {
  useEffect(() => {
    if (isNativeAgent(surface.type)) return attachConversation({ surface, ...connection(surface.type) }, () => {}, () => {});
  }, [surface.id, surface.type]);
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
  const [snapshot, setSnapshot] = useState<SessionSnapshot>();
  const piSnapshot = provider === 'pi' ? snapshot as PiNativeSnapshot | undefined : undefined;
  const codexSnapshot = provider === 'codex' ? snapshot as CodexSnapshot | undefined : undefined;
  const latestSnapshot = useRef<SessionSnapshot | undefined>(undefined);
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
  if (restored && snapshot && sameNativeConversation(restored, nativeContext(snapshot))) {
    if (restored.keptImages) presentation.screenshots = restored.keptImages;
    else restoreBranchDraft(presentation, restored);
    presentation.branchDraft = undefined;
  }
  const steers = presentation.steers;
  const subagents = presentation.subagents;
  const childSelected = !!subagents?.selected;
  const tail = useRef<HTMLDivElement>(null);
  const [stopSlot, setStopSlot] = useState<HTMLDivElement | null>(null);
  const [noticeSlot, setNoticeSlot] = useState<HTMLDivElement | null>(null);
  const focusQuestion = useRef(false);
  const focusQueueEdit = useRef(false);
  const [notice, setNotice] = useState('');
  const [, refreshPresentation] = useState(0);
  const refresh = () => refreshPresentation(n => n + 1);
  const [selectionPending, setSelectionPending] = useState(false);
  const [historyConversation, setHistoryConversation] = useState<string>();
  const pane = useRef<HTMLElement>(null);
  const [questionPanelFull, setQuestionPanelFull] = useState(false);
  const editor = useRef<HTMLTextAreaElement | HTMLDivElement>(null);
  const quoteRef = useRef<((selection: string) => void) | null>(null);
  const quote = useCallback((selection: string) => quoteRef.current?.(selection), []);
  const requests = provider === 'pi' ? (piSnapshot?.projection.dialogs.length ?? 0) + (piSnapshot?.projection.questions?.length ?? 0) : codexSnapshot?.projection.requests.length ?? 0;
  const btw = useNativeBtw({ id, connection: props, snapshot, presentation, blocked: !!requests || childSelected || questionPanelFull,
    visible, editor, refresh, onForkPane: props.onForkPane });
  const composer = btw.composer;
  // Match the inherited line height, vertical padding and top border in native-agent.css.
  const lineHeight = (fontSize || 13) * 1.6;
  const editorChrome = 9 + 9 + 1;
  const minEditor = Math.ceil(lineHeight) + editorChrome;
  const [editorHeight, setEditorHeight] = useState(minEditor);
  const maxEditor = () => Math.max(minEditor, Math.floor((pane.current?.clientHeight || 600) * .4));
  const resizeEditor = (height: number) => {
    const next = Math.min(maxEditor(), height);
    if (next <= minEditor) { resetEditor(); return; }
    composer.editorHeight = next;
    setEditorHeight(next);
  };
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
  const entries = snapshot?.projection.entries ?? [];
  if (conversation && presentation.transcript?.conversation !== conversation) presentation.transcript = { conversation };
  const transcript = presentation.transcript;
  const entryLimit = transcript?.limit ?? transcriptPage;
  const recentStart = Math.max(0, entries.length - entryLimit);
  let firstEntry = !presentation.follow && transcript?.first ? entries.findIndex(entry => entry.id === transcript.first) : recentStart;
  if (firstEntry < 0) {
    const last = transcript?.last ? entries.findIndex(entry => entry.id === transcript.last) : -1;
    firstEntry = last < 0 ? recentStart : Math.max(0, last + 1 - entryLimit);
  } else firstEntry = Math.min(firstEntry, recentStart);
  const entryEnd = Math.min(entries.length, firstEntry + entryLimit);
  const firstEntryId = entries[firstEntry]?.id;
  const lastEntryId = entries[entryEnd - 1]?.id;
  if (transcript && firstEntryId) { transcript.first = firstEntryId; transcript.last = lastEntryId; }
  const displayedEntries = entries.slice(firstEntry, entryEnd);
  const loadEarlier = () => {
    if (!transcript || !firstEntry || !log.current) return;
    rememberLog(log.current, presentation, false);
    transcript.first = entries[Math.max(0, firstEntry - transcriptPage)].id;
    transcript.limit = entryLimit + transcriptPage;
    setFollowing(false);
    refreshPresentation(n => n + 1);
  };
  useEffect(() => {
    setNotice('');
    const receive = (next: SessionSnapshot) => { latestSnapshot.current = next; setSnapshot(next); };
    return attachConversation(props, receive, error => { if (provider === 'codex') setNotice(String(error)); });
  }, [props.bridge, provider, id, presentation.startRevision]);
  const position = () => {
    const el = log.current;
    if (!el || !visible || presentation.subagents?.selected || !el.clientHeight || el.hasAttribute('data-history')) return;
    positionLog(el, presentation);
  };
  useLayoutEffect(position, [snapshot, visible, editorHeight, notice, childSelected, firstEntryId, lastEntryId, btw.open, btw.state?.expanded]);
  useLayoutEffect(() => {
    if (!childSelected && visible && focusQuestion.current) {
      focusQuestion.current = false;
      const question = tail.current?.querySelector<HTMLElement>(
        '.native-agent__dialog :is(input,textarea,select,button):not(:disabled), .native-questions__collapsed:not([hidden]), ' +
        '.native-questions__expanded:not([hidden]) .native-questions__question:not([hidden]) input:not(:disabled)',
      );
      question?.scrollIntoView({ block: 'nearest' });
      question?.focus({ preventScroll: true });
    }
  }, [childSelected, visible]);
  const fitEditor = () => {
    const el = editor.current;
    if (!el || !visible || presentation.subagents?.selected) return;
    let height = composer.editorHeight;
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
  const resetEditor = () => { composer.editorHeight = undefined; fitEditor(); };
  useLayoutEffect(fitEditor, [composer.draft, composer.screenshots, visible, composer, composer.editorHeight, childSelected, fontSize, fontFamily]);
  useLayoutEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { fitEditor(); position(); if (presentation.subagents?.selected) refreshPresentation(n => n + 1); });
    observer.observe(el);
    if (log.current) observer.observe(log.current);
    if (pane.current) observer.observe(pane.current);
    return () => observer.disconnect();
  }, [id, visible, fontSize, fontFamily, composer]);
  const btwCommand = useMemo(() => [{ name: 'btw', description: t('native.btw.command'), source: 'wmux' }], [t]);
  const commands = async () => {
    const observed = latestSnapshot.current;
    const local = [
      ...btwCommand,
      { name: 'model', description: t('native.modelCommand'), source: 'wmux' },
      { name: 'copy', description: t('pi.copyMarkdown'), source: 'wmux' },
      { name: 'new', description: t('codex.newThread'), source: 'wmux' },
      { name: 'resume', description: t('native.history.title'), source: 'wmux' },
      { name: 'fork', description: t('codex.forkThread'), source: 'wmux' },
    ];
    if (!observed || observed.phase !== 'live') return local;
    const list = await props.bridge.commands(id, nativeContext(observed)).catch(() => []);
    return [...local, ...list.filter(c => !local.some(item => item.name === c.name))];
  };
  const reloading = provider === 'pi' && presentation.commandPending?.name === 'reload';
  const history = () => presentation.inputHistory ?? (piSnapshot?.projection.skipInputSeed ? [] : resumedInputs(provider, snapshot?.projection.entries ?? []));
  const remember = (draft: string) => {
    if (presentation.inputEpoch === inputEpoch) presentation.inputHistory = appendInput(provider, history(), draft);
  };
  const sendCommand = async (observed: SessionSnapshot, command: string) => {
    const { draft, screenshots, editorHeight: previousHeight } = presentation;
    if (screenshots?.length || steers?.items.length) {
      presentation.promptNotice = { key: screenshots?.length ? 'native.commandImages' : 'native.commandBusy' }; refresh(); return;
    }
    if (presentation.commandPending) return;
    const sessionCommand = command === 'new' || command === 'resume' || command === 'fork';
    if (sessionCommand && draft.trimEnd() !== `/${command}`) {
      presentation.promptNotice = `Usage: /${command}`; refresh(); return;
    }
    if (sessionCommand && (!visible || selectionPending || observed !== latestSnapshot.current
      || !isCurrentPiPresentation(id, presentation) || !nativeSessionReady(observed, presentation))) {
      presentation.promptNotice = { key: 'native.branchUnavailable' }; refresh(); return;
    }
    presentation.draft = '';
    presentation.editorHeight = undefined;
    presentation.promptNotice = '';
    // Session actions have their own lock. Marking a command pending would block them and close history.
    if (sessionCommand) {
      if (command === 'resume') {
        remember(draft);
        setHistoryConversation(historyKey);
        // Empty tabs already have the search field mounted.
        log.current?.querySelector<HTMLInputElement>('.native-history input')?.focus();
      } else {
        const changed = await changeNativeSession(provider, props.bridge, id, observed, command);
        if (!changed && isCurrentPiPresentation(id, presentation) && !presentation.draft && !presentation.screenshots?.length) {
          presentation.draft = draft;
          presentation.editorHeight = previousHeight;
        }
      }
      presentation.onPromptSettled?.();
      return;
    }
    const pending = presentation.commandPending = { name: command, generation: observed.generation, draftEdited: false };
    refresh();
    try {
      if (command === 'model') {
        const button = pane.current?.querySelector<HTMLButtonElement>('.native-agent__model');
        if (button && !button.disabled && draft.trim() === '/model') button.click();
        else throw Error(t('native.modelUnavailable'));
      } else if (command === 'copy') {
        if (draft.trim() !== '/copy') throw Error('Usage: /copy');
        const reply = observed.projection.entries.findLast(entry => entry.message.role === 'assistant' && entry.message.display !== false && rawPiText(entry, t).trim());
        if (!reply) throw Error('No assistant message to copy');
        await navigator.clipboard.writeText(rawPiText(reply, t));
      } else await props.bridge.command(id, nativeContext(observed), draft);
      if (presentation.commandPending !== pending) return;
      remember(draft);
      if (!pending.draftEdited) {
        presentation.promptNotice = command === 'model' || provider === 'pi' && (command === 'session' || command === 'compact')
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
  };
  const sendPrompt = async (observed: SessionSnapshot) => {
    if ((presentation.failedDrafts?.length ?? 0) >= 32) {
      presentation.promptNotice = { key: 'native.queueLimit' }; refresh(); return;
    }
    const { draft, screenshots, editorHeight } = presentation;
    const context = nativeContext(observed);
    const sent = promptText(draft, screenshots ?? []);
    const preview = draft + (screenshots?.length ? ` ▧ ×${screenshots.length}` : '');
    const submission = previewSubmission(presentation, observed, preview, { text: sent.trim() });
    presentation.promptPending = true;
    presentation.promptNotice = '';
    presentation.draft = '';
    presentation.screenshots = undefined;
    presentation.editorHeight = undefined;
    presentation.recall = undefined;
    refresh();
    const acceptsReply = () => isCurrentPiPresentation(id, presentation) && presentation.subagents?.generation === conversation;
    const restore = () => {
      retireSubmission(presentation, submission);
      if (submission.echoed || !isCurrentPiPresentation(id, presentation)) return;
      const saved = { draft, screenshots, editorHeight };
      if (!acceptsReply() || presentation.draft || presentation.screenshots?.length || steers?.editing) {
        // Never merge two independently composed prompts or feed a failed one to the steer queue.
        (presentation.failedDrafts ??= []).push(saved);
      } else Object.assign(presentation, saved);
    };
    try {
      let images: Uint8Array[] | undefined;
      if (screenshots?.length) {
        try { images = await promptImages(screenshots); }
        catch { restore(); if (acceptsReply()) presentation.promptNotice = { key: 'native.screenshotInvalid' }; return; }
        if (!acceptsReply()) { restore(); return; }
      }
      if (props.provider === 'pi') {
        const disposition = images ? await props.bridge.prompt(id, sent, { images, generation: context.generation, conversation: context.conversation })
          : await props.bridge.prompt(id, sent);
        if (images && disposition === 'handled') {
          restore();
          if (acceptsReply()) presentation.promptNotice = { key: 'pi.imagesHandled' };
          return;
        }
        if (!acceptsReply()) return;
        if (disposition === 'handled') {
          retireSubmission(presentation, submission);
        }
      } else if (props.provider === 'codex') {
        const latest = latestSnapshot.current;
        if (latest?.phase !== 'live' || !sameNativeTurn(nativeContext(latest), context)) {
          restore(); presentation.promptNotice = { key: 'codex.turnChanged' };
          return;
        }
        if (images) await props.bridge.prompt(id, context.generation, sent, context.turnId, images);
        else await props.bridge.prompt(id, context.generation, sent, context.turnId);
        const current = latestSnapshot.current;
        if (!acceptsReply() || !current || !sameNativeConversation(nativeContext(current), context)) return;
      } else throw Error(`Unsupported native connection: ${props satisfies never}`);
      remember(draft);
    } catch (e) {
      restore();
      if (acceptsReply()) presentation.promptNotice = String(e);
    } finally {
      if (isCurrentPiPresentation(id, presentation)) {
        presentation.promptPending = false;
        presentation.onPromptSettled?.();
      }
    }
  };
  const send = () => {
    if (btw.open) { void btw.ask(); return; }
    const question = btwQuestion(presentation.draft);
    if (question !== undefined) {
      if (steers?.editing) { presentation.promptNotice = { key: 'native.noQueuedCommand' }; refresh(); return; }
      btw.fromMain(question); return;
    }
    if (presentation.branching || reloading) return;
    if (steers?.editing) { steers.finishEdit(true); return; }
    if (childSelected || presentation.promptPending || snapshot?.phase !== 'live'
      || (!presentation.draft.trim() && !presentation.screenshots?.length)) return;
    const command = slashName(presentation.draft);
    if (command) return sendCommand(snapshot, command);
    if (!steers || (!busy && !steers.items.length)) return sendPrompt(snapshot);
    const current = latestSnapshot.current;
    if (!current || !sameNativeTurn(nativeContext(current), nativeContext(snapshot))) {
      presentation.promptNotice = { key: 'codex.turnChanged' }; refresh(); return;
    }
    presentation.inputHistory ??= history();
    steers.add();
  };
  useEffect(() => {
    const accepted = presentation.promptNotice;
    if (!accepted || typeof accepted === 'string') return;
    const timer = setTimeout(() => {
      if (presentation.promptNotice === accepted) { presentation.promptNotice = ''; refreshPresentation(n => n + 1); }
    }, 3500);
    return () => clearTimeout(timer);
  }, [presentation, presentation.promptNotice]);
  const projection = piSnapshot?.projection;
  const inlineNotices = new Map<string | undefined, ReactNode[]>();
  for (const n of projection?.notifications ?? []) {
    const rows = inlineNotices.get(n.after) ?? [];
    const label = Object.hasOwn(notificationKeys, n.kind) ? t(notificationKeys[n.kind]) : n.kind;
    rows.push(<div key={n.id} className="native-agent__info" data-kind={n.kind}>
      {n.kind !== 'info' && `${label}: `}{questionNotificationText(n.message, n.kind, t)}
    </div>);
    inlineNotices.set(n.after, rows);
  }
  const busy = projection?.busy || !!codexSnapshot?.projection.turnId;
  const builtin = useBuiltinT();
  const waiting = !!projection?.dialogs.length || !!codexSnapshot?.projection.requests.some(blocksCodexTurn);
  const compactPending = provider === 'pi' && presentation.commandPending?.name === 'compact';
  const activity = waiting ? builtin('codex.waiting')
    : projection?.compaction === 'auto' ? t('pi.autoCompacting')
    : projection?.compaction === 'manual' || compactPending ? t('pi.compacting')
    : presentation.promptPending ? t('pi.submitting') : busy ? t('pi.working') : undefined;
  const branch = useCallback<BranchAction>((entryId, adjacent) => {
    const current = latestSnapshot.current;
    if (!current?.target || current.generation !== currentGeneration.current || !isCurrentPiPresentation(id, presentation)
      || !nativeSessionReady(current, presentation, adjacent ? 'forkPane' : 'replace')) return;
    void branchNative(provider, props.bridge, id, current.target, nativeContext(current), entryId, adjacent, props.onForkPane)
      .catch(error => setNotice(String(error)));
  }, [provider, props.bridge, props.onForkPane, id, presentation]);
  const sessionReady = nativeSessionReady(snapshot, presentation);
  const canFork = sessionReady || nativeSessionReady(snapshot, presentation, 'forkPane');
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
      subagents.selected = projection?.subagents?.find(a => a.token === selected.slice(6))?.id ?? selected;
    }
    // Preserve reading order, not retired aliases. Only a missing selection needs a Back row.
    const retained = subagents.order.filter(id => ids.delete(id) || id === subagents.selected);
    subagents.order = [...retained, ...ids];
  }
  const selectedChild = childSelected ? observedSubagents.find(a => a.id === subagents?.selected) : undefined;
  const childContext = childSelected && snapshot?.phase === 'live' && conversation
    ? codexSnapshot ? nativeContext(codexSnapshot) : { generation: snapshot.generation, conversation }
    : undefined;
  const navigateChild = (selected?: string) => {
    if (!subagents) return;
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
  const executions = toolExecutionsFor(piSnapshot?.projection.entries);
  const failure = (presentation.startError || piSnapshot?.error)?.replace(/^(?:Error: )?(?:Error invoking remote method '(?:pi|codex)-native:start': )?(?:Error: )?/, '');
  const savedSession = surface[nativeSurfaceFields[provider].session];
  const historyKey = `${snapshot?.generation}:${conversation}`;
  const emptyHistory = !savedSession && !piSnapshot?.sessionFile && !codexSnapshot?.sessionId
    && !snapshot?.projection.entries.length && !projection?.hasCommandOutput;
  const showHistory = visible && !childSelected && sessionReady && !failure && (emptyHistory || historyConversation === historyKey);
  useEffect(() => { if (!sessionReady) setHistoryConversation(undefined); }, [sessionReady]);
  const loadHistory = useCallback((allFolders: boolean) => {
    const current = latestSnapshot.current;
    if (!current || current.phase !== 'live') return Promise.resolve([]);
    return props.bridge.recent(id, nativeContext(current), allFolders);
  }, [props.bridge, id]);
  useLayoutEffect(() => {
    // Queue edits can replace the textarea with an attachment editor. Focus the
    // committed editor now, not a frame later when another pane may own input.
    if (!focusQueueEdit.current) return;
    focusQueueEdit.current = false;
    if (props.focused !== false && visible && !childSelected && !btw.open && !questionPanelFull) editor.current?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    if (!props.focused || !visible || childSelected || presentation.branching || requests || snapshot?.phase !== 'live') return;
    const active = document.activeElement;
    if (!active || active === document.body || active.closest('[data-hidden-layer]')) editor.current?.focus({ preventScroll: true });
  }, [props.focused, visible, childSelected, presentation.branching, requests, snapshot?.phase]);
  const start = (mode: 'new' | 'retry'): Promise<void> => {
    switch (props.provider) {
      case 'pi': return startNativePi(id, mode, undefined, props.bridge);
      case 'codex': return startNativeCodex(id, mode, undefined, props.bridge);
    }
  };
  const composerActive = visible && !childSelected && !questionPanelFull && !reloading && !btw.locked && snapshot?.phase === 'live';
  const onQuote = composerActive && !presentation.branching ? quote : undefined;
  const links = useNativeLinks(id, provider, snapshot?.phase === 'live' ? nativeContext(snapshot) : undefined, visible && !childSelected && !questionPanelFull, props.focused);
  return <section {...links.handlers} ref={pane} className="native-agent" data-btw-open={btw.open || undefined} data-btw-expanded={btw.open && btw.state?.expanded || undefined} inert={questionPanelFull} style={{ fontFamily: fontFamily || undefined, fontSize: fontSize || 13 }} data-native-pi={provider === 'pi' ? '' : undefined} data-native-codex={provider === 'codex' ? '' : undefined} data-child-view={childSelected || undefined} aria-label={t(`${provider}.title`)} onClick={e => {
    links.handlers.onClick(e);
    // A pointer click may also fold a disclosure. Keyboard activation stays on
    // the summary, and selecting transcript text must leave it available to copy.
    const target = e.target as Element;
    if (e.detail !== 1 || e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey
      || !visible || childSelected || questionPanelFull || snapshot?.phase !== 'live'
      || !e.currentTarget.contains(target) || !target.closest('.native-agent__log[role="log"]')
      || target.closest('a,button,input,textarea,select,dialog,[contenteditable]') || window.getSelection()?.isCollapsed === false) return;
    editor.current?.focus({ preventScroll: true });
  }} onKeyDown={e => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (!visible || props.focused === false || childSelected || questionPanelFull || requests) return;
      const target = e.target as Element;
      // Both portaled and inline menus can leave focus in the editor. Ignore menu-like
      // markup in rendered documents and hidden workspaces, not a docked Explorer menu.
      if (target.closest('dialog, [data-browser-cover]')) return;
      if (document.querySelector(':is([role="menu"], .command-palette-overlay):not([data-hidden-layer] *, .native-agent__markdown *, .markdown-pane__content *, .markdown-body *)')) return;
      if (target !== editor.current && target.closest('input, textarea, select, [contenteditable]')) return;
      if (btw.open) { e.preventDefault(); e.stopPropagation(); btw.switchTo(false); return; }
      if (steers?.editing || !busy || snapshot?.phase !== 'live') return;
      const stop = stopSlot?.querySelector<HTMLButtonElement>('button.native-agent__stop:enabled');
      if (!stop) return;
      e.preventDefault(); e.stopPropagation(); stop.click();
      return;
    }
    if (childSelected && e.altKey && e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !(e.target as Element).closest('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"]')) {
      e.preventDefault(); e.stopPropagation(); navigateChild();
    }
  }} onAuxClick={e => { if ((e.target as Element).closest('a')) e.preventDefault(); }}>
    {links.overlays}
    {presentation.branching && <div role="status" className="native-agent__notice">{t('native.branchBusy')}</div>}
    {!childSelected && !presentation.branching && !snapshot && !savedSession && !presentation.startError && <button disabled={presentation.startPending} onClick={() => void start('new')}>{t(`${provider}.start`)}</button>}
    {!childSelected && !presentation.branching && (presentation.startError || snapshot?.phase === 'failed' || snapshot?.phase === 'stopped' || !snapshot && savedSession) && <div className="native-agent__notice">
      {(savedSession || presentation.startMode !== 'history') && <button disabled={presentation.startPending} onClick={() => void start('retry')}>{t(`${provider}.retry`)}</button>}
      <button disabled={presentation.startPending} onClick={() => void start('new')}>{t(`${provider}.startNew`)}</button>
    </div>}
    {codexSnapshot && <div ref={setNoticeSlot} className="native-agent__notices" />}
    {[failure, notice, presentation.promptNotice].map((notice, index) => {
      if (!notice) return null;
      const text = provider === 'pi' || typeof notice !== 'string' ? piNoticeText(notice, t) : notice;
      return <div key={index} role="status" className="native-agent__notice">{childSelected ? t('pi.parentNotice').replace('{notice}', () => text) : text}</div>;
    })}
    {childSelected && subagents && <NativeSubagentDetails key={selectedChild?.token ?? subagents.selected} surface={id} connection={props}
      context={childContext} state={subagents} visible={visible} agent={selectedChild} />}
    <div hidden={childSelected} className="native-agent__log" ref={log} data-history={showHistory || undefined} tabIndex={0} role={showHistory ? undefined : 'log'} aria-label={t('pi.conversation')} onScroll={() => {
      const el = log.current;
      if (!el || !visible || childSelected || showHistory || !el.clientHeight) return;
      const atEnd = rememberLog(el, presentation, entryEnd === entries.length);
      setFollowing(presentation.follow);
      if (atEnd && transcript && entryEnd < entries.length) {
        // Slide past rows already read, never past the first row still in view.
        const offset = displayedEntries.findIndex(row => row.id === presentation.anchor?.id);
        if (offset > 0) transcript.first = entries[firstEntry + Math.min(offset, transcriptPage)].id;
        else transcript.limit = entryLimit + transcriptPage;
        refreshPresentation(n => n + 1);
      }
    }}><div ref={content}>
      {inlineNotices.get(undefined)}
      {showHistory && <NativeHistory key={historyKey} load={loadHistory} pending={selectionPending}
        onClose={emptyHistory ? undefined : () => { setHistoryConversation(undefined); editor.current?.focus({ preventScroll: true }); }}
        onSelect={item => {
          if (snapshot !== latestSnapshot.current || !isCurrentPiPresentation(id, presentation) || !nativeSessionReady(snapshot, presentation)) return;
          void resumeNative(provider, props.bridge, id, nativeContext(snapshot), item, props.onForkPane)
            .catch(() => setNotice(t('native.history.unavailable')));
        }} />}
      {!showHistory && firstEntry > 0 && <button type="button" className="native-agent__load-earlier" onClick={loadEarlier}>{t('pi.subagents.earlier')}</button>}
      {!showHistory && displayedEntries.map(entry => <Fragment key={entry.id}>
        <Entry entry={entry} state={presentation} onQuote={onQuote} onFollowChange={setFollowing} cwd={snapshot?.phase === 'live' ? snapshot.target?.cwd : undefined} visible={visible && !childSelected} executions={executions} provider={provider}
          branch={canFork ? branch : undefined} forkOnly={!sessionReady} latestReply={canFork && entry === lastMessage && entry.message.role === 'assistant'} />
        {inlineNotices.get(entry.id)}
      </Fragment>)}</div></div>
    {!childSelected && !showHistory && !following && <div className="native-agent__latest-anchor">
      <button className="native-agent__latest" onClick={() => { presentation.follow = true; setFollowing(true); position(); }}>{t('pi.jumpLatest')}</button>
    </div>}
    {!childSelected && <NativeBtwDrawer controller={btw} provider={provider} onQuote={onQuote} mainBusy={!!busy || !!requests} visible={visible} cwd={snapshot?.target?.cwd} />}
    <div className="native-agent__dock">
    {subagents && (!!snapshot?.projection.subagents?.length || childSelected) && <NativeSubagents agents={observedSubagents} state={subagents} visible={visible} refresh={() => refreshPresentation(n => n + 1)} navigate={navigateChild} />}
    {childSelected && <div className="native-agent__child-tail" style={{ height: Math.min(subagents?.tailHeight || editorHeight + 40, maxEditor() + (subagents?.nonEditorTailHeight ?? 40)) }}>
      {requests > 0 && snapshot?.phase === 'live' && <div role="status">{t(`${provider}.parentNeedsYou`).replace('{count}', String(requests))}</div>}
      {selectedChild?.token && childContext
        ? <ChildActions key={selectedChild.token} surface={id} connection={props} context={childContext} agent={selectedChild} />
        : <div>{t('pi.readOnlyDetails')}</div>}
      <div role="status">{t('pi.parentStatus').replace('{status}', snapshot?.phase && snapshot.phase !== 'live' ? t(`pi.phase.${snapshot.phase}`) : activity ?? t('pi.idle'))}</div>
    </div>}
    <div ref={tail} hidden={childSelected} inert={childSelected} data-thinking={projection?.thinkingLevel ?? codexSnapshot?.projection.effort}>
    {presentation.commandPending && !compactPending && <div role="status" className="native-agent__notice">{t('native.commandRunning').replace('{name}', () => '/' + presentation.commandPending!.name)}</div>}
    {piSnapshot && bridge && <div key={String(piSnapshot.projection.dialogs[0]?.id)} className="native-agent__request-slot pi-native__auxiliary" hidden={childSelected} inert={childSelected}>
      <PiDialogs snapshot={piSnapshot} bridge={bridge} visible={visible && !childSelected && !questionPanelFull} />
    </div>}
    {piSnapshot && bridge && <PiQuestions snapshot={piSnapshot} bridge={bridge} pane={pane} visible={visible && !childSelected} positionLog={position} panelFull={questionPanelFull} covered={setQuestionPanelFull} />}
    {codexSnapshot && codexBridge && <CodexRequests snapshot={codexSnapshot} bridge={codexBridge} visible={visible && !childSelected}
      quiet={quietQuestionArrival(pane.current, presentation.draft, presentation.screenshots?.length)} positionLog={position} />}
    {!btw.open && snapshot?.phase === 'live' && <SubmittedRows label={projection?.queuedMessages?.length ? t('pi.queuedMessages') : undefined}
      rows={submittedRows(presentation, projection?.queuedMessages ?? []).map(text => answersHeader.test(text)
        ? piAnswersText(text, t) ?? t('pi.questions.answers') : text.trim() || '▧')} />}
    {!btw.open && !!presentation.failedDrafts?.length && <FailedDrafts presentation={presentation} refresh={refresh} focus={() => editor.current?.focus()} />}
    {!btw.open && !!steers?.items.length && <NativeSteerList queue={steers} focus={() => { focusQueueEdit.current = true; }} />}
    <NativeBtwChip controller={btw} mainBlocked={!!requests} />
    <div className="native-agent__composer" inert={btw.open ? btw.locked : presentation.branching} style={{ height: editorHeight }}>
      <div className="native-agent__divider">
        {btw.open && <span className="native-btw__target">{t('native.btw.reply')}</span>}
        {btw.open ? (btw.state?.value?.busy || btw.state?.pending === 'ask') && <div className="native-agent__busy" role="status"><span aria-hidden="true" />{t('pi.working')}</div>
          : activity && <div className="native-agent__busy" role="status">{!waiting && <span aria-hidden="true" />}{activity}</div>}
        <div ref={setStopSlot} className="native-agent__stop-slot">
          {btw.open && btw.state?.value?.busy && <button className="native-agent__stop" disabled={btw.state.pending === 'stop'} onClick={() => void btw.action('stop')}><span>{t('native.btw.stop')}</span></button>}
        </div>
      </div>
      <div className="native-agent__resize-edge" aria-hidden="true" onPointerDown={startResize} onDoubleClick={resetEditor} />
      <button className="native-agent__grip" role="separator" aria-label={t('pi.resizeEditor')} aria-orientation="horizontal" aria-valuemin={minEditor} aria-valuemax={maxEditor()} aria-valuenow={Math.round(editorHeight)} title={t('pi.resizeHint')} onPointerDown={startResize} onDoubleClick={resetEditor} onKeyDown={e => {
        if (['ArrowUp', 'ArrowDown', 'Home'].includes(e.key)) { e.preventDefault(); if (e.key === 'Home') resetEditor(); else resizeEditor(editorHeight + (e.key === 'ArrowUp' ? 20 : -20)); }
      }}>↕</button>
    <NativeComposer key={btw.open ? 'btw' : 'main'} focused={props.focused} editor={editor} presentation={composer} textOnly={btw.open}
      label={t(btw.open ? 'native.btw.reply' : provider === 'pi' ? 'pi.messagePi' : 'codex.message')} placeholder={btw.open ? t('native.btw.placeholder') : undefined}
      history={btw.open || steers?.editing || presentation.branching ? undefined : history}
      commands={btw.open || steers?.editing || presentation.branching ? undefined : commands} localCommands={btwCommand} commandContext={conversation}
      active={composerActive} quoteRef={quoteRef} refresh={refresh} send={send} />
    </div>
    {btw.state && <div className="native-btw__hint">{t(btw.open ? 'native.btw.minimizeHint' : 'native.btw.reopenHint')}</div>}
    {codexSnapshot && codexBridge && <CodexControls snapshot={codexSnapshot} bridge={codexBridge} stopSlot={btw.open ? null : stopSlot} noticeSlot={noticeSlot} onPending={setSelectionPending} visible={visible && !childSelected} beforeStop={() => steers?.pause()} />}
    {bridge && <PiControls key={`${piSnapshot?.generation}:${conversation}`} snapshot={piSnapshot} target={surface.piTarget} bridge={bridge} stopSlot={btw.open ? null : stopSlot}
      visible={visible && !childSelected} beforeStop={() => steers?.pause()} onNotice={setNotice} onPending={setSelectionPending} />}
    </div>
    </div>
  </section>;
}
