import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  grantKeepRendering,
  keepRenderingLeft,
  KEEP_RENDERING_EVENT,
} from '../../src/renderer/utils/browser-keep-rendering';
import { webviewHiding, KEEP_RENDERING_STYLE } from '../../src/renderer/components/Browser/BrowserPane';

const SRC = join(__dirname, '../../src');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

describe('renderer leases', () => {
  const realWindow = (globalThis as any).window;
  let events: string[];
  beforeEach(() => {
    events = [];
    const target = new EventTarget();
    target.addEventListener(KEEP_RENDERING_EVENT, (e) => events.push((e as CustomEvent).detail.surfaceId));
    (globalThis as any).window = target;
  });
  afterEach(() => { (globalThis as any).window = realWindow; });

  it('runs for the granted time, then ends', () => {
    grantKeepRendering('r-1', 60_000, 1000);
    expect(keepRenderingLeft('r-1', 1000)).toBe(60_000);
    expect(keepRenderingLeft('r-1', 61_000)).toBe(0);
    expect(keepRenderingLeft('r-other', 1000)).toBe(0);
  });

  it('a shorter grant never cuts a longer one short', () => {
    grantKeepRendering('r-2', 60_000, 1000);
    grantKeepRendering('r-2', 1000, 2000);
    expect(keepRenderingLeft('r-2', 30_000)).toBe(31_000);
  });

  it('tells the pane, so it can restyle without polling', () => {
    grantKeepRendering('r-3', 60_000, 1000);
    expect(events).toEqual(['r-3']);
  });

  it('ignores a grant with no surface or no time', () => {
    grantKeepRendering('', 60_000, 1000);
    grantKeepRendering('r-4', 0, 1000);
    grantKeepRendering('r-4', Number.NaN, 1000);
    expect(keepRenderingLeft('r-4', 1000)).toBe(0);
    expect(events).toEqual([]);
  });
});

describe('webviewHiding', () => {
  const base = { isBlank: false, visible: true, keepRendering: false };

  it('leaves a pane on screen alone, lease or not', () => {
    expect(webviewHiding(base)).toEqual({});
    expect(webviewHiding({ ...base, keepRendering: true })).toEqual({});
  });

  it('lets a hidden pane nobody drives inherit the hiding, as before', () => {
    expect(webviewHiding({ ...base, visible: false })).toEqual({});
  });

  it('keeps a hidden pane an agent drives painting, transparent and out of reach', () => {
    const hiding = webviewHiding({ ...base, visible: false, keepRendering: true });
    expect(hiding.style).toBe(KEEP_RENDERING_STYLE);
    expect(hiding.tabIndex).toBe(-1);
    expect(KEEP_RENDERING_STYLE).toEqual({ visibility: 'visible', opacity: 0, pointerEvents: 'none' });
  });

  it('still hides a blank page even while a lease is active', () => {
    for (const visible of [true, false]) {
      expect(webviewHiding({ ...base, isBlank: true, visible, keepRendering: true }))
        .toEqual({ style: { visibility: 'hidden' } });
    }
  });
});

describe('every parent that hides a browser pane says so', () => {
  it('a split-tree pane gets the same visibility its layer uses', () => {
    const pane = read('renderer/components/SplitPane/PaneWrapper.tsx');
    expect(pane).toMatch(/visibility: isVisible \? 'visible' : 'hidden'/);
    expect(pane).toMatch(/<(?:Hibernating)?BrowserPane[\s\S]*?visible=\{isVisible\}/);
  });

  it('the browser panel hides inactive workspaces with visibility, never display:none', () => {
    const app = read('renderer/App.tsx');
    const panel = app.slice(app.indexOf('key={ws.browserSurfaceId}'), app.indexOf('surfaceId={ws.browserSurfaceId!}') + 200);
    // `display: none` cannot be overridden by a descendant: the webview under
    // it can never be kept painting.
    expect(panel).not.toMatch(/display:/);
    expect(panel).toMatch(/visibility: ws\.id === activeWorkspaceId && ws\.browserOpen \? 'visible' : 'hidden'/);
    expect(panel).toMatch(/visible=\{ws\.id === activeWorkspaceId && !!ws\.browserOpen\}/);
    expect(app).toContain('openBrowserWorkspaces = workspaces.filter((ws) => ws.browserSurfaceId && !ws.browserPanelDocked)');
    expect(app).toContain('openBrowserWorkspaces.map((ws)');
    expect(app).toContain("position: sideBrowserVisible ? 'relative' : 'absolute'");
  });

  it('the webview takes its hiding from webviewHiding, not a hand-written style', () => {
    const pane = read('renderer/components/Browser/BrowserPane.tsx');
    expect(pane).toMatch(/\{\.\.\.webviewHiding\(\{ isBlank, visible, keepRendering \}\)\}/);
    expect(pane).toMatch(/const keepRendering = useKeepRendering\(surfaceId\)/);
  });
});
