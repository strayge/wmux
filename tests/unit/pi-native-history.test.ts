import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as actualPath from 'node:path';
import { promisify } from 'node:util';
import type { NativeHistoryItem, NativeTarget } from '../../src/shared/native-agent';

const state = vi.hoisted(() => ({ windows: true, root: '', files: new Map<string, {
  directory?: boolean; text?: string; modified: number; ino: number; real?: string; link?: boolean;
}>(), reads: 0, bytes: 0, opens: [] as string[], replaceOnOpen: false }));
vi.mock('path', async () => {
  const real = await vi.importActual<typeof import('node:path')>('node:path');
  const paths = () => state.windows ? real.win32 : real.posix;
  return {
    ...real,
    get sep() { return state.windows ? '\\' : '/'; },
    join: (...parts: string[]) => paths().join(...parts),
    normalize: (value: string) => paths().normalize(value),
    relative: (from: string, to: string) => paths().relative(from, to),
    dirname: (value: string) => paths().dirname(value),
    basename: (value: string) => paths().basename(value),
  };
});
vi.mock('../../src/main/pi-context', () => ({ getPiAgentDir: () => state.root }));
const invocation = vi.hoisted(() => vi.fn((target, script, args) => ({ file: 'wsl.exe', args: [script, ...args], cwd: 'C:\\Windows', env: { TEST: 'read-only' } })));
vi.mock('../../src/main/native-launch', () => ({ wslNativeInvocation: invocation }));
const execFile = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFile }));
vi.mock('fs/promises', async () => {
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const get = (file: string) => {
    const node = state.files.get(file);
    if (!node) throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
    return node;
  };
  const stat = (file: string) => {
    const node = get(file);
    return {
      isDirectory: () => !!node.directory, isFile: () => !node.directory && !node.link,
      isSymbolicLink: () => !!node.link, size: Buffer.byteLength(node.text ?? ''), mtimeMs: node.modified, ino: node.ino, dev: 1,
    };
  };
  return {
    constants: real.constants,
    lstat: vi.fn(async (file: string) => stat(file)),
    realpath: vi.fn(async (file: string) => get(file).real ?? file),
    opendir: vi.fn(async (directory: string) => {
      get(directory);
      const p = state.windows ? actualPath.win32 : actualPath.posix;
      return (async function* () {
        for (const [file, node] of state.files) {
          if (file !== directory && p.dirname(file) === directory) yield {
            name: p.basename(file), isFile: () => !node.directory && !node.link,
            isDirectory: () => !!node.directory, isSymbolicLink: () => !!node.link,
          };
        }
      })();
    }),
    open: vi.fn(async (file: string) => {
      state.opens.push(file);
      const node = get(file);
      if (state.replaceOnOpen) node.ino++;
      return {
        stat: async () => stat(file), close: vi.fn(async () => {}),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          state.reads++;
          const bytesRead = Buffer.from(node.text ?? '').copy(buffer, offset, position, position + length);
          state.bytes += bytesRead;
          return { bytesRead, buffer };
        },
      };
    }),
  };
});
import * as io from 'fs/promises';
import { listPiHistory, validatePiHistory } from '../../src/main/pi-native-history';

