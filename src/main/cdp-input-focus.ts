import type { WebContents } from 'electron';
import { browserProfiles } from './browser-profiles';

/** Guard admission only: a stalled page must never block input to sibling guests. */
export async function withBrowserInputFocus<T>(guest: WebContents, run: () => Promise<T>): Promise<T> {
  const host = guest.hostWebContents;
  const partition = browserProfiles.partitionForGuest(guest);
  if (!host || host.isDestroyed() || !partition) throw new Error('Browser input focus guard unavailable');
  const code = `globalThis.__wmuxBrowserInputFocusGuard?.(${JSON.stringify(partition)})`;
  const check = async (): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        host.executeJavaScriptInIsolatedWorld(999, [{ code }]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Browser input focus guard unavailable')), 2000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const epoch = await check();
  if (typeof epoch !== 'string' || !epoch || await check() !== epoch || host.isDestroyed() ||
      guest.isDestroyed() || browserProfiles.partitionForGuest(guest) !== partition) {
    throw new Error('Browser input refused: guest changed or user is composing');
  }
  return run();
}
