// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import HibernatingBrowserPane from '../../src/renderer/components/Browser/HibernatingBrowserPane';
import { grantKeepRendering, pinBrowserProfile } from '../../src/renderer/utils/browser-keep-rendering';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hibernationDelayMs,
  clampHibernateMinutes,
  BROWSER_HIBERNATE_MAX_MINUTES,
} from '../../src/renderer/utils/browser-hibernation';
import { DEFAULT_BROWSER_PREFS } from '../../src/renderer/store/settings-slice';

vi.mock('../../src/renderer/components/Browser/use-browser-view-layout', () => ({ useBrowserViewLayout: () => null }));
vi.mock('../../src/renderer/i18n', () => ({ useT: () => (_key: string, fallback: string) => fallback }));

const SRC = join(__dirname, '../../src');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

const hidden = { minutes: 10, visible: false, keepRendering: false };

describe('hibernationDelayMs', () => {
  it('hibernates a hidden web surface after the configured minutes', () => {
    expect(hibernationDelayMs(hidden)).toBe(10 * 60_000);
  });

  it('is off by default', () => {
    expect(DEFAULT_BROWSER_PREFS.hibernateHiddenAfterMinutes).toBe(0);
    expect(hibernationDelayMs({ ...hidden, minutes: DEFAULT_BROWSER_PREFS.hibernateHiddenAfterMinutes })).toBeNull();
  });

  it('never hibernates a surface on screen', () => {
    expect(hibernationDelayMs({ ...hidden, visible: true })).toBeNull();
  });

  it('never hibernates while an agent holds a keep-rendering lease', () => {
    expect(hibernationDelayMs({ ...hidden, keepRendering: true })).toBeNull();
  });

  it('treats a corrupt stored value as off rather than as zero delay', () => {
    expect(hibernationDelayMs({ ...hidden, minutes: Number.NaN })).toBeNull();
    expect(hibernationDelayMs({ ...hidden, minutes: -5 })).toBeNull();
    expect(hibernationDelayMs({ ...hidden, minutes: 'x' as unknown as number })).toBeNull();
  });
});

describe('clampHibernateMinutes', () => {
  it('rounds and bounds the setting', () => {
    expect(clampHibernateMinutes('15')).toBe(15);
    expect(clampHibernateMinutes(2.4)).toBe(2);
    expect(clampHibernateMinutes(0)).toBe(0);
    expect(clampHibernateMinutes('')).toBe(0);
    expect(clampHibernateMinutes(10 ** 9)).toBe(BROWSER_HIBERNATE_MAX_MINUTES);
  });
});

describe('wiring', () => {
  it('both browser hosts go through the hibernating wrapper with the pref', () => {
    for (const rel of ['renderer/App.tsx', 'renderer/components/SplitPane/PaneWrapper.tsx']) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/<BrowserPane\b/);
      expect(src, rel).toMatch(/<HibernatingBrowserPane\s+hibernateAfterMinutes=\{browserPrefs\.hibernateHiddenAfterMinutes\}/);
    }
  });
});

describe('native view hibernation', () => {
  let root: Root;
  let host: HTMLDivElement;
  let surfaceId: string;
  let serial = 0;
  const mountView = vi.fn(async () => ({ guestId: 31, url: 'https://sleep.test/', title: '', loading: false,
    canGoBack: false, canGoForward: false, history: null }));
  const commandView = vi.fn(async () => {});
  const hibernateView = vi.fn(async () => {});
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    surfaceId = `surf-sleep-${++serial}`;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    window.wmux = { browser: { mountView, commandView, hibernateView,
      onViewEvent: () => () => {}, onOpenInNewTab: () => () => {},
    } } as any;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    delete (window as any).wmux;
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });
  const render = async (visible = false) => {
    await act(async () => root.render(createElement(HibernatingBrowserPane, {
      surfaceId, initialUrl: 'https://sleep.test/', visible, hibernateAfterMinutes: 1,
    })));
  };
  const advance = async (ms: number) => { await act(async () => vi.advanceTimersByTime(ms)); };

  it('releases the attachment before asking main to hibernate, then wakes on show', async () => {
    await render();
    await advance(60_000);
    expect(host.querySelector('[data-hibernated="true"]')).not.toBeNull();
    expect(commandView).toHaveBeenCalledWith(surfaceId, expect.any(String), { type: 'release' });
    expect(hibernateView).toHaveBeenCalledExactlyOnceWith(surfaceId);
    expect(commandView.mock.invocationCallOrder[0]).toBeLessThan(hibernateView.mock.invocationCallOrder[0]);
    await render(true);
    expect(host.querySelector('[data-hibernated="true"]')).toBeNull();
    expect(mountView).toHaveBeenCalledTimes(2);
  });

  it('never hibernates merely because a pane moves or unmounts', async () => {
    await render();
    await act(async () => root.render(null));
    await advance(120_000);
    expect(commandView).toHaveBeenCalledWith(surfaceId, expect.any(String), { type: 'release' });
    expect(hibernateView).not.toHaveBeenCalled();
    await render();
    expect(mountView).toHaveBeenCalledTimes(2);
  });

  it('cancels the hidden timer while automation holds a lease', async () => {
    await render();
    await advance(30_000);
    await act(async () => grantKeepRendering(surfaceId, 120_000));
    await advance(120_000);
    expect(hibernateView).not.toHaveBeenCalled();
    await advance(60_000);
    expect(hibernateView).toHaveBeenCalledExactlyOnceWith(surfaceId);
  });

  it('keeps an auth popup opener alive until its profile pin is released', async () => {
    pinBrowserProfile(surfaceId, true);
    await render();
    await advance(120_000);
    expect(hibernateView).not.toHaveBeenCalled();
    await act(async () => pinBrowserProfile(surfaceId, false));
    await advance(60_000);
    expect(hibernateView).toHaveBeenCalledExactlyOnceWith(surfaceId);
  });
});
