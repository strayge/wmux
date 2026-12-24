import { useLayoutEffect, useState, type RefObject } from 'react';
import type { BrowserViewApi, BrowserViewLayout } from '../../../shared/browser-view';

// Native views sit above the entire DOM. Floating UI therefore covers every
// view, not just the pane which happens to own the menu or portal.
const COVER = '[data-browser-cover], [role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';
const LOCK = '[data-browser-locked]';
const RESIZE = '[data-browser-resize]';
type CoverState = { covered: boolean; locked: boolean };
const listeners = new Set<(state: CoverState) => void>();
let stopObserving: (() => void) | undefined;
let dragging = false;

function isShown(el: Element): boolean {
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
    covered: dragging || Array.from(document.querySelectorAll(COVER)).some(isShown),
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
    attributeFilter: ['data-browser-cover', 'data-browser-locked', 'data-browser-layout', 'data-hidden-layer', 'role'],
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

function subscribe(listener: (state: CoverState) => void): () => void {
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
      if (!locked && isShown(body)) {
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
    const unsubscribe = subscribe(update);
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
