import { useState, useRef, useCallback, useEffect } from 'react';
import AddressBar from './AddressBar';
import { useBrowserViewLayout } from './use-browser-view-layout';
import { useT } from '../../i18n';
import { BROWSER_BLANK_PAGE } from '../../utils/browser-start-page';
import { openInNewBrowserTab } from '../../utils/open-in-browser';
import { buildBrowserContextMenu, isTabOpenableUrl, linkStatusText, type BrowserMenuAction } from '../../../shared/browser-context-menu';
import { labelBrowserMenu, runBrowserMenuAction } from './browser-menu-actions';
import { sameBrowserHistory, type BrowserHistory } from '../../../shared/browser-history';
import type { BrowserViewCommand, BrowserViewEvent, BrowserViewState } from '../../../shared/browser-view';
import { useStore } from '../../store';
import { newBrowserSurfaceId, remapBrowserId } from '../../store/browser-identity';
import '../../styles/browser.css';

export interface BrowserPaneProps {
  onMoveToWorkspace?: () => void;
  onClosePanel?: () => void;
  initialUrl?: string;
  surfaceId: string;
  workspaceId?: string;
  onUrlChange?: (url: string) => void;
  onTitleChange?: (title: string) => void;
  initialHistory?: BrowserHistory;
  onHistoryChange?: (history: BrowserHistory) => void;
  visible?: boolean;
  onActivate?: () => void;
  focused?: boolean;
  onOpenInNewTab?: (url: string, opts?: { background?: boolean }) => void;
}

