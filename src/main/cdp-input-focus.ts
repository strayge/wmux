import type { WebContents } from 'electron';
import { browserProfiles } from './browser-profiles';

/** Guard admission only: a stalled page must never block input to sibling guests. */
export async function withBrowserInputFocus<T>(guest: WebContents, run: () => Promise<T>): Promise<T> {
  const host = browserProfiles.hostForGuest(guest);
  const partition = browserProfiles.partitionForGuest(guest);
  if (!host || host.isDestroyed() || !partition) throw new Error('Browser input focus guard unavailable');
  const assertOwner = (): void => {
    if (guest.isDestroyed() || host.isDestroyed() || browserProfiles.hostForGuest(guest) !== host ||
        browserProfiles.partitionForGuest(guest) !== partition) {
      throw new Error('Browser input refused: guest changed or user is composing');
    }
  };
  const code = 'globalThis.__wmuxBrowserInputFocusGuard?.()';
  const check = async (): Promise<unknown> => {
    assertOwner();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        host.executeJavaScriptInIsolatedWorld(999, [{ code }]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Browser input focus guard unavailable')), 2000);
        }),
      ]);
      assertOwner();
      return result;
    } finally { clearTimeout(timer); }
  };
  const epoch = await check();
  if (typeof epoch !== 'string' || !epoch || await check() !== epoch) {
    throw new Error('Browser input refused: guest changed or user is composing');
  }
  const result = await run();
  assertOwner();
  return result;
}
