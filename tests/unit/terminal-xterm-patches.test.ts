import { SearchAddon } from '@xterm/addon-search';
import { Terminal } from '@xterm/xterm';
import { afterEach, expect, it, vi } from 'vitest';

let terminal: Terminal;
const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
afterEach(() => terminal.dispose());

it('bounds incremental search work by physical rows instead of rescanning every wrapped suffix', async () => {
  terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 24, scrollback: 1000 });
  const search = new SearchAddon();
  terminal.loadAddon(search);
  await write('x'.repeat(80 * 350) + '\r\n');
  const buffer = terminal.buffer.active;
  const reads = vi.spyOn(buffer, 'getLine');
  expect(search.findNext('absent', { incremental: true })).toBe(false);
  expect(reads.mock.calls.length).toBeLessThan(4 * buffer.length);
});

it('searches both ways when a single wrapped line has pushed its start out of scrollback', async () => {
  terminal = new Terminal({ allowProposedApi: true, cols: 10, rows: 4, scrollback: 8 });
  const search = new SearchAddon();
  terminal.loadAddon(search);
  const select = vi.spyOn(terminal, 'select').mockImplementation(() => {});
  await write('x'.repeat(168) + 'HERE');
  expect(terminal.buffer.active.getLine(0)!.isWrapped).toBe(true);
  expect(search.findNext('HERE', { incremental: true })).toBe(true);
  expect(select).toHaveBeenLastCalledWith(8, 10, 4);
  expect(search.findPrevious('HERE')).toBe(true);
  expect(select).toHaveBeenLastCalledWith(8, 10, 4);
});

it('releases cleared scrollback slots even after the ring has wrapped', async () => {
  terminal = new Terminal({ allowProposedApi: true, cols: 20, rows: 4, scrollback: 12 });
  await write('history\r\n'.repeat(37) + 'keep');
  const { lines } = (terminal as any)._core.buffer;
  terminal.clear();
  expect(lines._array.filter(Boolean)).toHaveLength(terminal.rows);
  expect(terminal.buffer.active.getLine(0)!.translateToString(true)).toBe('keep');
  await write('\r\nmore');
  expect(terminal.buffer.active.getLine(1)!.translateToString(true)).toBe('more');
});
