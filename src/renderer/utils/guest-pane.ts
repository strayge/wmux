import { paneIdAt } from './wheel-zoom';

/** Forwarded guest keystrokes belong to the pane currently hosting its native view. */
export function paneOfGuest(
  webContentsId: number,
  root: { querySelectorAll(selector: string): Iterable<unknown> } = document,
): string | null {
  for (const slot of root.querySelectorAll('[data-browser-guest-id]') as Iterable<HTMLElement>) {
    if (slot.getAttribute('data-browser-guest-id') === String(webContentsId)) return paneIdAt(slot);
  }
  return null;
}
