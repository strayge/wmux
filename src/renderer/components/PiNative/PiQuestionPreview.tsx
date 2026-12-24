import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import type { PiPreviewLayout, PiQuestionPreviewApi } from '../../../shared/types';
import { measurePiPreviewSlot, subscribeBrowserLayout } from '../Browser/use-browser-view-layout';

export interface PiQuestionPreviewProps {
  html: string;
  title: string;
  visible: boolean;
  onEscape: () => void;
}

/** The desktop owns only a slot; untrusted HTML never enters its DOM or session. */
export function PiQuestionPreview({ html, title, visible, onEscape }: PiQuestionPreviewProps) {
  const t = useT();
  const bodyRef = useRef<HTMLDivElement>(null);
  const escapeRef = useRef({ visible, onEscape });
  escapeRef.current = { visible, onEscape };
  const updateRef = useRef<(layout: PiPreviewLayout) => void>(() => {});
  const activateRef = useRef<() => void>(() => {});
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    const api = window.wmux?.piQuestionPreview as PiQuestionPreviewApi | undefined;
    setReady(false);
    setFailed(false);
    if (!api) { setFailed(true); return; }
    const slot = crypto.randomUUID();
    let alive = true;
    let mounted = false;
    let loaded = false;
    let failed = false;
    let latest: PiPreviewLayout = { mode: 'hidden' };
    let last = '';
    const place = () => {
      if (!loaded) return;
      const key = JSON.stringify(latest);
      if (key === last) return;
      last = key;
      void api.layout(slot, latest).catch(() => {});
    };
    updateRef.current = layout => {
      latest = layout;
      if (layout.mode === 'hidden') failed = false;
      if (loaded) { place(); return; }
      if (layout.mode !== 'visible' || mounted || failed) return;
      mounted = true;
      setFailed(false);
      void api.mount(slot, html).then(() => {
        if (!alive) return;
        loaded = true;
        setReady(true);
        place();
      }).catch(() => {
        if (!alive) return;
        mounted = false;
        failed = true;
        setFailed(true);
      });
    };
    activateRef.current = () => {
      if (loaded && latest.mode === 'visible') void api.activate(slot).catch(() => {});
    };
    const unsubscribeEscape = api.onEscape(id => {
      if (id === slot && escapeRef.current.visible) escapeRef.current.onEscape();
    });
    const unsubscribeEvicted = api.onEvicted(id => {
      if (id !== slot) return;
      mounted = false;
      loaded = false;
      failed = false;
      last = '';
      setReady(false);
      // Do not immediately fight capacity pressure. A subsequent reveal/layout
      // event is the only thing which may request a replacement guest.
    });
    return () => {
      alive = false;
      updateRef.current = () => {};
      activateRef.current = () => {};
      unsubscribeEscape();
      unsubscribeEvicted();
      if (mounted) void api.release(slot).catch(() => {});
    };
  }, [html]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !visible) { updateRef.current({ mode: 'hidden' }); return; }
    const update = () => updateRef.current(measurePiPreviewSlot(body));
    const unsubscribe = subscribeBrowserLayout(update);
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    // Class/style observation belongs only to this slot and its ancestry,
    // never to every terminal or transcript mutation in the document.
    const attributes = new MutationObserver(update);
    for (let el: HTMLElement | null = body; el; el = el.parentElement) {
      resize?.observe(el);
      attributes.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'hidden', 'inert'] });
    }
    return () => {
      unsubscribe();
      resize?.disconnect();
      attributes.disconnect();
      updateRef.current({ mode: 'hidden' });
    };
  }, [visible, html]);

  return <div ref={bodyRef} className="pi-question-preview" role="region" aria-label={title} tabIndex={visible ? 0 : -1}
    aria-description={t('pi.questions.previewDescription')}
    onKeyDown={event => {
      if (!visible || event.target !== event.currentTarget || !event.nativeEvent.isTrusted || event.repeat
        || (event.key !== 'Enter' && event.key !== ' ')
        || measurePiPreviewSlot(event.currentTarget).mode !== 'visible') return;
      event.preventDefault();
      event.stopPropagation();
      activateRef.current();
    }}
    style={{ width: '100%', height: '100%', minHeight: 160, overflow: 'hidden', background: 'var(--bg-primary)' }}>
    {!ready && <span role="status">{failed ? t('pi.questions.previewUnavailable') : t('pi.questions.loadingPreview')}</span>}
  </div>;
}
