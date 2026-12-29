import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type { Translator } from '../../i18n';
import '../../styles/native-questions.css';

const editor = '.native-agent__composer :is(textarea,[role="textbox"])';

export function quietQuestionArrival(pane: HTMLElement | null, draft: string, attachments?: number) {
  return !!(draft.trim() || attachments) && pane?.querySelector(editor) === document.activeElement;
}

/** Replacing a request can put the next decision directly under a double click. */
export function NativeDialogActions({ children }: { children: ReactNode }) {
  return <div className="native-agent__dialog-actions" onClickCapture={e => { if (e.detail > 1) e.stopPropagation(); }}>{children}</div>;
}

export interface QuestionView { active?: string; collapsed: boolean; height?: number }
interface Tab { id: string; label: string; prompt: string; answered: boolean }

export function QuestionOption({ index, name, checked, select, label, description, multi, actions, children }: {
  index: number; name: string; checked: boolean; select: () => void; label: ReactNode; description?: ReactNode;
  multi?: boolean; actions?: ReactNode; children?: ReactNode;
}) {
  return <div data-option-index={index} className={`native-questions__option${checked ? ' is-selected' : ''}`}>
    <div className="native-questions__bar">
      <label><input type={multi ? 'checkbox' : 'radio'} name={name} checked={checked} onChange={select} />
        <span>{label}{description && <small>{description}</small>}</span>
      </label>
      {actions}
    </div>
    {children}
  </div>;
}

