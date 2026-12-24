/** A temporary preview covers neighbouring panes, never changes their surfaces or layout. */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { PiQuestion } from '../../../shared/pi-questions';
import type { PiQuestionsPresentation } from '../../utils/pi-native-presentation';
import { PiQuestionPreview } from './PiQuestionPreview';
import { useT } from '../../i18n';

export default function PiQuestionPanel({ state, questions, anchor, visible, refresh, close, covered }: {
  state: PiQuestionsPresentation; questions: PiQuestion[]; anchor: RefObject<HTMLElement | null>;
  visible: boolean; refresh: () => void; close: () => void; covered: (full: boolean) => void;
}) {
  const t = useT();
  const [bounds, setBounds] = useState({ left: 0, right: 0, top: 0, height: 0, room: 0 });
  const tabs = useRef<HTMLDivElement>(null);
  const zoom = useRef<HTMLButtonElement>(null);
  const panel = state.panel;
  const narrow = bounds.room < 300;
  const full = narrow || !!panel?.zoom;
  const page = panel && state.pages.get(panel.key);
  const question = questions.find(q => q.id === page?.questionId);
  const variants = question ? [
    ...(question.preview ? [{ id: undefined, label: question.label, preview: question.preview }] : []),
    ...question.options.filter(o => o.preview).map(o => ({ id: o.id, label: o.label, preview: o.preview! })),
  ] : [];
  useLayoutEffect(() => {
    if (!visible || !panel || !anchor.current) return;
    const position = () => {
      const rect = anchor.current!.getBoundingClientRect();
      setBounds({ left: rect.left, right: rect.right, top: rect.top, height: rect.height, room: window.innerWidth - rect.right });
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    observer?.observe(anchor.current);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => { observer?.disconnect(); window.removeEventListener('resize', position); document.removeEventListener('scroll', position, true); };
  }, [visible, !!panel, anchor]);
  useLayoutEffect(() => { covered(visible && !!panel && full); }, [visible, !!panel, full, covered]);
  useLayoutEffect(() => () => covered(false), [covered]);
  useLayoutEffect(() => {
    if (!visible || !panel) return;
    const tab = tabs.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    tab?.focus({ preventScroll: true });
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [visible, panel?.key]);
  const escape = () => {
    if (!narrow && state.panel?.zoom) { state.panel.zoom = false; refresh(); zoom.current?.focus({ preventScroll: true }); }
    else close();
  };
  if (!state.pages.size) return null;
  return createPortal(<aside className="pi-native pi-questions__panel" data-browser-cover hidden={!visible || !panel} aria-label={t('pi.questions.previewPanel')}
    style={{ left: full ? bounds.left : bounds.right, top: bounds.top, width: full ? window.innerWidth - bounds.left : bounds.room, height: bounds.height, font: anchor.current ? getComputedStyle(anchor.current).font : undefined }}
    onClick={e => e.stopPropagation()} onKeyDown={e => {
      e.stopPropagation();
      if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape') { e.preventDefault(); escape(); }
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && (e.target as Element).closest('.pi-questions__variants')) {
        e.preventDefault();
        const index = variants.findIndex(v => v.id === page?.optionId);
        open((index + (e.key === 'ArrowRight' ? 1 : -1) + variants.length) % variants.length);
      }
    }}>
    <header className="pi-questions__panel-head">
      <span>{t('pi.questions.preview')}</span>
      <div ref={tabs} className="pi-questions__variants">{variants.map((v, index) => <button key={JSON.stringify([v.id])} aria-pressed={v.id === page?.optionId} onClick={() => open(index)}>{v.label}</button>)}</div>
      <button ref={zoom} hidden={narrow} aria-label={panel?.zoom ? t('pi.questions.restorePanel') : t('pi.questions.zoomPanel')} onClick={() => { if (state.panel) state.panel.zoom = !state.panel.zoom; refresh(); }}>{panel?.zoom ? t('pi.questions.restore') : t('pi.questions.zoom')}</button>
      <button aria-label={t('pi.questions.closePanel')} onClick={close}>×</button>
    </header>
    <div className="pi-questions__pages">{Array.from(state.pages.values()).map(p => {
      const active = visible && p.key === panel?.key;
      return <div key={p.key} hidden={!active} className="pi-questions__page"><PiQuestionPreview html={p.html} title={p.title} visible={active} onEscape={escape} /></div>;
    })}</div>
  </aside>, anchor.current?.closest('.app-lock__app') ?? document.body);

  function open(index: number) {
    const variant = variants[index];
    if (!question || !variant) return;
    const key = JSON.stringify([question.id, variant.id]);
    state.pages.set(key, { key, questionId: question.id, optionId: variant.id, html: variant.preview.html, title: variant.label });
    state.panel = { key, zoom: state.panel?.zoom ?? false };
    refresh();
  }
}
