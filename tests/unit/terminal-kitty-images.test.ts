import { deflateSync } from 'node:zlib';
import { ImageAddon, type IImageAddonOptions } from '@xterm/addon-image';
import { Terminal } from '@xterm/xterm';
import { afterEach, expect, it, vi } from 'vitest';

const kitty = (command: string) => `\x1b_G${command}\x1b\\`;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let terminal: Terminal;

function setup(options: IImageAddonOptions = {}) {
  // Only bitmap decoding needs a browser. Use the actual APC parser, storage and replies.
  terminal = new Terminal({ allowProposedApi: true });
  const addon = new ImageAddon({ kittySupport: true, sixelSupport: false, iipSupport: false, ...options });
  terminal.loadAddon(addon);
  const decode = vi.fn(async () => ({ width: 1, height: 1, close() {} }));
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('createImageBitmap', decode);
  const replies: string[] = [];
  terminal.onData(data => replies.push(data));
  const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
  return { addon, decode, replies, write };
}

afterEach(() => {
  terminal.dispose();
  vi.unstubAllGlobals();
});

it.each([
  ['d=a', 'd=A'],
  ['d=i,i=7', 'd=I,i=7'],
])('can place an uploaded image again after %s but not after %s', async (clear, free) => {
  const { addon, replies, write } = setup();
  await write('\x1b[?1049h' + kitty(`a=T,f=100,i=7,C=1;${png}`));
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
});

it('evicts abandoned uploads before a temporarily cleared image at the byte limit', async () => {
  const { replies, write } = setup({ storageLimit: 0.5 });
  const bytes = Buffer.alloc(250000);
  Buffer.from(png, 'base64').copy(bytes);
  const upload = (action: string, id: number) => kitty(`a=${action},i=${id},f=100,C=1;${bytes.toString('base64')}`);
  await write(upload('T', 1) + upload('t', 2));
  expect(replies.splice(0)).toEqual([kitty('i=1;OK'), kitty('i=2;OK')]);
  await write(kitty('a=d,d=a') + upload('t', 3) + kitty('a=p,i=1') + kitty('a=p,i=2'));
  expect(replies).toEqual([kitty('i=3;OK'), kitty('i=1;OK'), kitty('i=2;ENOENT:image not found')]);
});

it('bounds unfinished decoders without losing the newest ID-less continuation', async () => {
  const { replies, write } = setup({ storageLimit: 0.5, kittySizeLimit: 200000 });
  await write(kitty('a=t,i=1,m=1;AAAA') + kitty(`a=T,i=2,f=100,m=1;${png.slice(0, 8)}`));
  await write(kitty('a=d,d=a') + kitty(`m=0;${png.slice(8)}`));
  expect(replies).toEqual([kitty('i=1;ENOMEM:pending image budget exceeded'), kitty('i=2;OK')]);
});

it('does not evict a visible image to make room for an invalid upload', async () => {
  const { replies, write, decode } = setup({ storageLimit: 0.5, pixelLimit: 256 });
  const bytes = Buffer.alloc(250005);
  Buffer.from(png, 'base64').copy(bytes);
  const image = bytes.toString('base64');
  await write(kitty(`a=T,f=100,i=1,C=1;${image}`));
  bytes.writeUInt32BE(2000, 16);
  await write(kitty(`a=t,f=100,i=2;${bytes.toString('base64')}`));
  decode.mockRejectedValueOnce(new Error('corrupt image'));
  await write(kitty(`a=T,f=100,i=1;${image}`) + kitty('a=p,i=2') + kitty('a=p,i=1'));
  expect(replies).toEqual([kitty('i=1;OK'), kitty('i=2;EINVAL:invalid image dimensions'),
    kitty('i=1;EINVAL:image rendering failed'), kitty('i=2;ENOENT:image not found'), kitty('i=1;OK')]);
});

it('rejects excessive PNG dimensions and inflation before bitmap decode, then resumes parsing', async () => {
  const { decode, replies, write } = setup({ pixelLimit: 256, kittySizeLimit: 1024 });
  const huge = Buffer.from(png, 'base64');
  huge.writeUInt32BE(2000, 16);
  const large = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(2048)]);
  await write(kitty(`a=T,i=1,f=100;${huge.toString('base64')}`)
    + kitty(`a=T,i=2,f=100,o=z;${deflateSync(large).toString('base64')}`));
  expect(decode).not.toHaveBeenCalled();
  await write(kitty(`a=T,i=3,f=100,o=z;${deflateSync(Buffer.from(png, 'base64')).toString('base64')}`));
  await write(kitty('a=p,i=2'));
  expect(replies).toEqual([kitty('i=1;EINVAL:invalid image dimensions'), kitty('i=2;EINVAL:image rendering failed'),
    kitty('i=3;OK'), kitty('i=2;ENOENT:image not found')]);
});
