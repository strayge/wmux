import { beforeEach, expect, it, vi } from 'vitest';

const owners = vi.hoisted(() => new Map<any, any>());
vi.mock('../../src/main/browser-profiles', () => ({
  browserProfiles: {
    hostForGuest: (guest: any) => {
      const host = owners.get(guest);
      return !guest.isDestroyed() && host && !host.isDestroyed() ? host : undefined;
    },
  },
}));
beforeEach(() => owners.clear());
import { ignoreMenuShortcutsInGuest } from '../../src/main/webview-menu-shortcuts';
import * as fs from 'fs';
import * as path from 'path';

function contents(type = 'window') {
  return { getType: () => type, isDestroyed: () => false, setIgnoreMenuShortcuts: vi.fn(), on: vi.fn() };
}

it('suppresses menu accelerators synchronously before native guest attachment', () => {
  const guest = contents();
  const quit = vi.fn();
  ignoreMenuShortcutsInGuest(guest as any, quit, 'win32');
  expect(guest.setIgnoreMenuShortcuts).toHaveBeenCalledWith(true);
  expect(guest.on).not.toHaveBeenCalled();
  expect(quit).not.toHaveBeenCalled();
});

it('quits once on an exact Mac guest Cmd+Q keydown without enabling menu shortcuts', () => {
  const guest = contents();
  const quit = vi.fn();
  ignoreMenuShortcutsInGuest(guest as any, quit, 'darwin');
  owners.set(guest, { isDestroyed: () => false });
  const [name, beforeInput] = guest.on.mock.calls[0];
  expect(name).toBe('before-input-event');
  const event = { preventDefault: vi.fn() };
  const input = { type: 'keyDown', key: 'q', meta: true, control: false, alt: false, shift: false, isAutoRepeat: false };
  beforeInput(event, input);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(quit).toHaveBeenCalledOnce();
  for (const other of [
    { key: 'w' }, { key: 'c' }, { key: 'v' }, { control: true }, { shift: true },
    { alt: true }, { meta: false }, { isAutoRepeat: true }, { type: 'keyUp' }, { type: 'char' },
  ]) beforeInput(event, { ...input, ...other });
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(quit).toHaveBeenCalledOnce();
  expect(guest.setIgnoreMenuShortcuts).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(['window', 'webview', 'remote', 'backgroundPage', 'browserView'])('does not quit from unregistered %s contents', (type) => {
  const other = contents(type);
  const quit = vi.fn();
  ignoreMenuShortcutsInGuest(other as any, quit, 'darwin');
  const [, beforeInput] = other.on.mock.calls[0];
  const event = { preventDefault: vi.fn() };
  beforeInput(event, { type: 'keyDown', key: 'q', meta: true });
  expect(quit).not.toHaveBeenCalled();
  expect(event.preventDefault).not.toHaveBeenCalled();
});

it('rechecks live ownership for Cmd+Q after retirement or destruction', () => {
  const guest = contents();
  const host = { isDestroyed: vi.fn(() => false) };
  const quit = vi.fn();
  ignoreMenuShortcutsInGuest(guest as any, quit, 'darwin');
  const [, beforeInput] = guest.on.mock.calls[0];
  const event = { preventDefault: vi.fn() };
  const input = { type: 'keyDown', key: 'Q', meta: true };
  owners.set(guest, host);
  owners.delete(guest);
  beforeInput(event, input);
  owners.set(guest, host);
  host.isDestroyed.mockReturnValue(true);
  beforeInput(event, input);
  host.isDestroyed.mockReturnValue(false);
  guest.isDestroyed = () => true;
  beforeInput(event, input);
  expect(quit).not.toHaveBeenCalled();
  expect(event.preventDefault).not.toHaveBeenCalled();
});

// Wiring: the helper must run synchronously for factory-created browser views.
// The block is sliced out by brace counting (comments blanked, string bodies
// skipped) so a nested block or a brace in a comment cannot fool the check.
const QUOTES = new Set(["'", '"', '`']);

function skipString(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length && src[i] !== quote) i += src[i] === '\\' ? 2 : 1;
  return i + 1;
}

function blankComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    if (QUOTES.has(src[i])) {
      const end = skipString(src, i);
      out += src.slice(i, end);
      i = end;
    } else if (src.startsWith('//', i)) {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
    } else if (src.startsWith('/*', i)) {
      const stop = src.indexOf('*/', i) + 2;
      out += src.slice(i, stop).replaceAll(/[^\n]/g, ' ');
      i = stop;
    } else {
      out += src[i];
      i += 1;
    }
  }
  return out;
}

function blockFrom(src: string, from: number): string {
  const open = src.indexOf('{', from);
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const ch = src[i];
    if (QUOTES.has(ch)) {
      i = skipString(src, i);
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
    i += 1;
  }
  throw new Error(`unbalanced block at ${from}`);
}

function browserBlocksOfHardenWebContents(source: string): string[] {
  const code = blankComments(source);
  const fnAt = code.indexOf('function hardenWebContents(');
  expect(fnAt).toBeGreaterThanOrEqual(0);
  const body = blockFrom(code, fnAt);
  const blocks: string[] = [];
  expect(body).toMatch(/const\s+browser\s*=\s*browserViews\.isCreating\(contents\)/);
  const guard = /if\s*\(\s*browser\s*\)/g;
  for (const m of body.matchAll(guard)) blocks.push(blockFrom(body, m.index));
  return blocks;
}

it('hardenWebContents gives the guest handler the application quit callback', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/index.ts'), 'utf8');
  const blocks = browserBlocksOfHardenWebContents(source);
  expect(blocks.length).toBeGreaterThan(0);
  expect(blocks.some((b) => /\bignoreMenuShortcutsInGuest\(\s*contents,\s*\(\)\s*=>\s*app\.quit\(\)\s*\)/.test(b))).toBe(true);
});
