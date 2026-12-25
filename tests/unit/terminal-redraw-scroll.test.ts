import { afterEach, describe, expect, it } from 'vitest';
import { Terminal, type IDisposable } from '@xterm/xterm';
import { preserveRedrawScroll } from '../../src/renderer/utils/terminal-redraw-scroll';

const BEGIN = '\x1b[?2026h';
const END = '\x1b[?2026l';
const CLEAR = '\x1b[2J\x1b[H\x1b[3J';
const terminals: Terminal[] = [];
const subscriptions: IDisposable[] = [];
const lines = (count = 100) => Array.from({ length: count }, (_, i) => `history row ${i}`).join('\r\n');
const write = (terminal: Terminal, data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));

async function setup(scrolled = true, conpty = false) {
  const terminal = new Terminal({
    cols: 80, rows: 24, scrollback: 10000, allowProposedApi: true,
    windowsPty: conpty ? { backend: 'conpty', buildNumber: 26200 } : undefined, reflowCursorLine: true,
  });
  terminals.push(terminal);
  subscriptions.push(preserveRedrawScroll(terminal));
  await write(terminal, lines());
  if (scrolled) terminal.scrollToLine(30);
  return terminal;
}

afterEach(() => {
  for (const subscription of subscriptions.splice(0)) subscription.dispose();
  for (const terminal of terminals.splice(0)) terminal.dispose();
});

describe('scrollback across synchronized redraws', () => {
  it.each([false, true])('keeps the reading position through repeated Pi redraws (ConPTY: %s)', async (conpty) => {
    const terminal = await setup(true, conpty);
    for (let i = 0; i < 3; i++) {
      await write(terminal, BEGIN + CLEAR + lines(100 + i) + END);
      expect(terminal.buffer.active.viewportY).toBe(30);
      expect(terminal.buffer.active.getLine(30)?.translateToString(true)).toBe('history row 30');
      expect(terminal.buffer.active.baseY).toBe(76 + i);
      expect(terminal.modes.synchronizedOutputMode).toBe(false);
    }
  });

  it('waits for the end sequence even across split chunks and split escape sequences', async () => {
    const terminal = await setup();
    for (const chunk of ['\x1b[?20', '26h\x1b[2J\x1b[H\x1b[', '3J', lines(50), '\r\n', lines(60), '\x1b[?202']) {
      await write(terminal, chunk);
    }
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    await write(terminal, '6l');
    expect(terminal.buffer.active.viewportY).toBe(30);
  });

  it('preserves bottom-following through redraws and subsequent output', async () => {
    const terminal = await setup(false);
    await write(terminal, BEGIN + CLEAR + lines(120) + END);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    await write(terminal, '\r\nnext line');
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  });

  it('leaves ordinary output and unsynchronized clear-scrollback commands alone', async () => {
    const terminal = await setup();
    await write(terminal, '\r\nnew output');
    expect(terminal.buffer.active.viewportY).toBe(30);
    await write(terminal, CLEAR + lines());
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  });

  it('clamps the saved row when the rebuilt history is shorter', async () => {
    const terminal = await setup();
    await write(terminal, BEGIN + CLEAR + lines(40) + END);
    expect(terminal.buffer.active.viewportY).toBe(16);
    await write(terminal, '\r\nnext line');
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  });

  it.each([50, 0, 76])('does not undo a user scroll to row %i while a split redraw is pending', async (row) => {
    const terminal = await setup();
    await write(terminal, BEGIN + CLEAR + lines());
    terminal.scrollToLine(50);
    terminal.scrollToLine(row);
    await write(terminal, END);
    expect(terminal.buffer.active.viewportY).toBe(row);
  });

  it('does not undo scrolling when synchronized output has not cleared scrollback', async () => {
    const terminal = await setup();
    await write(terminal, BEGIN + '\rupdated line');
    terminal.scrollToLine(10);
    await write(terminal, END);
    expect(terminal.buffer.active.viewportY).toBe(10);
  });

  it('captures the latest reading position before the clear, not at frame start', async () => {
    const terminal = await setup();
    await write(terminal, BEGIN);
    terminal.scrollToLine(40);
    await write(terminal, CLEAR + lines() + END);
    expect(terminal.buffer.active.viewportY).toBe(40);
  });

  it('does not restore a saved row after switching buffers', async () => {
    const terminal = await setup();
    await write(terminal, BEGIN + CLEAR + lines() + '\x1b[?1049h');
    await write(terminal, CLEAR + 'alternate screen' + END);
    expect(terminal.buffer.active.type).toBe('alternate');
    expect(terminal.buffer.active.viewportY).toBe(0);
    await write(terminal, '\x1b[?1049l' + END);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  });

  it('drops stale coordinates on resize and starts fresh on the next redraw', async () => {
    const terminal = await setup();
    await write(terminal, BEGIN + CLEAR + lines());
    terminal.resize(90, 24);
    await write(terminal, END);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    terminal.scrollToLine(20);
    await write(terminal, BEGIN + CLEAR + lines() + END);
    expect(terminal.buffer.active.viewportY).toBe(20);
  });

  it('stops preserving scroll when disposed', async () => {
    const terminal = await setup();
    await write(terminal, BEGIN + CLEAR + lines());
    subscriptions[0].dispose();
    await write(terminal, END);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  });
});