export function resolveInputUrl(input: string): string {
  if (/^https?:\/\//.test(input)) return input;
  if (input.includes('.') && !input.includes(' ')) return 'https://' + input;
  return `https://www.google.com/search?q=${encodeURIComponent(input)}`;
}

export default function BrowserPane({ onMoveToWorkspace, onClosePanel, initialUrl = BROWSER_BLANK_PAGE, surfaceId,
  onUrlChange, onTitleChange, initialHistory, onHistoryChange, visible = true, onActivate, focused,
  onOpenInNewTab }: BrowserPaneProps) {
  const t = useT();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState<{ surfaceId: string; slot: string; state: BrowserViewState | null; ready: boolean; error: boolean } | null>(null);
  const [hoverUrl, setHoverUrl] = useState('');
  const currentView = view?.surfaceId === surfaceId ? view : null;
  const slot = currentView?.slot ?? '';
  const ready = currentView?.ready ?? false;
  const state = currentView?.state;
  const currentUrl = state?.url ?? initialUrl;
  const isBlank = !currentUrl || currentUrl === BROWSER_BLANK_PAGE;
  const frame = useBrowserViewLayout(bodyRef, surfaceId, slot, visible && !isBlank, ready);
  const callbacks = useRef({ onUrlChange, onTitleChange, onHistoryChange, onActivate, onOpenInNewTab, t });
  callbacks.current = { onUrlChange, onTitleChange, onHistoryChange, onActivate, onOpenInNewTab, t };
  const command = useCallback((action: BrowserViewCommand) => {
    if (ready) void window.wmux.browser.commandView(surfaceId, slot, action).catch(() => {});
  }, [surfaceId, slot, ready]);
  const navigate = useCallback((url: string) => command({ type: 'navigate', url: resolveInputUrl(url) }), [command]);

  useEffect(() => {
    const browser = window.wmux.browser;
    // Each attachment, including a StrictMode replay, owns a distinct release token.
    const ownSlot = crypto.randomUUID();
    let live = true;
    let mounted = false;
    let latestState: BrowserViewState | null = null;
    let lastHistory: BrowserHistory | null = null;
    let lastUrl: string | undefined;
    let lastTitle: string | undefined;
    setView({ surfaceId, slot: ownSlot, state: null, ready: false, error: false });
    setHoverUrl('');
    const applyState = (next: BrowserViewState) => {
      latestState = next;
      setView({ surfaceId, slot: ownSlot, state: next, ready: mounted, error: false });
      if (next.url !== lastUrl) {
        lastUrl = next.url;
        setHoverUrl('');
        callbacks.current.onUrlChange?.(next.url);
      }
      if (next.title !== lastTitle) {
        lastTitle = next.title;
        callbacks.current.onTitleChange?.(next.title);
      }
      if (next.history && !sameBrowserHistory(next.history, lastHistory)) {
        lastHistory = next.history;
        callbacks.current.onHistoryChange?.(next.history);
      }
    };
    const send = (action: BrowserViewCommand) => { void browser.commandView(surfaceId, ownSlot, action).catch(() => {}); };
    const openTab = (url: string, background = false) => {
      const open = callbacks.current.onOpenInNewTab;
      if (open) {
        if (background) open(url, { background: true });
        else open(url);
      } else if (!openInNewBrowserTab(url)) send({ type: 'navigate', url });
    };
    const unsubscribe = browser.onViewEvent((id: string, eventSlot: string, event: BrowserViewEvent) => {
      if (!live || id !== surfaceId || eventSlot !== ownSlot) return;
      if (event.type === 'state') applyState(event.state);
      else if (event.type === 'focus') callbacks.current.onActivate?.();
      else if (event.type === 'hover') setHoverUrl(linkStatusText(event.url));
      else if (event.type === 'context') {
        const params = event.params;
        const entries = buildBrowserContextMenu(params, {
          canGoBack: latestState?.canGoBack ?? false, canGoForward: latestState?.canGoForward ?? false,
        });
        void browser.showContextMenu(labelBrowserMenu(entries, callbacks.current.t)).then((action: BrowserMenuAction | null) => {
          if (!live || !action) return;
          runBrowserMenuAction(action, {
            linkURL: params.linkURL ?? '', srcURL: params.srcURL ?? '', x: params.x, y: params.y,
            command: send, openInNewTab: openTab,
            openExternal: (url) => { void window.wmux.system.openExternal(url); },
            copyText: (text) => { void window.wmux.clipboard.writeText(text).catch(() => {}); },
            copyImage: () => { if (latestState) void browser.copyImage(latestState.guestId).catch(() => {}); },
          });
        }).catch(() => {});
      }
    });
    const unsubscribeTabs = browser.onOpenInNewTab((guestId: number, url: string) => {
      if (live && latestState?.guestId === guestId && isTabOpenableUrl(url)) openTab(url, true);
    });
    const mount = browser.mountView(surfaceId, ownSlot, initialUrl, initialHistory);
    void mount.then((next: BrowserViewState) => {
      if (!live) return;
      mounted = true;
      applyState(latestState ?? next);
    }).catch((error: unknown) => {
      if (!live) return;
      if (String(error).includes('browser_surface_conflict')) {
        const next = newBrowserSurfaceId();
        const store = useStore.getState();
        for (const ws of store.workspaces) {
          store.updateWorkspaceMetadata(ws.id, {
            splitTree: remapBrowserId(ws.splitTree, surfaceId, next),
            ...(ws.browserSurfaceId === surfaceId ? { browserSurfaceId: next } : {}),
          });
        }
      } else setView({ surfaceId, slot: ownSlot, state: null, ready: false, error: true });
    });
    return () => {
      live = false;
      unsubscribe();
      unsubscribeTabs();
      void browser.commandView(surfaceId, ownSlot, { type: 'release' }).catch(() => {});
    };
  }, [surfaceId]);

  const previouslyFocused = useRef(focused);
  useEffect(() => {
    if (previouslyFocused.current === true && focused === false) command({ type: 'blur' });
    previouslyFocused.current = focused;
  }, [focused, command]);

  useEffect(() => {
    const onRefresh = (event: Event) => {
      if ((event as CustomEvent<{ surfaceId?: string }>).detail?.surfaceId === surfaceId) command({ type: 'reload' });
    };
    const onNavigate = (event: Event) => {
      const detail = (event as CustomEvent<{ surfaceId?: string; url?: string }>).detail;
      if (detail?.url && (!detail.surfaceId || detail.surfaceId === surfaceId)) navigate(detail.url);
    };
    document.addEventListener('wmux:refresh-surface', onRefresh);
    window.addEventListener('wmux:browser-navigate', onNavigate);
    return () => {
      document.removeEventListener('wmux:refresh-surface', onRefresh);
      window.removeEventListener('wmux:browser-navigate', onNavigate);
    };
  }, [surfaceId, command, navigate]);

  return <div className="browser-pane" onFocusCapture={() => onActivate?.()}>
    <div className="browser-pane__chrome">
      <AddressBar url={isBlank ? '' : currentUrl} isLoading={state?.loading ?? false}
        canGoBack={state?.canGoBack ?? false} canGoForward={state?.canGoForward ?? false}
        onNavigate={navigate} onBack={() => command({ type: 'back' })} onForward={() => command({ type: 'forward' })}
        onReload={() => command({ type: 'reload' })} onStop={() => command({ type: 'stop' })}
        onDevTools={() => { if (state) void window.wmux.browser.focusDevTools(state.guestId); }}
        onMoveToWorkspace={onMoveToWorkspace} onClosePanel={onClosePanel} />
      {hoverUrl && !isBlank && <div className="browser-pane__link-status" title={hoverUrl}>{hoverUrl}</div>}
    </div>
    <div ref={bodyRef} className="browser-pane__body" data-browser-guest-id={ready ? state?.guestId : undefined}>
      {frame && <img className="browser-pane__frame" src={frame} alt="" draggable={false} />}
      {currentView?.error ? <div className="browser-pane__blank" role="alert">
        {t('browser.profileError', 'Could not start an isolated browser. Close this tab and open a new one.')}
      </div> : isBlank && <div className="browser-pane__blank">
        <p className="browser-pane__blank-title">{t('browser.blank.title', 'No page open')}</p>
        <p className="browser-pane__blank-hint">{t('browser.blank.hint', 'Type a URL above, or set a start page in Settings → Browser.')}</p>
      </div>}
    </div>
  </div>;
}
