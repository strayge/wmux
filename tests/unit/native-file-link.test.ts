import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { nativeFileLink, nativeFileLinkRoot } from '../../src/main/native-file-link';
import { MAX_CODE_BYTES } from '../../src/main/code-file';
import { MAX_IMAGE_BYTES } from '../../src/main/markdown-image';
import { isFilePathGranted } from '../../src/main/file-grants';
import type { NativeAgent, NativeContext, NativeFileLinkAction, NativeSnapshot } from '../../src/shared/native-agent';

let base: string;
let root: string;
let snapshot: NativeSnapshot<{ conversation?: string; threadId?: string }>;
const context: NativeContext = { generation: 'generation', conversation: 'conversation' };
const reveal = vi.fn();
const current = vi.fn(() => snapshot);
const openFolder = vi.fn(async () => {});
const deps = { snapshot: current, reveal, openFolder };
const open = (rel: string, provider: NativeAgent = 'pi', action: NativeFileLinkAction = 'open') => nativeFileLink(provider, context, rel, action, deps);

beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-native-link-')));
  root = path.join(base, 'root');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(base, 'outside.md'), '# private');
  fs.writeFileSync(path.join(root, 'docs', 'readme.md'), '# Preview');
  fs.writeFileSync(path.join(root, 'index.ts'), 'export const value = 1;');
  fs.writeFileSync(path.join(root, 'name%20.txt'), 'literal percent');
  fs.writeFileSync(path.join(root, 'run.ps1'), 'Write-Output hello');
  fs.writeFileSync(path.join(root, 'file.pdf'), '%PDF');
  fs.writeFileSync(path.join(root, 'binary.txt'), Buffer.from([0, 1, 2]));
  fs.writeFileSync(path.join(root, 'large.txt'), Buffer.alloc(MAX_CODE_BYTES + 1, 65));
  fs.writeFileSync(path.join(root, 'image.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYQAAAABJRU5ErkJggg==', 'base64'));
  fs.writeFileSync(path.join(root, 'fake.png'), 'not an image');
  fs.writeFileSync(path.join(root, 'large.png'), Buffer.alloc(MAX_IMAGE_BYTES + 1));
  fs.writeFileSync(path.join(root, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  vi.restoreAllMocks();
  reveal.mockReset();
  openFolder.mockReset();
  current.mockReset().mockImplementation(() => snapshot);
  snapshot = { surfaceId: 'surf-test', generation: context.generation, seq: 1, phase: 'live',
    target: { host: process.platform === 'win32' ? 'windows' : 'darwin', cwd: root },
    projection: { conversation: context.conversation, threadId: context.conversation } };
});

describe('native file link previews', () => {
  it.each(['pi', 'codex'] as const)('uses the exact live %s snapshot for read-only text and markdown', async provider => {
    expect(await open('index.ts', provider)).toEqual({ kind: 'text', content: 'export const value = 1;' });
    expect(await open('docs/readme.md', provider)).toEqual({ kind: 'markdown', content: '# Preview' });
    expect(await open('name%20.txt', provider)).toEqual({ kind: 'text', content: 'literal percent' });
    expect(await open('run.ps1', provider)).toEqual({ kind: 'text', content: 'Write-Output hello' });
    expect(reveal).not.toHaveBeenCalled();
    expect(isFilePathGranted(9876, path.join(root, 'index.ts'))).toBe(false);
    expect(isFilePathGranted(9876, path.join(root, 'docs', 'readme.md'))).toBe(false);
  });

  it('previews a small raster as a data URL rather than a local path', async () => {
    expect(await open('image.png')).toEqual({ kind: 'image', src: `data:image/png;base64,${fs.readFileSync(path.join(root, 'image.png')).toString('base64')}` });
    expect(reveal).not.toHaveBeenCalled();
  });

  it.each(['file.pdf', 'binary.txt', 'large.txt', 'fake.png', 'large.png', 'vector.svg'])('only reveals unsupported or oversized %s', async name => {
    expect(await open(name)).toEqual({ kind: 'revealed' });
    expect(reveal).toHaveBeenCalledExactlyOnceWith(path.join(root, name));
  });

  it('opens only the live launch directory, never a renderer-supplied path or a file', async () => {
    expect(await open('', 'codex', 'open-root')).toEqual({ kind: 'revealed' });
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(root);
    expect(await open('docs', 'pi', 'open-root')).toEqual({ kind: 'error', code: 'invalid_path' });
    snapshot.target!.cwd = path.join(root, 'run.ps1');
    expect(await open('', 'pi', 'open-root')).toEqual({ kind: 'error', code: 'not_a_directory' });
    expect(openFolder).toHaveBeenCalledOnce();
    expect(reveal).not.toHaveBeenCalled();
  });

  it('rechecks conversation ownership after the folder check', async () => {
    const original = fs.promises.lstat;
    vi.spyOn(fs.promises, 'lstat').mockImplementationOnce(async (...args) => {
      const stat = await original(...args);
      snapshot.projection.conversation = 'changed';
      return stat;
    });
    expect(await open('', 'pi', 'open-root')).toEqual({ kind: 'error', code: 'denied' });
    expect(openFolder).not.toHaveBeenCalled();
  });

  it('explicit reveal never reads the content', async () => {
    const read = vi.spyOn(fs, 'readSync');
    expect(await open('run.ps1', 'pi', 'reveal')).toEqual({ kind: 'revealed' });
    expect(read).not.toHaveBeenCalled();
    expect(reveal).toHaveBeenCalledExactlyOnceWith(path.join(root, 'run.ps1'));
  });

  it('returns path-free errors for missing files and folders', async () => {
    expect(await open('missing.txt')).toEqual({ kind: 'error', code: 'not_found' });
    expect(await open('docs')).toEqual({ kind: 'error', code: 'invalid_path' });
    expect(reveal).not.toHaveBeenCalled();
  });
});

