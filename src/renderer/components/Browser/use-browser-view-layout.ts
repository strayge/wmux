import { useLayoutEffect, useState, type RefObject } from 'react';
import type { BrowserViewApi, BrowserViewLayout } from '../../../shared/browser-view';
import type { PiPreviewLayout } from '../../../shared/types';

// Native views sit above the entire DOM. Floating UI therefore covers every
// view, not just the pane which happens to own the menu or portal.
const COVER = '[data-browser-cover], [role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"], dialog[open]';
const LOCK = '[data-browser-locked]';
const RESIZE = '[data-browser-resize]';
type CoverState = { covered: boolean; locked: boolean };
const listeners = new Set<(state: CoverState) => void>();
let stopObserving: (() => void) | undefined;
let dragging = false;

export function isBrowserSlotShown(el: Element): boolean {
  if (!el.isConnected || el.closest('[data-hidden-layer], [inert], [hidden]')) return false;
  if (getComputedStyle(el).visibility === 'hidden') return false;
  for (let ancestor: Element | null = el; ancestor; ancestor = ancestor.parentElement) {
    if (getComputedStyle(ancestor).display === 'none') return false;
  }
  return true;
}

function coverState(): CoverState {
  return {
    locked: document.querySelector(LOCK) !== null,
    covered: dragging || Array.from(document.querySelectorAll(COVER)).some(isBrowserSlotShown),
  };
}

function publish(): void {
  const state = coverState();
  listeners.forEach((listener) => listener(state));
}

function observeCovers(): () => void {
  const relevantNode = (node: Node) => node instanceof Element
    && (node.matches(`${COVER}, ${LOCK}`) || node.querySelector(`${COVER}, ${LOCK}`) !== null);
  const observer = new MutationObserver((records) => {
    const relevant = records.some((record) => {
      // xterm continuously rewrites its rows. Never search those subtrees for
      // overlays, nor measure browser bounds in response to terminal output.
      if (record.target instanceof Element && record.target.closest('.xterm')) return false;
      if (record.type === 'attributes') return true;
      return [...record.addedNodes, ...record.removedNodes].some(relevantNode);
    });
    if (relevant) publish();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-browser-cover', 'data-browser-locked', 'data-browser-layout', 'data-hidden-layer', 'role', 'open', 'hidden', 'inert'],
  });
  const startResize = (event: Event) => {
    if (!(event.target instanceof Element) || !event.target.closest(RESIZE)) return;
    if ('button' in event && event.button !== 0) return;
    startDrag();
  };
  const startDrag = () => {
    if (dragging) return;
    dragging = true;
    publish();
  };
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    publish();
  };
  const scroll = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('.xterm')) return;
    publish();
  };
  const events: Array<[EventTarget, string, EventListener]> = [
    [document, 'pointerdown', startResize],
    [document, 'mousedown', startResize],
    [document, 'dragstart', (event) => {
      if (event.target instanceof Element && event.target.closest('.surface-tab, .workspace-row')) startDrag();
    }],
    [document, 'pointerup', endDrag],
    [document, 'pointercancel', endDrag],
    [document, 'mouseup', endDrag],
    [document, 'dragend', endDrag],
    [document, 'drop', endDrag],
    [document, 'visibilitychange', publish],
    [window, 'blur', endDrag],
    [window, 'resize', publish],
    [window, 'scroll', scroll],
  ];
  if (window.visualViewport) {
    events.push([window.visualViewport, 'resize', publish], [window.visualViewport, 'scroll', publish]);
  }
  events.forEach(([target, name, handler]) => target.addEventListener(name, handler, true));
  return () => {
    observer.disconnect();
    events.forEach(([target, name, handler]) => target.removeEventListener(name, handler, true));
    dragging = false;
  };
}

export function subscribeBrowserLayout(listener: (state: CoverState) => void): () => void {
  listeners.add(listener);
  stopObserving ??= observeCovers();
  listener(coverState());
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      stopObserving?.();
      stopObserving = undefined;
    }
  };
}

