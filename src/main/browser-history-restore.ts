import { activeHistoryUrl, sanitizeBrowserHistory, type BrowserHistory } from '../shared/browser-history';

export interface HistoryGuest {
  navigationHistory: {
    getAllEntries(): Array<{ url: string; title: string }>;
    getActiveIndex(): number;
    restore(options: { entries: Array<{ url: string; title: string }>; index?: number }): Promise<void>;
  };
}

/**
 * Restore only before the main-owned guest's first navigation. The requested
 * URL remains authoritative, and pageState never crosses the persistence boundary.
 */
export function restoreInitialHistory(guest: HistoryGuest, url: string, raw: unknown): boolean {
  const history = sanitizeBrowserHistory(raw);
  if (!history || activeHistoryUrl(history) !== url) return false;
  // Rejection reports the active page's load failure, not loss of the stack.
  void guest.navigationHistory.restore({ entries: history.entries, index: history.index }).catch(() => {});
  return true;
}

/** Only URLs and titles may leave a live guest, never serialized form values. */
export function readGuestHistory(guest: HistoryGuest): BrowserHistory | null {
  return sanitizeBrowserHistory({
    entries: guest.navigationHistory.getAllEntries().map(({ url, title }) => ({ url, title })),
    index: guest.navigationHistory.getActiveIndex(),
  });
}
