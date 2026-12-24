import { describe, it, expect, vi } from 'vitest';
import { MAX_HISTORY_ENTRIES, sameBrowserHistory, sanitizeBrowserHistory } from '../../src/shared/browser-history';
import { restoreInitialHistory, readGuestHistory, type HistoryGuest } from '../../src/main/browser-history-restore';

const e = (path: string, title = path) => ({ url: `https://example.com/${path}`, title });

const guest = (entries: Array<{ url: string; title: string }> = [], index = 0) => {
  const restore = vi.fn().mockResolvedValue(undefined);
  const g: HistoryGuest = { navigationHistory: { getAllEntries: () => entries, getActiveIndex: () => index, restore } };
  return { g, restore };
};

describe('sanitizeBrowserHistory', () => {
  it('keeps URL and title only, never serialized form values', () => {
    expect(sanitizeBrowserHistory({ entries: [{ ...e('a'), pageState: 'secret' }, e('b')], index: 1 }))
      .toEqual({ entries: [e('a'), e('b')], index: 1 });
  });

  it('drops non-web entries and follows the active entry', () => {
    expect(sanitizeBrowserHistory({
      entries: [e('a'), { url: 'file:///secret', title: 'x' }, { url: 'javascript:alert(1)', title: '' }, e('b'), e('c')], index: 3,
    })).toEqual({ entries: [e('a'), e('b'), e('c')], index: 1 });
  });

  it('falls back to the nearest older entry when the active one is dropped', () => {
    expect(sanitizeBrowserHistory({ entries: [e('a'), { url: 'chrome://gpu', title: '' }, e('b')], index: 1 })?.index).toBe(0);
    expect(sanitizeBrowserHistory({ entries: [{ url: 'data:,x', title: '' }, e('a')], index: 0 }))
      .toEqual({ entries: [e('a')], index: 0 });
  });

  it('keeps Back over Forward within the bounded stack', () => {
    const entries = Array.from({ length: 100 }, (_, i) => e(String(i)));
    const atEnd = sanitizeBrowserHistory({ entries, index: 99 })!;
    expect(atEnd.entries).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(atEnd.entries[atEnd.index].url).toBe(e('99').url);
    expect(atEnd.entries[0].url).toBe(e('50').url);
    const early = sanitizeBrowserHistory({ entries, index: 10 })!;
    expect(early.entries[0].url).toBe(e('0').url);
    expect(early.entries[early.index].url).toBe(e('10').url);
  });

  it('rejects malformed or empty histories and caps titles', () => {
    expect(sanitizeBrowserHistory(null)).toBeNull();
    expect(sanitizeBrowserHistory({ entries: 'nope' })).toBeNull();
    expect(sanitizeBrowserHistory({ entries: [{ url: 'about:blank' }], index: 0 })).toBeNull();
    expect(sanitizeBrowserHistory({ entries: [{ url: e('a').url, title: 'x'.repeat(999) }], index: 0 })?.entries[0].title.length).toBe(200);
  });

  it('compares stacks by entries and position', () => {
    const h = { entries: [e('a'), e('b')], index: 1 };
    expect(sameBrowserHistory(h, { entries: [e('a'), e('b')], index: 1 })).toBe(true);
    expect(sameBrowserHistory(h, { ...h, index: 0 })).toBe(false);
    expect(sameBrowserHistory(h, { entries: [e('a'), e('b', 'retitled')], index: 1 })).toBe(false);
    expect(sameBrowserHistory(h, null)).toBe(false);
  });
});

describe('direct main-owned history restore', () => {
  it('restores into the supplied guest with sanitized entries only', () => {
    const a = guest();
    const b = guest();
    const raw = { entries: [{ ...e('a'), pageState: 'secret' }, e('b')], index: 1 };
    expect(restoreInitialHistory(a.g, e('b').url, raw)).toBe(true);
    expect(a.restore).toHaveBeenCalledWith({ entries: [e('a'), e('b')], index: 1 });
    expect(b.restore).not.toHaveBeenCalled();
  });

  it('never lets stale or invalid history choose the initial page', () => {
    const { g, restore } = guest();
    expect(restoreInitialHistory(g, e('a').url, { entries: [e('a'), e('b')], index: 1 })).toBe(false);
    expect(restoreInitialHistory(g, 'about:blank', { entries: [{ url: 'file:///secret' }], index: 0 })).toBe(false);
    expect(restore).not.toHaveBeenCalled();
  });

  it('does not turn a failed active-page load into a fallback navigation', async () => {
    const { g, restore } = guest();
    restore.mockRejectedValue(new Error('ERR_ABORTED'));
    expect(restoreInitialHistory(g, e('a').url, { entries: [e('a')], index: 0 })).toBe(true);
    await Promise.resolve();
  });

  it('reads a live stack in the persisted shape', () => {
    const { g } = guest([{ ...e('a'), pageState: 'x' } as never, e('b')], 0);
    expect(readGuestHistory(g)).toEqual({ entries: [e('a'), e('b')], index: 0 });
  });
});