/** Only navigation and layout are shared. Answer drafts and permission to send belong to the request owner. */
export default function NativeQuestions({ t, tabs, view, change, unseen, shown = true, disabled, positionLog, headerAction, discard, sendLabel, send, children }: {
  t: Translator; tabs: Tab[]; view: QuestionView; change: (patch: Partial<QuestionView>) => void;
  unseen?: ReadonlySet<string>; shown?: boolean; disabled: boolean; positionLog?: () => void;
  headerAction?: ReactNode; discard?: () => void; sendLabel: string; send: () => void; children: (focusContinue: () => void) => ReactNode;
}) {
  const tray = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const collapsed = useRef<HTMLButtonElement>(null);
  const focusAfter = useRef<(() => void) | undefined>(undefined);
  const [size, setSize] = useState({ max: 500, auto: 360 });
  const dragging = useRef<{ y: number; height: number } | undefined>(undefined);
  const [isDragging, setDragging] = useState(false);
  const activeIndex = tabs.findIndex(q => q.id === view.active);
  const answered = tabs.filter(q => q.answered).length;
  const discardLabel = `${t('pi.questions.title')}: ${t('markdown.discardAndClose')}`;
  const progress = t('pi.questions.progress').replace('{answered}', String(answered)).replace('{total}', String(tabs.length));
  const next = tabs.slice(activeIndex).find(q => !q.answered) ?? tabs.find(q => !q.answered);
  const form = () => body.current?.querySelector<HTMLElement>('.native-questions__question:not([hidden])');
  const focusContinue = () => {
    // Note completion can enable Send in the same commit, so check the updated controls.
    focusAfter.current = () => {
      const el = tray.current;
      const target = el?.querySelector<HTMLButtonElement>('.native-questions__send:enabled')
        ?? el?.querySelector<HTMLButtonElement>('[data-next-question]:enabled')
        ?? el?.querySelector<HTMLButtonElement>('[data-question-tab]:not(.is-answered)');
      target?.focus({ preventScroll: true });
    };
  };
  const show = (tab: Tab) => {
    focusAfter.current = () => {
      if (body.current) body.current.scrollTop = 0;
      const target = tabs.length > 1 ? tray.current?.querySelector<HTMLElement>('[aria-pressed="true"][data-question-tab]')
        : form()?.querySelector<HTMLElement>('input:not(:disabled), textarea:not([hidden]):not(:disabled), [role="textbox"]:not([hidden])') ?? form()?.querySelector<HTMLElement>('button:not(:disabled)');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    change({ active: tab.id, collapsed: false });
  };
  useLayoutEffect(() => { const fn = focusAfter.current; focusAfter.current = undefined; fn?.(); });
  useLayoutEffect(() => {
    const el = tray.current, parent = el?.closest<HTMLElement>('.native-agent');
    const dock = el?.closest<HTMLElement>('.native-agent__dock');
    if (!el || !parent || !dock) return;
    const slot = el.closest<HTMLElement>('[data-question-slot]');
    const measure = () => {
      const other = Array.from(parent.children).filter(child => child !== dock && !child.classList.contains('native-agent__log'))
        .reduce((height, child) => height + (child as HTMLElement).offsetHeight, 0);
      // Count the request details even when the Codex dock's 85% limit makes them scroll.
      const expanded = el.querySelector<HTMLElement>('.native-questions__expanded');
      const overflow = slot ? slot.scrollHeight - slot.clientHeight : 0;
      const reserved = dock.offsetHeight + overflow - (expanded?.offsetHeight ?? 0);
      const max = slot ? Math.max(180, Math.floor(parent.clientHeight * .85) - reserved - other)
        : Math.max(100, parent.clientHeight - reserved - other);
      const next = { max, auto: Math.min(max, Math.max(210, Math.round(parent.clientHeight * .59))) };
      setSize(old => old.max === next.max && old.auto === next.auto ? old : next);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(parent); observer?.observe(el); observer?.observe(dock);
    if (slot) {
      observer?.observe(slot);
      if (el.parentElement) observer?.observe(el.parentElement);
    }
    const log = parent.querySelector('.native-agent__log'); if (log) observer?.observe(log);
    return () => observer?.disconnect();
  }, [shown, view.collapsed]);
  // Restore the log before Chromium reports intermediate tray growth as a user scroll.
  useLayoutEffect(() => {
    if (shown) positionLog?.();
  }, [shown, view.collapsed, view.active, size, view.height, !!positionLog]);
  const resize = (height: number) => change({ height: Math.min(size.max, Math.max(Math.min(180, size.max), height)) });
  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || !shown || view.collapsed) return;
    const target = e.target as HTMLElement;
    if (target.closest('dialog, [role="separator"]')) return;
    const editing = !!target.closest('textarea,input:not([type="radio"]):not([type="checkbox"]),[role="textbox"],[contenteditable="true"]');
    const key = e.key.toLowerCase();
    const section = form();
    if (!section) return;
    const option = target.closest<HTMLElement>('[data-option-index]');
    if (key === 'escape') {
      e.preventDefault(); e.stopPropagation();
      const back = editing && (option?.querySelector<HTMLElement>('[data-note]') ?? option?.querySelector<HTMLElement>('input[type="radio"],input[type="checkbox"]'));
      (back || tray.current?.closest('.native-agent')?.querySelector<HTMLElement>(editor))?.focus();
      return;
    }
    if (editing || disabled) return;
    if (e.repeat) {
      if (key === 'enter') e.preventDefault();
      return;
    }
    // Native radio arrows update both focus and the checked answer. Only use
    // the tray navigation shortcuts outside a radio group.
    if (target.matches('input[type="radio"]') && key.startsWith('arrow')) return;
    const choices = Array.from(section.querySelectorAll<HTMLInputElement>('input[type="radio"],input[type="checkbox"]'));
    const index = Number(option?.dataset.optionIndex ?? -1);
    if (key === 'arrowleft' || key === 'arrowright') show(tabs[(activeIndex + (key === 'arrowright' ? 1 : -1) + tabs.length) % tabs.length]);
    else if (key === 'arrowup' || key === 'arrowdown') choices[index < 0 ? 0 : (index + (key === 'arrowdown' ? 1 : -1) + choices.length) % choices.length]?.focus();
    else if (/^[1-9]$/.test(key)) {
      const choice = choices[Number(key) - 1];
      if (!choice || choice.closest('.native-questions__custom')) return;
      choice.focus(); choice.click();
    } else if (key === 'c') {
      const custom = section.querySelector<HTMLElement>('.native-questions__custom');
      if (!custom) return;
      const choice = custom.querySelector<HTMLInputElement>('input[type="radio"],input[type="checkbox"]');
      if (choice && !choice.checked) choice.click();
      else custom.querySelector<HTMLElement>('[data-custom-text]')?.focus();
    } else if (key === 'n') {
      const button = option?.querySelector<HTMLButtonElement>('[data-note]')
        ?? section.querySelector<HTMLButtonElement>('.is-selected [data-note]') ?? section.querySelector<HTMLButtonElement>('[data-note]');
      if (!button) return;
      if (button.getAttribute('aria-expanded') === 'true') button.closest('[data-option-index]')?.querySelector<HTMLElement>('textarea,[role="textbox"]')?.focus();
      else button.click();
    } else return;
    e.preventDefault(); e.stopPropagation();
  };
  return <><div hidden={!shown} className="native-questions" ref={tray} data-manual={view.height !== undefined || undefined} onKeyDown={keyDown}
    style={{ '--native-questions-height': `${Math.min(size.max, view.height ?? size.auto)}px` } as CSSProperties}>
    <button ref={collapsed} className="native-questions__collapsed" hidden={!view.collapsed} onClick={() => show(next ?? tabs[activeIndex])}>
      <span>{progress}</span><span>•</span><span className="native-questions__pending-prompt">{next?.prompt ?? t('pi.questions.ready')}</span>{!!unseen?.size && <span>{t('pi.questions.new').replace('{count}', String(unseen.size))}</span>}<span>⌃</span>
    </button>
    <div hidden={view.collapsed} className="native-questions__expanded">
      <button className="native-questions__handle" role="separator" aria-label={t('pi.questions.resize')} aria-orientation="horizontal" aria-valuemin={Math.min(180, size.max)} aria-valuemax={Math.round(size.max)} aria-valuenow={Math.round(Math.min(size.max, view.height ?? size.auto))} title={t('pi.resizeHint')}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
          dragging.current = { y: e.clientY, height: e.currentTarget.parentElement!.offsetHeight || size.auto }; setDragging(true);
        }} onPointerMove={e => { if (dragging.current) resize(dragging.current.height + (dragging.current.y - e.clientY) / (e.currentTarget.currentCSSZoom || 1)); }}
        onPointerUp={e => { dragging.current = undefined; setDragging(false); if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }} onLostPointerCapture={() => { dragging.current = undefined; setDragging(false); }} onPointerCancel={() => { dragging.current = undefined; setDragging(false); }}
        onDoubleClick={() => change({ height: undefined })} onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
          if (e.key === 'Home') change({ height: undefined });
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') resize((view.height ?? tray.current?.getBoundingClientRect().height ?? size.auto) + (e.key === 'ArrowUp' ? 30 : -30));
          else return;
          e.preventDefault(); e.stopPropagation();
        }} />
      <header className="native-questions__head"><strong>{t('pi.questions.title')}</strong>
        <nav className="native-questions__tabs" aria-label={t('pi.questions.title')} hidden={tabs.length < 2}>{tabs.map(q => <button key={q.id} data-question-tab aria-pressed={q.id === view.active} className={q.answered ? 'is-answered' : unseen?.has(q.id) ? 'is-new' : ''} onClick={() => show(q)}><span>{q.answered ? '✓' : unseen?.has(q.id) ? '●' : ''}</span>{q.label}</button>)}</nav>
        {headerAction}
        {view.height !== undefined && <button className="native-questions__auto" onClick={() => change({ height: undefined })}>{t('pi.questions.auto')}</button>}
        <button data-fold aria-label={t('pi.questions.collapse')} onClick={() => { focusAfter.current = () => collapsed.current?.focus(); change({ collapsed: true }); }}>−</button>
        {discard && <button data-discard disabled={disabled} title={discardLabel} aria-label={discardLabel}
          onClick={e => { if (e.detail <= 1) discard(); }}>×</button>}
      </header>
      <div ref={body} className="native-questions__body">{children(focusContinue)}</div>
      <footer className="native-questions__bottom"><span>{progress}</span>
        {!!unseen?.size && <button className="native-questions__new" onClick={() => { const q = tabs.find(item => unseen.has(item.id)); if (q) show(q); }}>{t('pi.questions.reviewNew').replace('{count}', String(unseen.size))}</button>}
        {tabs.length > 1 && <><button aria-label={t('pi.questions.previous')} disabled={activeIndex <= 0} onClick={() => show(tabs[activeIndex - 1])}>←</button><button data-next-question disabled={activeIndex >= tabs.length - 1} onClick={() => show(tabs[activeIndex + 1])}>{t('pi.questions.next')}</button></>}
        <button className="native-questions__send" disabled={disabled || answered !== tabs.length} onClick={e => {
          const composer = e.currentTarget.closest('.native-agent')?.querySelector<HTMLElement>(editor);
          send();
          composer?.focus({ preventScroll: true });
        }}>{sendLabel}</button>
      </footer>
    </div>
  </div>
  {isDragging && <div className="native-questions__drag-cover" data-browser-cover />}</>;
}
