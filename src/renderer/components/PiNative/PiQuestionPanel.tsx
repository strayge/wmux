import { useLayoutEffect, useMemo, useRef, useState, type MouseEventHandler, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { PiQuestion } from '../../../shared/pi-questions';
import type { PiQuestionsPresentation } from '../../utils/pi-native-presentation';
import { renderNativeMarkdown } from '../NativeAgent/native-markdown';
import { PiQuestionPreview } from './PiQuestionPreview';
import { useT } from '../../i18n';

export function PreviewSizeButton({ maximized, disabled, onClick }: {
  maximized?: boolean; disabled?: boolean; onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  const t = useT();
  const label = `${t('pi.questions.preview')}: ${t(maximized ? 'titlebar.restore' : 'titlebar.maximize')}`;
  return <button type="button" className="pi-questions__preview-size" disabled={disabled} title={label} aria-label={label} onClick={onClick}>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d={maximized ? 'M1 6h5V1m4 0v5h5m0 4h-5v5m-4 0v-5H1' : 'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4'} />
    </svg>
  </button>;
}

/** Portal outside the inert Pi surface. Only an explicit maximize spans other panes. */
export default function PiQuestionPanel({ state, questions, anchor, visible, refresh, close, covered }: {
  state: PiQuestionsPresentation; questions: PiQuestion[]; anchor: RefObject<HTMLElement | null>;
  visible: boolean; refresh: () => void; close: () => void; covered: (full: boolean) => void;
}) {
  const t = useT();
  const [bounds, setBounds] = useState({ left: 0, width: 0, top: 0, height: 0 });
  const tabs = useRef<HTMLDivElement>(null);
  const panel = state.panel;
  const page = panel && state.pages.get(panel.key);
  const question = questions.find(q => q.id === page?.questionId);
  const variants = useMemo(() => question ? [
    ...(question.preview ? [{ id: undefined, label: question.label, preview: question.preview }] : []),
    ...question.options.filter(o => o.preview).map(o => {
      // Match the visible answer text without nesting Markdown links inside tab buttons.
      const template = document.createElement('template');
      template.innerHTML = renderNativeMarkdown(o.label, false);
      return { id: o.id, label: template.content.textContent?.trim() || o.label, preview: o.preview! };
    }),
  ] : [], [question]);
  useLayoutEffect(() => {
    if (!visible || !panel || !anchor.current) return;
    const position = () => {
      if (panel.maximized) {
        // Leave the native traffic lights and draggable window controls accessible.
        const top = document.querySelector('.titlebar')?.getBoundingClientRect().bottom ?? 0;
        setBounds({ left: 0, top, width: window.innerWidth, height: window.innerHeight - top });
        return;
      }
      const rect = anchor.current!.getBoundingClientRect();
      const inset = 16;
      setBounds({ left: rect.left + inset, top: rect.top + inset, width: Math.max(0, rect.width - 2 * inset), height: Math.max(0, rect.height - 2 * inset) });
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    observer?.observe(anchor.current);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => { observer?.disconnect(); window.removeEventListener('resize', position); document.removeEventListener('scroll', position, true); };
  }, [visible, panel?.maximized, anchor]);
  useLayoutEffect(() => { covered(visible && !!panel); }, [visible, !!panel, covered]);
  useLayoutEffect(() => () => covered(false), [covered]);
  useLayoutEffect(() => {
    if (!visible || !panel) return;
    const tab = tabs.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    tab?.focus({ preventScroll: true });
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [visible, panel?.key]);
  const toggleSize = () => {
    if (!state.panel) return;
    state.panel.maximized = !state.panel.maximized;
    refresh();
  };
  const escape = () => {
    if (!panel?.maximized) return close();
    toggleSize();
    tabs.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
  };
  if (!state.pages.size) return null;
  return createPortal(<>
    {visible && panel && <div className="pi-questions__backdrop" aria-hidden="true" onClick={e => { e.stopPropagation(); close(); }} />}
    <aside className="pi-native pi-questions__panel" data-browser-cover hidden={!visible || !panel} aria-label={t('pi.questions.previewPanel')}
    data-maximized={panel?.maximized || undefined} style={{ ...bounds, font: anchor.current ? getComputedStyle(anchor.current).font : undefined }}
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
      <PreviewSizeButton maximized={panel?.maximized} onClick={toggleSize} />
      <button aria-label={t('pi.questions.closePanel')} onClick={close}>×</button>
    </header>
    <div className="pi-questions__pages">{Array.from(state.pages.values()).map(p => {
      const active = visible && p.key === panel?.key;
      return <div key={p.key} hidden={!active} className="pi-questions__page"><PiQuestionPreview html={p.html} title={active ? variants.find(v => v.id === p.optionId)?.label ?? p.title : p.title} visible={active} onEscape={escape} /></div>;
    })}</div>
  </aside></>, anchor.current?.closest('.app-lock__app') ?? document.body);

  function open(index: number) {
    const variant = variants[index];
    if (!question || !variant) return;
    const key = JSON.stringify([question.id, variant.id]);
    state.pages.set(key, { key, questionId: question.id, optionId: variant.id, html: variant.preview.html, title: variant.label });
    state.panel = { key, maximized: !!panel?.maximized };
    refresh();
  }
}
