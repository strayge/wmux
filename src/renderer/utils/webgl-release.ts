import type { WebglAddon } from '@xterm/addon-webgl';

/**
 * The addon releases its own WebGL context and blink timer. Also drop the
 * detached canvas backing store immediately: a pane can be hidden and shown
 * many times before Chromium collects the old canvases.
 */
export function disposeWebglAddon(addon: WebglAddon): void {
  const canvas = (addon as unknown as { _renderer?: { _canvas?: HTMLCanvasElement } })._renderer?._canvas;
  try { addon.dispose(); } catch { /* already disposed with the terminal */ }
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}
