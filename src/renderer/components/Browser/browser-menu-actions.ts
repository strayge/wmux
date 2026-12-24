// Labels and host-side actions for the native browser view's context menu.
import type { BrowserViewCommand } from '../../../shared/browser-view';
import type { TranslationKey, Translator } from '../../i18n/core';
import {
  isSystemBrowserUrl,
  isTabOpenableUrl,
  type BrowserMenuAction,
  type BrowserMenuEntry,
  type BrowserMenuItem,
} from '../../../shared/browser-context-menu';

/** Label keys, with the English text as the fallback for a user locale that lacks one. */
const LABELS: Record<BrowserMenuAction, [TranslationKey, string]> = {
  openLinkInNewTab: ['browser.menu.openLinkInNewTab', 'Open link in new tab'],
  openLinkExternal: ['browser.menu.openLinkExternal', 'Open link in system browser'],
  copyLink: ['browser.menu.copyLink', 'Copy link address'],
  openImageInNewTab: ['browser.menu.openImageInNewTab', 'Open image in new tab'],
  copyImage: ['browser.menu.copyImage', 'Copy image'],
  copyImageAddress: ['browser.menu.copyImageAddress', 'Copy image address'],
  cut: ['browser.menu.cut', 'Cut'],
  copy: ['browser.menu.copy', 'Copy'],
  paste: ['browser.menu.paste', 'Paste'],
  selectAll: ['browser.menu.selectAll', 'Select all'],
  back: ['browser.menu.back', 'Back'],
  forward: ['browser.menu.forward', 'Forward'],
  reload: ['browser.menu.reload', 'Reload'],
  inspect: ['browser.menu.inspect', 'Inspect'],
};

export function labelBrowserMenu(entries: BrowserMenuEntry[], t: Translator): BrowserMenuItem[] {
  return entries.map((entry) => {
    if ('separator' in entry) return entry;
    const [key, fallback] = LABELS[entry.action];
    return { action: entry.action, label: t(key, fallback), enabled: entry.enabled };
  });
}

export interface BrowserMenuContext {
  linkURL: string;
  srcURL: string;
  x: number;
  y: number;
  command: (command: BrowserViewCommand) => void;
  openInNewTab: (url: string) => void;
  openExternal: (url: string) => void;
  copyText: (text: string) => void;
  /** Main retains the image coordinates from the guest's context event. */
  copyImage: () => void;
}

/**
 * Perform the chosen action. URLs are re-checked here, not trusted from the
 * menu that offered them: this is the line right before they leave the page.
 */
export function runBrowserMenuAction(action: BrowserMenuAction, ctx: BrowserMenuContext): void {
  const handlers: Record<BrowserMenuAction, () => void> = {
    openLinkInNewTab: () => { if (isTabOpenableUrl(ctx.linkURL)) ctx.openInNewTab(ctx.linkURL); },
    openLinkExternal: () => { if (isSystemBrowserUrl(ctx.linkURL)) ctx.openExternal(ctx.linkURL); },
    copyLink: () => { if (ctx.linkURL) ctx.copyText(ctx.linkURL); },
    openImageInNewTab: () => { if (isTabOpenableUrl(ctx.srcURL)) ctx.openInNewTab(ctx.srcURL); },
    copyImage: () => ctx.copyImage(),
    copyImageAddress: () => { if (ctx.srcURL) ctx.copyText(ctx.srcURL); },
    cut: () => ctx.command({ type: 'cut' }),
    copy: () => ctx.command({ type: 'copy' }),
    paste: () => ctx.command({ type: 'paste' }),
    selectAll: () => ctx.command({ type: 'selectAll' }),
    back: () => ctx.command({ type: 'back' }),
    forward: () => ctx.command({ type: 'forward' }),
    reload: () => ctx.command({ type: 'reload' }),
    inspect: () => ctx.command({ type: 'inspect', x: ctx.x, y: ctx.y }),
  };
  handlers[action]();
}
