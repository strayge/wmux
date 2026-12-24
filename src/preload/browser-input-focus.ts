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
    __wmuxBrowserInputFocusGuard(partition: string): string | null {
      if (composing || !partition) return null;
      const matches = Array.from(document.querySelectorAll('webview')).filter(
        element => element.getAttribute('partition') === partition,
      );
      return matches.length === 1 ? epoch : null;
    },
  });
}
