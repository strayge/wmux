import type { IDisposable, Terminal } from '@xterm/xterm';

/**
 * Keep a reader's row across synchronized clear-and-replay redraws, such as Pi's
 * regular-screen renderer. ED3 resets xterm's viewport to zero but retains its
 * user-scrolling flag, so replayed history otherwise leaves the reader at the top.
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
        && buffer.viewportY === 0) {
        terminal.scrollToLine(Math.min(row, buffer.baseY));
      }
      return false;
    }),
    terminal.onScroll(() => {
      // Cancel on movement, even if the reader later returns to row zero.
      if (savedRow !== undefined && terminal.buffer.active.viewportY > 0) reset();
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