/** Native preview bounds stop at scrollports; only their own panel cover is admitted. */
export function measurePiPreviewSlot(body: HTMLElement): PiPreviewLayout {
  if (dragging || document.querySelector(LOCK) || !isBrowserSlotShown(body)
    || getComputedStyle(body).opacity === '0') return { mode: 'hidden' };
  const bounds = body.getBoundingClientRect();
  let left = Math.max(0, bounds.left);
  let top = Math.max(0, bounds.top);
  let right = Math.min(window.innerWidth, bounds.right);
  let bottom = Math.min(window.innerHeight, bounds.bottom);
  for (let el = body.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.opacity === '0' || style.contentVisibility === 'hidden') return { mode: 'hidden' };
    if (style.display === 'contents') continue;
    const box = el.getBoundingClientRect();
    const scaleX = el.offsetWidth ? box.width / el.offsetWidth : 1;
    const scaleY = el.offsetHeight ? box.height / el.offsetHeight : 1;
    if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
      left = Math.max(left, box.left + el.clientLeft * scaleX);
      right = Math.min(right, box.left + (el.clientLeft + el.clientWidth) * scaleX);
    }
    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
      top = Math.max(top, box.top + el.clientTop * scaleY);
      bottom = Math.min(bottom, box.top + (el.clientTop + el.clientHeight) * scaleY);
    }
  }
  if (right <= left || bottom <= top) return { mode: 'hidden' };
  const ownPanel = body.closest('.pi-questions__panel[data-browser-cover]');
  for (const cover of document.querySelectorAll(COVER)) {
    if (cover === ownPanel || !isBrowserSlotShown(cover)) continue;
    // Modal backdrops cover the viewport even where the dialog's box does not.
    if (cover.matches('dialog[open], [role="dialog"], [role="alertdialog"]')) return { mode: 'hidden' };
    const box = cover.getBoundingClientRect();
    if (box.left < right && box.right > left && box.top < bottom && box.bottom > top) return { mode: 'hidden' };
  }
  return { mode: 'visible', x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    paneZoom: body.currentCSSZoom || 1, clip: { x: left, y: top, width: right - left, height: bottom - top } };
}

/** A covered native page becomes an inert still; a hidden or locked page never does. */
export function useBrowserViewLayout(
  bodyRef: RefObject<HTMLDivElement | null>,
  surfaceId: string,
  slot: string,
  visible: boolean,
  ready: boolean,
): string | null {
  const [frame, setFrame] = useState<string | null>(null);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const api = window.wmux?.browser as BrowserViewApi | undefined;
    if (!body || !api?.layoutView || !ready || !visible) {
      setFrame(null);
      return;
    }
    let alive = true;
    let generation = 0;
    let lastLayout = '';
    const update = ({ covered, locked }: CoverState) => {
      let layout: BrowserViewLayout = { mode: 'hidden' };
      // macOS may report the entire desktop document hidden when another app
      // covers it. The native window already handles that, not the tab layout.
      if (!locked && isBrowserSlotShown(body)) {
        const { x, y, width, height } = body.getBoundingClientRect();
        if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
          const paneZoom = body.currentCSSZoom;
          layout = covered ? { mode: 'freeze' } : { mode: 'visible', x, y, width, height, paneZoom };
        }
      }
      const key = JSON.stringify(layout);
      if (key === lastLayout) return;
      lastLayout = key;
      const request = ++generation;
      setFrame(null);
      // Main hides synchronously before capture. A late capture cannot replace
      // a newly revealed page, a different slot, or the neutral lock screen.
      void api.layoutView(surfaceId, slot, layout).then((image) => {
        if (alive && request === generation && layout.mode === 'freeze') setFrame(image);
      }).catch(() => {
        // Capture failure intentionally leaves the pane's neutral background.
      });
    };
    const unsubscribe = subscribeBrowserLayout(update);
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => update(coverState()));
    // Ancestor sizes also catch a positional move with an unchanged body size
    // (sidebar/panel toggles and CSS zoom), without a perpetual animation loop.
    for (let el: HTMLElement | null = body; el; el = el.parentElement) resize?.observe(el);
    return () => {
      alive = false;
      generation++;
      unsubscribe();
      resize?.disconnect();
      void api.layoutView(surfaceId, slot, { mode: 'hidden' }).catch(() => {});
    };
  }, [bodyRef, surfaceId, slot, visible, ready]);

  return visible && ready ? frame : null;
}