describe('native file link authority and jail', () => {
  it.each(['', '.', './index.ts', 'docs/../index.ts', '../outside.md', 'docs//readme.md', 'docs\\readme.md',
    '/outside.md', 'C:/outside.md', 'C:outside.md', '//host/share/file.md', '\\\\?\\C:\\file.md',
    '\\\\.\\pipe\\name', 'NUL.txt', 'file.txt:hidden', 'docs./readme.md', 'index.ts\0', 'a'.repeat(4097)])('rejects unnormalized or unsafe path %s before disk access', async rel => {
    const realpath = vi.spyOn(fs.promises, 'realpath');
    expect(await open(rel)).toEqual({ kind: 'error', code: 'invalid_path' });
    expect(realpath).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it.each(['pi', 'codex'] as const)('rejects stale %s generation and conversation', async provider => {
    snapshot.generation = 'old';
    expect(await open('index.ts', provider)).toEqual({ kind: 'error', code: 'denied' });
    snapshot.generation = context.generation;
    snapshot.projection = { conversation: 'old', threadId: 'old' };
    expect(await open('index.ts', provider)).toEqual({ kind: 'error', code: 'denied' });
    expect(reveal).not.toHaveBeenCalled();
  });

  it('refuses locked, foreign, or no longer live owners without filesystem access', async () => {
    const realpath = vi.spyOn(fs.promises, 'realpath');
    current.mockImplementationOnce(() => { throw Error('Unauthorized owner'); });
    expect(await open('index.ts')).toEqual({ kind: 'error', code: 'denied' });
    snapshot.phase = 'stopped';
    expect(await open('index.ts')).toEqual({ kind: 'error', code: 'denied' });
    expect(realpath).not.toHaveBeenCalled();
  });

  it.each(['generation', 'conversation', 'target', 'owner'])('rechecks %s after disk awaits before reads or reveal', async change => {
    const original = fs.promises.realpath;
    vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      if (change === 'generation') snapshot.generation = 'new';
      if (change === 'conversation') snapshot.projection.conversation = 'new';
      if (change === 'target') snapshot.target = { host: snapshot.target!.host as 'windows', cwd: base };
      if (change === 'owner') current.mockImplementation(() => { throw Error('Locked'); });
      return result;
    });
    const read = vi.spyOn(fs, 'readSync');
    expect(await open('index.ts')).toEqual({ kind: 'error', code: 'denied' });
    expect(read).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it.each(['jail', 'file realpath'])('rechecks identity after the %s await', async boundary => {
    if (boundary === 'jail') {
      const original = fs.promises.lstat;
      vi.spyOn(fs.promises, 'lstat').mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        snapshot.projection.conversation = 'new';
        return result;
      });
    } else {
      const original = fs.promises.realpath;
      vi.spyOn(fs.promises, 'realpath').mockImplementation(async (...args) => {
        const result = await original(...args);
        if (String(args[0]).endsWith('index.ts')) snapshot.projection.conversation = 'new';
        return result;
      });
    }
    const read = vi.spyOn(fs, 'readSync');
    expect(await open('index.ts')).toEqual({ kind: 'error', code: 'denied' });
    expect(read).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it('rejects links at intermediate and final segments', async () => {
    fs.symlinkSync(base, path.join(root, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
    // Junctions work without Windows symlink privileges and exercise the same jail refusal.
    expect(await open('linked-dir/outside.md')).toEqual({ kind: 'error', code: 'outside_root' });
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(base, 'outside.md'), path.join(root, 'linked.md'));
      expect(await open('linked.md')).toEqual({ kind: 'error', code: 'outside_root' });
    }
    expect(reveal).not.toHaveBeenCalled();
  });

  it('rejects a local target naming a network/device root before realpath', async () => {
    const realpath = vi.spyOn(fs.promises, 'realpath');
    snapshot.target = { host: 'windows', cwd: '\\\\server\\share' };
    expect(await open('index.ts')).toEqual({ kind: 'error', code: 'no_root' });
    expect(realpath).not.toHaveBeenCalled();
  });
});

describe('trusted WSL target conversion', () => {
  it('derives only the pinned distro and cwd, including mounted Windows drives', () => {
    expect(nativeFileLinkRoot({ host: 'wsl', distro: 'Ubuntu', cwd: '/home/person/repo' }, 'win32')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\person\\repo');
    expect(nativeFileLinkRoot({ host: 'wsl', distro: 'Ubuntu', cwd: '/mnt/c/repo' }, 'win32')).toBe('C:\\repo');
    expect(nativeFileLinkRoot({ host: 'wsl', distro: 'Ubuntu', cwd: '/mnt/c' }, 'win32')).toBe('C:\\');
  });

  it.each([
    { host: 'wsl', distro: '../server', cwd: '/home/repo' },
    { host: 'wsl', distro: 'Ubuntu', cwd: '//server/share' },
    { host: 'wsl', distro: 'Ubuntu', cwd: '/home/../repo' },
    { host: 'wsl', distro: 'Ubuntu', cwd: '/home\\repo' },
  ] as const)('rejects malformed WSL identity %j', target => {
    expect(nativeFileLinkRoot(target, 'win32')).toBeNull();
  });
});
