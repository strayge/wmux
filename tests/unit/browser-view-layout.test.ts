// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserViewLayout } from '../../src/shared/browser-view';
import { useBrowserViewLayout } from '../../src/renderer/components/Browser/use-browser-view-layout';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Pane({ id = 'browser', slot = 'slot', visible = true, ready = true }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const frame = useBrowserViewLayout(bodyRef, id, slot, visible, ready);
  return createElement('div', { ref: bodyRef, className: 'browser-body', 'data-frame': frame ?? '' });
}

class FakeResizeObserver {
  static instances = new Set<FakeResizeObserver>();
  elements = new Set<Element>();
  constructor(private callback: ResizeObserverCallback) { FakeResizeObserver.instances.add(this); }
  observe(element: Element) { this.elements.add(element); }
  disconnect() { FakeResizeObserver.instances.delete(this); }
  static resize(element: Element) {
    for (const observer of this.instances) {
      if (observer.elements.has(element)) observer.callback([], observer as unknown as ResizeObserver);
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('native browser layout', () => {
  let host: HTMLDivElement;
  let root: Root;
  let bounds: { x: number; y: number; width: number; height: number };
  let measure: ReturnType<typeof vi.spyOn>;
  let layout: ReturnType<typeof vi.fn<(id: string, slot: string, value: BrowserViewLayout) => Promise<string | null>>>;

  const render = async (props: Parameters<typeof Pane>[0] = {}) => {
    await act(async () => { root.render(createElement(Pane, props)); });
  };
  const mutate = async (fn: () => void) => { await act(async () => { fn(); }); };
  const modes = () => layout.mock.calls.map((call) => call[2].mode);
  const frame = () => host.querySelector('.browser-body')?.getAttribute('data-frame');

  beforeEach(() => {
    document.body.innerHTML = '';
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    bounds = { x: 120, y: 80, width: 640, height: 480 };
    measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      ...bounds, top: bounds.y, left: bounds.x, right: bounds.x + bounds.width, bottom: bounds.y + bounds.height,
    }) as DOMRect);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    layout = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('wmux', { browser: { layoutView: layout } });
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(FakeResizeObserver.instances.size).toBe(0);
  });

  it('reports CSS-pixel bounds, follows ancestor resize and zoom, and deduplicates unchanged layout', async () => {
    await render();
    expect(layout).toHaveBeenLastCalledWith('browser', 'slot', { mode: 'visible', ...bounds });
    await mutate(() => FakeResizeObserver.resize(host));
    expect(layout).toHaveBeenCalledTimes(1);
    bounds = { x: 200, y: 60, width: 500, height: 400 };
    await mutate(() => FakeResizeObserver.resize(host));
    expect(layout).toHaveBeenLastCalledWith('browser', 'slot', { mode: 'visible', ...bounds });
    bounds.width = 450;
    Object.defineProperty(host.querySelector('.browser-body')!, 'currentCSSZoom', { value: 1.2 });
    await mutate(() => window.dispatchEvent(new Event('resize')));
    expect(layout).toHaveBeenLastCalledWith('browser', 'slot', { mode: 'visible', ...bounds, paneZoom: 1.2 });
  });

  it('freezes every native pane behind a portal menu and reveals without stealing host focus', async () => {
    layout.mockImplementation((_id, _slot, value) => Promise.resolve(value.mode === 'freeze' ? 'data:image/png;base64,frame' : null));
    await act(async () => {
      root.render(createElement('div', {}, createElement(Pane), createElement(Pane, { id: 'other', slot: 'other-slot' })));
    });
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const input = document.createElement('input');
    menu.append(input);
    await mutate(() => { document.body.append(menu); input.focus(); });
    expect(modes()).toEqual(['visible', 'visible', 'freeze', 'freeze']);
    expect([...host.querySelectorAll('.browser-body')].map((el) => el.getAttribute('data-frame')))
      .toEqual(['data:image/png;base64,frame', 'data:image/png;base64,frame']);
    expect(document.activeElement).toBe(input);
    await mutate(() => menu.remove());
    expect(modes().slice(-2)).toEqual(['visible', 'visible']);
    expect(frame()).toBe('');
  });

  it('recognizes explicit covers, dialogs and alert dialogs nested in added portal roots', async () => {
    await render();
    for (const attribute of ['data-browser-cover', 'role="dialog"', 'role="alertdialog"', 'role="listbox"']) {
      const portal = document.createElement('div');
      portal.innerHTML = `<section><div ${attribute}></div></section>`;
      await mutate(() => document.body.append(portal));
      expect(modes().at(-1)).toBe('freeze');
      await mutate(() => portal.remove());
      expect(modes().at(-1)).toBe('visible');
    }
  });

  it('ignores a capture reply after uncovering, hiding, or changing the owning slot', async () => {
    const capture = deferred<string | null>();
    layout.mockImplementation((_id, _slot, value) => value.mode === 'freeze' ? capture.promise : Promise.resolve(null));
    await render();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    await mutate(() => document.body.append(menu));
    await mutate(() => menu.remove());
    await mutate(() => capture.resolve('data:image/png;base64,stale'));
    expect(frame()).toBe('');

    const second = deferred<string | null>();
    layout.mockImplementation((_id, _slot, value) => value.mode === 'freeze' ? second.promise : Promise.resolve(null));
    await mutate(() => document.body.append(menu));
    await render({ visible: false });
    await mutate(() => second.resolve('data:image/png;base64,hidden'));
    expect(frame()).toBe('');
    expect(modes().at(-1)).toBe('hidden');
    await render({ slot: 'replacement' });
    expect(layout).toHaveBeenLastCalledWith('browser', 'replacement', { mode: 'freeze' });
    await mutate(() => menu.remove());
    expect(frame()).toBe('');
  });

  it('clears snapshots on lock and never requests or accepts a locked snapshot', async () => {
    const capture = deferred<string | null>();
    layout.mockImplementation((_id, _slot, value) => value.mode === 'freeze' ? capture.promise : Promise.resolve(null));
    await render();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    await mutate(() => document.body.append(menu));
    await mutate(() => host.setAttribute('data-browser-locked', ''));
    expect(modes()).toEqual(['visible', 'freeze', 'hidden']);
    await mutate(() => capture.resolve('data:image/png;base64,secret'));
    expect(frame()).toBe('');
    await mutate(() => menu.remove());
    expect(modes()).toEqual(['visible', 'freeze', 'hidden']);
    await mutate(() => host.removeAttribute('data-browser-locked'));
    expect(modes().at(-1)).toBe('visible');

    layout.mockImplementation((_id, _slot, value) => Promise.resolve(value.mode === 'freeze' ? 'data:image/png;base64,secret' : null));
    await mutate(() => document.body.append(menu));
    expect(frame()).toBe('data:image/png;base64,secret');
    await mutate(() => host.setAttribute('data-browser-locked', ''));
    expect(frame()).toBe('');
  });

  it('covers during native drag and splitter resize, then resumes at the final bounds', async () => {
    await render();
    const handle = document.createElement('div');
    handle.setAttribute('data-browser-resize', '');
    document.body.append(handle);
    await mutate(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
    expect(modes().at(-1)).toBe('freeze');
    bounds.x += 50;
    await mutate(() => FakeResizeObserver.resize(host));
    expect(modes()).toEqual(['visible', 'freeze']);
    await mutate(() => document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));
    expect(layout).toHaveBeenLastCalledWith('browser', 'slot', { mode: 'visible', ...bounds });
    await mutate(() => handle.dispatchEvent(new Event('dragstart', { bubbles: true })));
    expect(modes().at(-1)).toBe('visible'); // Ordinary content can be dropped onto the live page.
    handle.className = 'surface-tab';
    await mutate(() => handle.dispatchEvent(new Event('dragstart', { bubbles: true })));
    expect(modes().at(-1)).toBe('freeze');
    await mutate(() => document.dispatchEvent(new Event('dragend', { bubbles: true })));
    expect(modes().at(-1)).toBe('visible');
    await mutate(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await mutate(() => window.dispatchEvent(new Event('blur')));
    expect(modes().at(-1)).toBe('visible');
  });

  it('retains the active native view when another app covers the window', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await render();
    expect(modes()).toEqual(['visible']);
  });

  it('hides inactive, unready, zero-size and invalid bodies rather than freezing them', async () => {
    await render({ ready: false });
    await render({ visible: false });
    // New native views start hidden. Inactive slots do not observe layout.
    expect(modes()).toEqual([]);
    await render();
    await mutate(() => host.setAttribute('data-hidden-layer', ''));
    expect(modes().at(-1)).toBe('hidden');
    await mutate(() => host.removeAttribute('data-hidden-layer'));
    expect(modes().at(-1)).toBe('visible');
    for (const width of [0, NaN, Infinity]) {
      bounds.width = width;
      await mutate(() => FakeResizeObserver.resize(host));
      expect(modes().at(-1)).toBe('hidden');
    }
  });

  it('does not cover visible browsers for menus in hidden workspaces', async () => {
    await render();
    const workspace = document.createElement('div');
    workspace.setAttribute('data-hidden-layer', '');
    workspace.innerHTML = '<div role="menu"></div>';
    await mutate(() => document.body.append(workspace));
    expect(modes()).toEqual(['visible']);
    await mutate(() => workspace.removeAttribute('data-hidden-layer'));
    expect(modes()).toEqual(['visible', 'freeze']);
  });

  it('keeps a neutral body on capture failure and ignores terminal output without an animation loop', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    layout.mockImplementation((_id, _slot, value) => value.mode === 'freeze' ? Promise.reject(new Error('capture failed')) : Promise.resolve(null));
    await render();
    const terminal = document.createElement('div');
    terminal.className = 'xterm';
    document.body.append(terminal);
    measure.mockClear();
    await mutate(() => {
      terminal.innerHTML = '<div><span>new output</span></div>';
      terminal.dispatchEvent(new Event('scroll'));
    });
    expect(measure).not.toHaveBeenCalled();
    expect(raf).not.toHaveBeenCalled();
    const overlay = document.createElement('div');
    overlay.setAttribute('data-browser-cover', '');
    await mutate(() => document.body.append(overlay));
    expect(modes().at(-1)).toBe('freeze');
    expect(frame()).toBe('');
    await mutate(() => overlay.remove());
    expect(modes().at(-1)).toBe('visible');
  });

  it('hides and detaches observers on unmount, ignoring pending captures', async () => {
    const capture = deferred<string | null>();
    layout.mockImplementation((_id, _slot, value) => value.mode === 'freeze' ? capture.promise : Promise.resolve(null));
    await render();
    const overlay = document.createElement('div');
    overlay.setAttribute('data-browser-cover', '');
    await mutate(() => document.body.append(overlay));
    await act(async () => { root.render(null); });
    expect(modes().at(-1)).toBe('hidden');
    const count = layout.mock.calls.length;
    await mutate(() => { capture.resolve('data:image/png;base64,late'); overlay.remove(); window.dispatchEvent(new Event('resize')); });
    expect(layout).toHaveBeenCalledTimes(count);
    expect(FakeResizeObserver.instances.size).toBe(0);
  });
});
