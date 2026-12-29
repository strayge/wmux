/** Portals escape pane clipping while retaining document-local keyboard and dismissal ownership. */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from '../../store';
import { sidebarTextScale } from '../../store/settings-slice';
export default function NativePopup({ anchor, above = false, close, children, role = 'menu', label }: { anchor: { x: number; y: number; owner: HTMLElement }; above?: boolean; close: () => void; children: ReactNode; role?: string; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const contextMenu = role === 'menu';
  const fontFamily = useStore(s => contextMenu ? 'var(--ui-font)' : s.terminalPrefs.fontFamily);
  const fontSize = useStore(s => contextMenu ? 12.5 * sidebarTextScale(s.sidebarPrefs.textScale) : s.terminalPrefs.fontSize);
  useLayoutEffect(() => {
    const el = ref.current!;
    const position = () => {
      const rect = el.getBoundingClientRect();
      el.style.left = `${Math.max(4, Math.min(window.innerWidth - rect.width - 4, anchor.x))}px`;
      el.style.top = `${Math.max(4, Math.min(window.innerHeight - rect.height - 4, above ? anchor.y - rect.height : anchor.y))}px`;
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    observer?.observe(el);
    (el.querySelector<HTMLInputElement>('input') ?? el.querySelector<HTMLElement>('[aria-selected="true"]:not(:disabled)')
      ?? el.querySelector<HTMLElement>('button:not(:disabled)') ?? el.querySelector<HTMLElement>('[tabindex="-1"]'))?.focus({ preventScroll: true });
    const dismiss = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
    const scroll = (e: Event) => {
      if (e.target === e.currentTarget || e.target instanceof Element && e.target.contains(anchor.owner)) close();
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('scroll', scroll);
    window.addEventListener('resize', close);
    return () => { observer?.disconnect(); document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('scroll', scroll, true); window.removeEventListener('scroll', scroll); window.removeEventListener('resize', close); };
  }, [anchor, above, close]);
  return createPortal(<div ref={ref} data-browser-cover className="native-agent native-agent__popup" style={{ fontFamily: fontFamily || undefined, fontSize: fontSize || 13 }} role={role} aria-label={label} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }} onClick={e => e.stopPropagation()} onKeyDown={e => {
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return;
    if (e.key === 'Escape' || e.key === 'Tab') { if (e.key === 'Escape') e.preventDefault(); close(); anchor.owner.focus({ preventScroll: true }); }
    const editing = e.target instanceof HTMLInputElement;
    if (editing && (e.key === 'Home' || e.key === 'End')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault(); const items = Array.from(ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = at < 0 ? (e.key === 'ArrowUp' ? items.length - 1 : 0) : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : next]?.focus();
    }
  }}>{children}</div>, document.body);
}
