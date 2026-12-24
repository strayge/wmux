import { useState, useRef, useCallback, useEffect, type CSSProperties } from 'react';
import AddressBar from './AddressBar';
import { useT } from '../../i18n';
import { popupBridgeSource } from './popup-bridge';
import { BROWSER_BLANK_PAGE } from '../../utils/browser-start-page';
import { useKeepRendering } from '../../utils/browser-keep-rendering';
import { openInNewBrowserTab } from '../../utils/open-in-browser';
import { buildBrowserContextMenu, isTabOpenableUrl, linkStatusText } from '../../../shared/browser-context-menu';
import { labelBrowserMenu, runBrowserMenuAction } from './browser-menu-actions';
import { activeHistoryUrl, encodeHistoryRestoreSrc, sameBrowserHistory, sanitizeBrowserHistory, type BrowserHistory } from '../../../shared/browser-history';
import { useStore } from '../../store';
import { newBrowserSurfaceId, remapBrowserId } from '../../store/browser-identity';
import '../../styles/browser.css';

export interface BrowserPaneProps {
  onMoveToWorkspace?: () => void;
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

/** Restore only a stack whose active page agrees with the caller's start-page policy. */
export function historyRestoreSrc(initialUrl: string, history: BrowserHistory | undefined): string | null {
  const clean = sanitizeBrowserHistory(history);
  if (!clean || clean.entries.length < 2 || activeHistoryUrl(clean) !== initialUrl) return null;
  return encodeHistoryRestoreSrc(clean);
}

export function resolveInputUrl(input: string): string {
  if (/^https?:\/\//.test(input)) return input;
  if (input.includes('.') && !input.includes(' ')) return 'https://' + input;
  return `https://www.google.com/search?q=${encodeURIComponent(input)}`;
}

export const KEEP_RENDERING_STYLE: CSSProperties = { visibility: 'visible', opacity: 0, pointerEvents: 'none' };

/** Hidden leased guests keep painting without taking clicks or keyboard focus. */
export function webviewHiding(s: { isBlank: boolean; visible: boolean; keepRendering: boolean }): { style?: CSSProperties; tabIndex?: number } {
  if (s.isBlank) return { style: { visibility: 'hidden' } };
  if (!s.visible && s.keepRendering) return { style: KEEP_RENDERING_STYLE, tabIndex: -1 };
  return {};
}

export default function BrowserPane(props: BrowserPaneProps) {
  const t = useT();
  const [profile, setProfile] = useState<{ id: string; partition?: string } | null>(null);
  useEffect(() => {
    let live = true;
    // Fail closed: even a history restore cannot create a default-session guest.
    void window.wmux.browser.prepareProfile(props.surfaceId).then((partition: string) => {
      if (live) setProfile({ id: props.surfaceId, partition });
    }).catch((error: unknown) => {
      if (!live) return;
      if (!String(error).includes('browser_surface_conflict')) {
        setProfile({ id: props.surfaceId });
        return;
      }
      const next = newBrowserSurfaceId();
      const state = useStore.getState();
      for (const ws of state.workspaces) {
        state.updateWorkspaceMetadata(ws.id, {
          splitTree: remapBrowserId(ws.splitTree, props.surfaceId, next),
          ...(ws.browserSurfaceId === props.surfaceId ? { browserSurfaceId: next } : {}),
        });
      }
    });
    return () => { live = false; };
  }, [props.surfaceId]);
  if (!profile || profile.id !== props.surfaceId) return <div className="browser-pane" role="status" />;
  if (!profile.partition) return <div className="browser-pane" role="alert">
    {t('browser.profileError', 'Could not start an isolated browser. Close this tab and open a new one.')}
  </div>;
  return <ReadyBrowserPane key={profile.partition} {...props} partition={profile.partition} />;
}

function ReadyBrowserPane({ onMoveToWorkspace, initialUrl = BROWSER_BLANK_PAGE, surfaceId, onUrlChange,
  onTitleChange, initialHistory, onHistoryChange, visible = true, onActivate, focused, onOpenInNewTab,
  partition }: BrowserPaneProps & { partition: string }) {
  const t = useT();
  const keepRendering = useKeepRendering(surfaceId);
  // src is immutable; subsequent navigations use loadURL once, not a second src load.
  const [initialSrc] = useState(() => historyRestoreSrc(initialUrl, initialHistory) ?? initialUrl);
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [isLoading, setIsLoading] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [hoverUrl, setHoverUrl] = useState('');
  const webviewRef = useRef<any>(null);
  const mountedRef = useRef(true);
  const activateRef = useRef(onActivate);
  activateRef.current = onActivate;
  const onUrlChangeRef = useRef(onUrlChange);
  onUrlChangeRef.current = onUrlChange;
  const onHistoryChangeRef = useRef(onHistoryChange);
  onHistoryChangeRef.current = onHistoryChange;
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const lastHistoryRef = useRef<BrowserHistory | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const onOpenInNewTabRef = useRef(onOpenInNewTab);
  onOpenInNewTabRef.current = onOpenInNewTab;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const navigate = useCallback((url: string) => { webviewRef.current?.loadURL(resolveInputUrl(url)).catch(() => {}); }, []);
  const goBack = useCallback(() => webviewRef.current?.goBack(), []);
  const goForward = useCallback(() => webviewRef.current?.goForward(), []);
  const reload = useCallback(() => webviewRef.current?.reload(), []);
  const stop = useCallback(() => webviewRef.current?.stop(), []);
  const openDevTools = useCallback(() => {
    const id = webviewRef.current?.getWebContentsId?.();
    if (typeof id === 'number') window.wmux?.browser?.focusDevTools?.(id);
  }, []);

  useEffect(() => {
    const onRefresh = (event: Event) => {
      if ((event as CustomEvent<{ surfaceId?: string }>).detail?.surfaceId === surfaceId) reload();
    };
    document.addEventListener('wmux:refresh-surface', onRefresh);
    return () => document.removeEventListener('wmux:refresh-surface', onRefresh);
  }, [reload, surfaceId]);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    const refreshHistory = () => {
      if (!onHistoryChangeRef.current) return;
      let id: number | undefined;
      try { id = wv.getWebContentsId?.(); } catch { return; }
      if (typeof id !== 'number') return;
      window.wmux?.browser?.getHistory?.(id).then((history: BrowserHistory | null) => {
        if (!history || !mountedRef.current || sameBrowserHistory(history, lastHistoryRef.current)) return;
        lastHistoryRef.current = history;
        onHistoryChangeRef.current?.(history);
      }).catch(() => {});
    };
    const reportUrl = (url: string) => { setCurrentUrl(url); onUrlChangeRef.current?.(url); };
    const onNavigate = (e: any) => {
      if (e.isMainFrame === false) return;
      reportUrl(e.url);
      setCanGoBack(wv.canGoBack());
      setCanGoForward(wv.canGoForward());
      refreshHistory();
    };
    const onNewDocument = (e: any) => {
      if (e.isMainFrame === false) return;
      onNavigate(e);
      // An untitled new document may never fire page-title-updated.
      onTitleChangeRef.current?.('');
    };
    const onTitle = (e: any) => onTitleChangeRef.current?.(e.title ?? '');
    const onStartLoad = () => setIsLoading(true);
    const onStopLoad = () => { setIsLoading(false); reportUrl(wv.getURL()); refreshHistory(); };
    const onFailLoad = (e: any) => {
      // ERR_ABORTED means interrupted navigation, not a lost document.
      if (e?.isMainFrame !== false && e?.errorCode !== -3) onTitleChangeRef.current?.('');
    };
    const listeners = { 'did-navigate': onNewDocument, 'did-navigate-in-page': onNavigate,
      'page-title-updated': onTitle, 'did-start-loading': onStartLoad,
      'did-stop-loading': onStopLoad, 'did-fail-load': onFailLoad };
    for (const [event, listener] of Object.entries(listeners)) wv.addEventListener(event, listener);
    return () => { for (const [event, listener] of Object.entries(listeners)) wv.removeEventListener(event, listener); };
  }, []);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    const onTargetUrl = (e: any) => setHoverUrl(linkStatusText(e?.url));
    const clearHover = () => setHoverUrl('');
    const onStartNavigation = (e: any) => { if (e?.isMainFrame !== false) clearHover(); };
    const onContextMenu = (e: any) => {
      const params = e?.params ?? {};
      const entries = buildBrowserContextMenu(params, { canGoBack: !!wv.canGoBack?.(), canGoForward: !!wv.canGoForward?.() });
      const show = window.wmux?.browser?.showContextMenu;
      if (!show) return;
      show(labelBrowserMenu(entries, tRef.current)).then((action: Parameters<typeof runBrowserMenuAction>[0] | null) => {
        if (!action || !mountedRef.current) return;
        runBrowserMenuAction(action, {
          linkURL: params.linkURL ?? '', srcURL: params.srcURL ?? '', x: params.x ?? 0, y: params.y ?? 0,
          webview: wv,
          openInNewTab: (url) => {
            if (onOpenInNewTabRef.current) onOpenInNewTabRef.current(url);
            else if (!openInNewBrowserTab(url)) wv?.loadURL?.(url)?.catch?.(() => {});
          },
          openExternal: (url) => window.wmux?.system?.openExternal?.(url),
          copyText: (text) => { window.wmux?.clipboard?.writeText?.(text)?.catch?.(() => {}); },
          copyImage: () => {
            let id: unknown;
            try { id = wv.getWebContentsId?.(); } catch { return; }
            if (typeof id === 'number') window.wmux?.browser?.copyImage?.(id)?.catch?.(() => {});
          },
        });
      }).catch(() => {});
    };
    const listeners = { 'update-target-url': onTargetUrl, 'context-menu': onContextMenu,
      'did-start-navigation': onStartNavigation, mouseleave: clearHover };
    for (const [event, listener] of Object.entries(listeners)) wv.addEventListener(event, listener);
    return () => { for (const [event, listener] of Object.entries(listeners)) wv.removeEventListener(event, listener); };
  }, []);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    const onFocus = () => activateRef.current?.();
    wv.addEventListener('focus', onFocus);
    return () => wv.removeEventListener('focus', onFocus);
  }, []);
  useEffect(() => {
    const wv = webviewRef.current;
    if (focused === false && wv && document.activeElement === wv) wv.blur();
  }, [focused]);

  const lastRecoveryRef = useRef(0);
  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    // The bridge is document-local; SPA re-entry is idempotent.
    const onDomReady = () => { wv.executeJavaScript?.(popupBridgeSource()).catch(() => {}); };
    const onGone = () => {
      const now = Date.now();
      if (now - lastRecoveryRef.current < 10_000) return;
      lastRecoveryRef.current = now;
      try { wv.reload(); } catch { /* already torn down */ }
    };
    wv.addEventListener('dom-ready', onDomReady);
    wv.addEventListener('render-process-gone', onGone);
    wv.addEventListener('crashed', onGone);
    wv.addEventListener('destroyed', onGone);
    return () => {
      wv.removeEventListener('dom-ready', onDomReady);
      wv.removeEventListener('render-process-gone', onGone);
      wv.removeEventListener('crashed', onGone);
      wv.removeEventListener('destroyed', onGone);
    };
  }, []);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.url && (!detail.surfaceId || detail.surfaceId === surfaceId)) navigate(detail.url);
    };
    window.addEventListener('wmux:browser-navigate', handler);
    return () => window.removeEventListener('wmux:browser-navigate', handler);
  }, [navigate, surfaceId]);

  useEffect(() => window.wmux?.browser?.onOpenInNewTab?.((guestId: number, url: string) => {
    const wv = webviewRef.current;
    let ownId: number | undefined;
    try { ownId = wv?.getWebContentsId?.(); } catch { return; }
    if (ownId !== guestId || !isTabOpenableUrl(url)) return;
    if (onOpenInNewTabRef.current) onOpenInNewTabRef.current(url, { background: true });
    else if (!openInNewBrowserTab(url)) wv?.loadURL?.(url)?.catch?.(() => {});
  }), []);

  const isBlank = !currentUrl || currentUrl === BROWSER_BLANK_PAGE;
  return <div className="browser-pane">
    <AddressBar url={isBlank ? '' : currentUrl} isLoading={isLoading} canGoBack={canGoBack} canGoForward={canGoForward}
      onNavigate={navigate} onBack={goBack} onForward={goForward} onReload={reload} onStop={stop}
      onDevTools={openDevTools} onMoveToWorkspace={onMoveToWorkspace} />
    <div className="browser-pane__body">
      {/* @ts-ignore — webview is an Electron-specific HTML element */}
      <webview ref={webviewRef} src={initialSrc} partition={partition} {...{ allowpopups: 'true' }}
        className="browser-pane__webview" {...webviewHiding({ isBlank, visible, keepRendering })} />
      {isBlank && <div className="browser-pane__blank">
        <p className="browser-pane__blank-title">{t('browser.blank.title', 'No page open')}</p>
        <p className="browser-pane__blank-hint">{t('browser.blank.hint', 'Type a URL above, or set a start page in Settings → Browser.')}</p>
      </div>}
      {hoverUrl && !isBlank && <div className="browser-pane__link-status" title={hoverUrl}>{hoverUrl}</div>}
    </div>
  </div>;
}
