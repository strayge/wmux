import { ImageAddon } from '@xterm/addon-image';
import { Terminal } from '@xterm/xterm';
import { afterEach, expect, it, vi } from 'vitest';

const kitty = (command: string) => `\x1b_G${command}\x1b\\`;

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['d=a', 'd=A'],
  ['d=i,i=7', 'd=I,i=7'],
])('can place an uploaded image again after %s but not after %s', async (clear, free) => {
  // Only bitmap decoding needs a browser. Use the actual APC parser, storage and replies.
  const terminal = new Terminal({ allowProposedApi: true });
  const addon = new ImageAddon({ kittySupport: true, sixelSupport: false, iipSupport: false });
  terminal.loadAddon(addon);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
  const replies: string[] = [];
  terminal.onData(data => replies.push(data));
  const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
  try {
    await write('\x1b[?1049h' + kitty('a=T,f=100,i=7,C=1;AQIDBA=='));
    expect(replies.pop()).toBe(kitty('i=7;OK'));
    expect(addon.storageUsage).toBeGreaterThan(0);

    await write(kitty(`a=d,${clear},q=2`));
    expect(addon.storageUsage).toBe(0);
    await write('\x1b[2K\x1b[2;1H' + kitty('a=p,i=7,C=1'));
    expect(replies.pop()).toBe(kitty('i=7;OK'));
    expect(addon.storageUsage).toBeGreaterThan(0);

    await write(kitty(`a=d,${free}`) + kitty('a=p,i=7'));
    expect(replies.pop()).toBe(kitty('i=7;ENOENT:image not found'));
    expect(addon.storageUsage).toBe(0);
  } finally {
    terminal.dispose();
  }
});
