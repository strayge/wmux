import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { WebviewTag, DidFailLoadEvent } from 'electron';
import { useT } from '../../i18n';
import { useBrowserPreviews } from './browser-preview-state';
import { BROWSER_PREVIEW_PARTITION, type BrowserPreviewDescriptor } from '../../../shared/browser-preview';
import '../../styles/browser-preview.css';

function LocalPreview({ workspaceId, descriptor, visible }: {
  workspaceId: string; descriptor: BrowserPreviewDescriptor; visible: boolean;
}) {
  const t = useT();
  const guest = useRef<WebviewTag>(null);
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    const view = guest.current;
    if (!view) return;
    const fail = (event: DidFailLoadEvent) => {
      if (event.isMainFrame !== false && event.errorCode !== -3) setFailed(true);
    };
    const crash = () => setFailed(true);
    view.addEventListener('did-fail-load', fail);
    view.addEventListener('render-process-gone', crash);
    return () => {
      view.removeEventListener('did-fail-load', fail);
      view.removeEventListener('render-process-gone', crash);
    };
  }, []);
  const reload = async () => {
    if (retrying) return;
    setRetrying(true);
    try { await window.wmux.browser.reloadPreview(workspaceId, descriptor.id, descriptor.revision); }
    catch { setFailed(true); }
    finally { setRetrying(false); }
  };
  return <div className="browser-preview">
    <div className="browser-preview__toolbar">{t('browser.preview.label')}
      <button disabled={retrying} onClick={() => void reload()}>{t('addressBar.reload')}</button>
    </div>
    {failed && <div role="alert">{t('browser.preview.loadFailed')}</div>}
    <webview ref={guest} src={descriptor.url} partition={BROWSER_PREVIEW_PARTITION}
      className="browser-preview__guest" tabIndex={visible && !failed ? 0 : -1}
      style={{ visibility: visible && !failed ? 'visible' : 'hidden' }} />
  </div>;
}

/** A local guest never joins BrowserPane's history, docking or CDP machinery. */
export default function BrowserPanelDisplay({ workspaceId, visible, children }: {
  workspaceId: string; visible: boolean; children: ReactNode;
}) {
  const descriptor = useBrowserPreviews((state) => state.previews[workspaceId]);
  return descriptor
    ? <LocalPreview key={`${descriptor.id}:${descriptor.revision}`} workspaceId={workspaceId}
      descriptor={descriptor} visible={visible} />
    : children;
}