const signal = () => new AbortController().signal;
const paths = () => state.windows ? actualPath.win32 : actualPath.posix;
const cwd = () => state.windows ? 'C:\\work' : '/work';
const target = (): NativeTarget => ({ host: state.windows ? 'windows' : 'darwin', cwd: cwd() });
const store = () => paths().join(state.root, 'sessions');
const slug = (value: string) => `--${value.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
function directory(file: string): void {
  state.files.set(file, { directory: true, modified: 100, ino: state.files.size + 1 });
}
function session(folder = cwd(), options: { id?: string; name?: string; prompt?: unknown; modified?: number; extraHeader?: object; text?: string } = {}): string {
  const bucket = paths().join(store(), slug(folder));
  directory(bucket);
  const id = options.id ?? `session-${state.files.size}`;
  const file = paths().join(bucket, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  const entries = [
    { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: folder, ...options.extraHeader },
    { type: 'message', id: 'user1', parentId: null, message: { role: 'user', content: options.prompt ?? [{ type: 'text', text: 'First user request' }] } },
    { type: 'message', id: 'reply1', parentId: 'user1', message: { role: 'assistant', content: [{ type: 'text', text: 'Synthetic reply' }] } },
    ...(options.name !== undefined ? [{ type: 'session_info', name: options.name }] : []),
  ];
  state.files.set(file, { text: options.text ?? entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', modified: options.modified ?? 1000, ino: state.files.size + 1 });
  return file;
}

beforeEach(() => {
  state.windows = true; state.root = 'C:\\Users\\Test\\.pi\\agent'; state.files.clear(); state.reads = 0; state.bytes = 0;
  state.opens = []; state.replaceOnOpen = false; invocation.mockClear(); execFile.mockReset();
  Object.assign(execFile, { [promisify.custom]: (...args: unknown[]) => new Promise((resolve, reject) => {
    execFile(...args, (error: Error | null, stdout: string, stderr: string) => error ? reject(error) : resolve({ stdout, stderr }));
  }) });
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  directory(store()); directory(cwd());
});
afterEach(() => { vi.restoreAllMocks(); });

it.each(['windows', 'darwin'] as const)('lists genuine %s sessions in the exact folder, recent first, using plain short titles', async host => {
  if (host === 'darwin') {
    state.windows = false; state.root = '/Users/test/.pi/agent'; state.files.clear(); directory(store()); directory(cwd());
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  }
  const first = session(cwd(), { id: 'primary', name: '\u001b[31mHuman session name\u001b[0m\nsecond line', modified: 2000 });
  const second = session(cwd(), { prompt: 'A plain request ' + 'x'.repeat(200), modified: 1000 });
  const other = state.windows ? 'C:\\other' : '/other';
  session(other, { name: 'Another folder', modified: 3000 });
  const items = await listPiHistory(target(), false, signal());
  expect(items.map(item => item.id)).toEqual([first, second]);
  expect(items[0]).toEqual({ id: first, title: 'Human session name second line', cwd: cwd(), updatedAt: 2000, sessionId: 'primary' });
  expect(items[1].title).toHaveLength(120);
  expect((await listPiHistory(target(), true, signal())).map(item => item.updatedAt)).toEqual([3000, 2000, 1000]);
  await expect(validatePiHistory(target(), items[0], signal())).resolves.toBeUndefined();
});

it('finds the physical macOS cwd through a launch alias without trusting an aliased session header', async () => {
  state.windows = false; state.root = '/Users/test/.pi/agent'; state.files.clear(); directory(store());
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  const alias = '/tmp/work', physical = '/private/tmp/work';
  directory(alias); directory(physical);
  state.files.get(alias)!.real = physical;
  const saved = session(physical);
  session('/private/tmp-work'); // Same bucket slug, different folder.
  const launch = { host: 'darwin' as const, cwd: alias };
  const items = await listPiHistory(launch, false, signal());
  expect(items).toMatchObject([{ id: saved, cwd: physical }]);
  await expect(validatePiHistory(launch, items[0], signal())).resolves.toBeUndefined();
  await expect(validatePiHistory(launch, { ...items[0], cwd: alias }, signal())).rejects.toThrow();
  state.files.delete(alias);
  expect(await listPiHistory(launch, false, signal())).toEqual([]);
});

it('filters colliding cwd slugs by the actual header and excludes empty, malformed and child sessions', async () => {
  const good = session();
  session(cwd(), { id: 'subagent-helper-123' });
  session(cwd(), { id: 'invalid.' });
  session(cwd(), { extraHeader: { parentSession: 'C:\\parent.jsonl' } });
  session(cwd(), { text: '' });
  session(cwd(), { text: 'not JSON\n' });
  session(cwd(), { text: JSON.stringify({ type: 'session', id: 'empty', cwd: cwd(), timestamp: '2026-01-01' }) + '\n' });
  session(cwd(), { extraHeader: { version: 99 } });
  session(cwd(), { extraHeader: { cwd: 'C:\\wrong' } });
  session(cwd(), { text: JSON.stringify({ type: 'message', message: { role: 'user', content: 'not a session' } }) });
  expect((await listPiHistory(target(), false, signal())).map(item => item.id)).toEqual([good]);
  const collision = 'C:\\a-b';
  const collisionFile = session(collision);
  state.files.get(collisionFile)!.text = state.files.get(collisionFile)!.text!.replaceAll('C:\\\\a-b', 'C:\\\\a\\\\b');
  expect(await listPiHistory({ host: 'windows', cwd: collision }, false, signal())).toEqual([]);
});

it('supports Pi’s empty slug for the POSIX root cwd without walking that cwd', async () => {
  state.windows = false; state.root = '/Users/test/.pi/agent'; state.files.clear(); directory(store()); directory('/');
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  const file = session('/');
  const rootTarget: NativeTarget = { host: 'darwin', cwd: '/' };
  const items = await listPiHistory(rootTarget, true, signal());
  expect(items[0].id).toBe(file);
  expect(file).toContain('/sessions/----/');
  await expect(validatePiHistory(rootTarget, items[0], signal())).resolves.toBeUndefined();
  expect(vi.mocked(io.opendir).mock.calls.every(([directory]) => directory !== '/')).toBe(true);
});

it('does not let recent persisted children consume the main-session sample budget', async () => {
  const main = session(cwd(), { modified: 1 });
  for (let index = 0; index < 205; index++) session(cwd(), { modified: 1000 + index, extraHeader: { parentSession: 'C:\\parent.jsonl' } });
  expect((await listPiHistory(target(), false, signal())).map(item => item.id)).toEqual([main]);
});

it('uses bounded head/tail samples and honors the latest session name including clears', async () => {
  const file = session(cwd(), { name: 'Original' });
  const node = state.files.get(file)!;
  node.text += JSON.stringify({ type: 'custom', data: 'x'.repeat(200 * 1024) }) + '\n';
  node.text += JSON.stringify({ type: 'session_info', name: 'Latest' }) + '\n';
  expect((await listPiHistory(target(), false, signal()))[0].title).toBe('Latest');
  expect(state.bytes).toBeLessThanOrEqual(80 * 1024);
  node.text += JSON.stringify({ type: 'session_info', name: '' }) + '\n';
  expect((await listPiHistory(target(), false, signal()))[0].title).toBe('First user request');
});

it('finds the first prompt beyond a large Pi system message without splitting Unicode', async () => {
  const file = session(cwd(), { prompt: 'Résumé du problème' });
  const lines = state.files.get(file)!.text!.split('\n');
  lines.splice(1, 0, JSON.stringify({ type: 'message', message: { role: 'system', content: 's'.repeat(500 * 1024) } }));
  state.files.get(file)!.text = lines.join('\n');
  const items = await listPiHistory(target(), false, signal());
  expect(items[0].title).toBe('Résumé du problème');
  expect(state.bytes).toBeGreaterThan(407 * 1024);
  expect(state.bytes).toBeLessThan(1024 * 1024 + 16 * 1024);
});

it('keeps screenshot-first histories with a safe fallback, but not header-only or system-only records', async () => {
  const large = session(cwd(), { prompt: [{ type: 'image', data: 'x'.repeat(1500 * 1024), mimeType: 'image/png' }] });
  const small = session(cwd(), { prompt: [{ type: 'image', data: 'synthetic', mimeType: 'image/png' }], name: 'Screenshot investigation' });
  session(cwd(), { text: JSON.stringify({ type: 'session', id: 'named-empty', cwd: cwd(), timestamp: '2026-01-01' }) + '\n' + JSON.stringify({ type: 'session_info', name: 'Still empty' }) + '\n' });
  const systemOnly = session();
  const header = state.files.get(systemOnly)!.text!.split('\n')[0];
  state.files.get(systemOnly)!.text = header + '\n' + JSON.stringify({ type: 'message', message: { role: 'system', content: 's'.repeat(1500 * 1024) } }) + '\n';
  const items = await listPiHistory(target(), false, signal());
  expect(items.map(item => item.id).sort()).toEqual([large, small].sort());
  expect(items.find(item => item.id === large)?.title).toMatch(/^Pi session /);
  expect(items.find(item => item.id === small)?.title).toBe('Screenshot investigation');
});

it('caps total transcript I/O and returns already validated rows when the listing deadline expires', async () => {
  for (let index = 0; index < 60; index++) {
    const file = session(cwd(), { modified: index });
    const lines = state.files.get(file)!.text!.split('\n');
    lines.splice(1, 0, JSON.stringify({ type: 'message', message: { role: 'system', content: 's'.repeat(900 * 1024) } }));
    state.files.get(file)!.text = lines.join('\n');
  }
  const bounded = await listPiHistory(target(), false, signal());
  expect(state.bytes).toBeLessThanOrEqual(48 * 1024 * 1024);
  expect(bounded.length).toBeGreaterThan(0);
  expect(bounded.length).toBeLessThan(60);
  const originalOpen = vi.mocked(io.open).getMockImplementation()!;
  vi.mocked(io.open).mockImplementationOnce(async (...args) => {
    const handle = await originalOpen(...args);
    const close = handle.close;
    handle.close = async () => { await close(); const afterDeadline = Date.now() + 5000; vi.spyOn(Date, 'now').mockReturnValue(afterDeadline); };
    return handle;
  });
  const partial = await listPiHistory(target(), false, signal());
  expect(partial).toHaveLength(1);
});

it('does not follow session, bucket, store or cwd symlinks or read nested child directories', async () => {
  const file = session();
  state.files.get(file)!.link = true;
  expect(await listPiHistory(target(), true, signal())).toEqual([]);
  state.files.get(file)!.link = false;
  const nested = paths().join(paths().dirname(file), 'tasks');
  directory(nested);
  state.files.set(paths().join(nested, 'child.jsonl'), { ...state.files.get(file)! });
  const item = (await listPiHistory(target(), false, signal()))[0];
  state.files.get(paths().dirname(file))!.real = 'C:\\displaced';
  await expect(validatePiHistory(target(), item, signal())).rejects.toThrow();
  expect(await listPiHistory(target(), true, signal())).toEqual([]);
  state.files.get(paths().dirname(file))!.real = undefined;
  state.files.get(cwd())!.real = 'C:\\displaced';
  await expect(validatePiHistory(target(), item, signal())).rejects.toThrow();
  state.files.get(store())!.link = true;
  await expect(listPiHistory(target(), true, signal())).rejects.toThrow();
});

it('revalidates exact store path, cwd, revision and persistence without trusting display fields', async () => {
  const file = session();
  const item = (await listPiHistory(target(), false, signal()))[0];
  await expect(validatePiHistory(target(), { ...item, title: 'Untrusted title', openSurfaceId: 'ignored' }, signal())).resolves.toBeUndefined();
  for (const bad of [
    { ...item, id: 'C:\\outside.jsonl' }, { ...item, id: paths().join(store(), '..', 'outside.jsonl') },
    { ...item, id: paths().dirname(file) + '\\..\\' + paths().basename(file) },
    { ...item, cwd: 'C:\\other' }, { ...item, updatedAt: item.updatedAt + 1 }, { ...item, sessionId: 'substituted' },
  ]) await expect(validatePiHistory(target(), bad, signal())).rejects.toThrow();
  const original = state.files.get(file)!.text!;
  state.files.get(file)!.text = original.replace(`"id":"${item.sessionId}"`, '"id":"replacement"');
  await expect(validatePiHistory(target(), item, signal())).rejects.toThrow();
  state.files.get(file)!.text = original;
  state.files.delete(cwd());
  await expect(validatePiHistory(target(), item, signal())).rejects.toThrow();
  directory(cwd()); state.files.get(file)!.modified++;
  await expect(validatePiHistory(target(), item, signal())).rejects.toThrow();
  state.files.delete(file);
  await expect(validatePiHistory(target(), item, signal())).rejects.toThrow();
});

it('rejects file substitution between lstat and open and never scans arbitrary paths', async () => {
  session(); state.replaceOnOpen = true;
  expect(await listPiHistory(target(), true, signal())).toEqual([]);
  expect(state.reads).toBe(0);
  const opened = state.opens.length;
  await expect(validatePiHistory(target(), { id: 'C:\\unrestricted.jsonl', cwd: cwd(), title: '', updatedAt: 1, sessionId: 'untrusted' }, signal())).rejects.toThrow();
  expect(state.opens).toHaveLength(opened);
});

it('bounds directory entries and transcript reads and honors cancellation', async () => {
  for (let index = 0; index < 505; index++) session(cwd(), { modified: index });
  const items = await listPiHistory(target(), true, signal());
  expect(items).toHaveLength(500);
  expect(items[0].updatedAt).toBe(504);
  expect(state.opens).toHaveLength(500);
  const controller = new AbortController(); controller.abort();
  await expect(listPiHistory(target(), true, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(state.opens).toHaveLength(500);
  const during = new AbortController();
  vi.mocked(io.open).mockImplementationOnce(async () => { during.abort(); throw new Error('cancelled'); });
  await expect(listPiHistory(target(), false, during.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

it('returns no history for an absent store and refuses unsupported or cross-host targets', async () => {
  state.files.delete(store());
  expect(await listPiHistory(target(), true, signal())).toEqual([]);
  await expect(listPiHistory({ host: 'ssh', cwd: '/work' } as unknown as NativeTarget, true, signal())).rejects.toThrow();
  await expect(listPiHistory({ host: 'darwin', cwd: '/work' }, true, signal())).rejects.toThrow();
});

it('runs the same reader only in the captured WSL distro/user with bounded cancellable execution', async () => {
  const wsl: NativeTarget = { host: 'wsl', distro: 'Exact-Distro', user: 'chosen', cwd: '/work' };
  execFile.mockImplementation((_file, _args, options, callback) => {
    expect(options).toMatchObject({ timeout: 6000, maxBuffer: 1024 * 1024, windowsHide: true });
    callback(null, '[]', '');
  });
  expect(await listPiHistory(wsl, true, signal())).toEqual([]);
  expect(invocation).toHaveBeenCalledWith(wsl, expect.any(String), expect.any(Array));
  const script = invocation.mock.calls[0][1] as string;
  const request = JSON.parse(Buffer.from(invocation.mock.calls[0][2][0], 'base64').toString('utf8'));
  expect(request).toEqual({ cwd: '/work', allFolders: true });
  expect(script).toContain('cd -- "$1"\nshift');
  expect(script).toContain("PI_CODING_AGENT_DIR");
  expect(script).not.toContain('--mode');
  const { wslNativeInvocation } = await vi.importActual<typeof import('../../src/main/native-launch')>('../../src/main/native-launch');
  const actual = wslNativeInvocation(wsl, script, invocation.mock.calls[0][2]);
  expect(actual.args.join(' ').length).toBeLessThan(30_000);
  expect(actual.args.slice(0, 7)).toEqual(['-d', 'Exact-Distro', '-u', 'chosen', '--exec', 'sh', '-c']);
  const quotedCode = script.slice(script.indexOf(' -e ') + 4, script.lastIndexOf(' "$1"'));
  const code = quotedCode.slice(1, -1).replaceAll(`'"'"'`, "'");
  state.windows = false; state.root = '/home/chosen/.pi/agent'; state.files.clear(); directory(store()); directory(cwd());
  session(cwd(), { name: 'Synthetic Linux session' });
  let output = '';
  const remoteProcess = { platform: 'linux', versions: {}, env: {} as NodeJS.ProcessEnv, argv: ['node', Buffer.from(JSON.stringify(request)).toString('base64')],
    stdout: { write: (value: string) => { output += value; } }, stderr: { write: vi.fn() }, exitCode: 0 };
  new Function('require', 'process', code)((name: string) => name === 'fs/promises' ? io : name === 'path' ? actualPath.posix : { homedir: () => '/home/chosen' }, remoteProcess);
  await vi.waitFor(() => expect(output).not.toBe(''));
  const parsed = JSON.parse(output) as NativeHistoryItem[];
  expect(parsed[0].title).toBe('Synthetic Linux session');
  expect(parsed[0].id).toContain('/home/chosen/.pi/agent/sessions/--work--/');
  output = ''; state.root = '/profiles/chosen-pi'; state.files.clear(); directory(store()); directory(cwd());
  session(cwd(), { name: 'Synthetic override session' });
  remoteProcess.env.PI_CODING_AGENT_DIR = state.root;
  new Function('require', 'process', code)((name: string) => name === 'fs/promises' ? io : name === 'path' ? actualPath.posix : { homedir: () => '/home/chosen' }, remoteProcess);
  await vi.waitFor(() => expect(output).not.toBe(''));
  expect(JSON.parse(output)[0].id).toContain('/profiles/chosen-pi/sessions/');
});
