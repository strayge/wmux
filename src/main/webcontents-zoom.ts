import { nextZoomFactor } from './zoom-factor';
import { browserProfiles } from './browser-profiles';

/**
 * A native guest doesn't inherit CSS pane zoom. Chromium remembers the combined
 * factor per site, so reapply the current pane scale on navigation and keep
 * only the user's Ctrl+wheel adjustments separate from it.
 */
export function installPageZoom(contents: Electron.WebContents, pageZoom = new Map<string, number>()): (scale: number) => void {
  let paneZoom = 1;
  const site = () => URL.parse(contents.getURL())?.hostname ?? '';
  const apply = () => {
    const factor = paneZoom * (pageZoom.get(site()) ?? 1);
    if (Math.abs(contents.getZoomFactor() - factor) > 0.0001) contents.setZoomFactor(factor);
  };
  // Changing zoom at commit can stall the first paint of a background page.
  contents.on('dom-ready', apply);
  contents.on('zoom-changed', (_event, direction) => {
    if (!browserProfiles.hostForGuest(contents)) return;
    const key = site();
    const factor = nextZoomFactor(contents.getZoomFactor() / paneZoom, direction === 'in' ? -1 : 1);
    if (factor === 1) pageZoom.delete(key); else pageZoom.set(key, factor);
    contents.setZoomFactor(factor * paneZoom);
  });
  return (scale) => {
    if (paneZoom === scale) return;
    paneZoom = scale;
    apply();
  };
}
