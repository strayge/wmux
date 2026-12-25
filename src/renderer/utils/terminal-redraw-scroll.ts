import type { IDisposable, Terminal } from '@xterm/xterm';

/**
 * Keep a reader's row across synchronized clear-and-replay redraws, such as Pi's
 * regular-screen renderer. ED3 clears xterm's user-scrolling flag, so replayed
 * history would otherwise take a reader back to the bottom.
 *
 * Observe parsed sequences rather than PTY chunks: both a frame and an escape
 * sequence can span writes. Capture immediately before ED3 and restore at the
 * matching synchronized-output end, after the replacement rows have been parsed.
 * Every handler declines the sequence, preserving xterm's clear and mode behavior.
 * Ordinary clears and alternate-screen applications are deliberately unaffected.
 */
export function preserveRedrawScroll(terminal: Terminal): IDisposable {
  let savedRow: number | undefined;
  const reset = () => { savedRow = undefined; };
  const subscriptions = [
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (params.includes(2026) && !terminal.modes.synchronizedOutputMode) reset();
      return false;
    }),
    terminal.parser.registerCsiHandler({ final: 'J' }, (params) => {
      const buffer = terminal.buffer.active;
      if (params[0] === 3 && terminal.modes.synchronizedOutputMode && buffer.type === 'normal'
        && savedRow === undefined && buffer.viewportY < buffer.baseY) {
        savedRow = buffer.viewportY;
      }
      return false;
    }),
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (!params.includes(2026)) return false;
      const row = savedRow;
      reset();
      const buffer = terminal.buffer.active;
      if (row !== undefined && terminal.modes.synchronizedOutputMode && buffer.type === 'normal'
        && buffer.viewportY === buffer.baseY && row < buffer.baseY) {
        // During synchronized output the DOM scrollbar still has the old position
        // and dimensions. Apply the delta to the rebuilt buffer, not the scrollbar.
        const { _core } = terminal as unknown as { _core?: { _bufferService?: { scrollLines(delta: number): void } } };
        _core?._bufferService?.scrollLines?.(row - buffer.viewportY);
      }
      return false;
    }),
    terminal.onScroll(() => {
      // Replay follows the bottom. Leaving it is a user scroll, even to row zero.
      if (savedRow !== undefined && terminal.buffer.active.viewportY !== terminal.buffer.active.baseY) reset();
    }),
    terminal.buffer.onBufferChange(reset),
    terminal.onResize(reset),
  ];
  return {
    dispose() {
      reset();
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
}
