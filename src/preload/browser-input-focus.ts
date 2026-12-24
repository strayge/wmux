/** A new host document or composition invalidates outstanding input admissions. */
export function installBrowserInputFocusGuard(): void {
  let epoch = crypto.randomUUID();
  let composing = false;
  window.addEventListener('compositionstart', () => {
    composing = true;
    epoch = crypto.randomUUID();
  }, true);
  window.addEventListener('compositionend', () => { composing = false; }, true);

  // Visible only to the isolated preload world, never exposed via contextBridge.
  Object.assign(globalThis, {
    __wmuxBrowserInputFocusGuard(): string | null {
      return composing ? null : epoch;
    },
  });
}
