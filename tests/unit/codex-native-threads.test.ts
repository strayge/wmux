import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { listCodexModels, listCodexHistory, checkCodexRecent, codexThreadFolder, openCodexThread, type CodexCall } from '../../src/main/codex-native-threads';
import type { NativeTarget } from '../../src/shared/native-agent';

const ID = '01900000-0000-7000-8000-000000000001';
const FORK = '01900000-0000-7000-8000-000000000002';
const SESSION = '01900000-0000-7000-8000-000000000003';
const target: NativeTarget = { host: 'wsl', distro: 'Ubuntu', cwd: '/srv/project' };
const thread = (patch: Record<string, unknown> = {}) => ({
  id: ID, sessionId: SESSION, cwd: target.cwd, ephemeral: false, parentThreadId: null,
  historyMode: 'paginated', path: '/home/test/.codex/sessions/rollout.jsonl', status: { type: 'notLoaded' },
  updatedAt: 123, preview: 'A conversation', turns: [], ...patch,
});
const turn = (id = 'turn-1', patch: Record<string, unknown> = {}) => ({
  id, status: 'completed', itemsView: 'full', items: [{ id: `${id}-user`, type: 'userMessage', content: [] }], ...patch,
});
const response = (patch: Record<string, unknown> = {}) => ({
  thread: thread({ status: { type: 'idle' } }), cwd: target.cwd,
  model: 'configured-model', reasoningEffort: 'xhigh', approvalPolicy: 'untrusted', approvalsReviewer: 'auto_review',
  sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: ['/srv/additional'], excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  ...patch,
});
const page = (data: unknown[], nextCursor: string | null = null) => ({ data, nextCursor, backwardsCursor: null });
function fixture(overrides: Record<string, (params: Record<string, unknown>) => Record<string, unknown>> = {}) {
  const handlers: typeof overrides = {
    'thread/read': params => ({ thread: thread({ id: params.threadId }) }),
    'thread/start': () => response(), 'thread/resume': () => response(),
    'thread/fork': () => response({ thread: thread({ id: FORK, forkedFromId: ID, status: { type: 'idle' } }) }),
    'thread/turns/list': () => page([turn()]), 'thread/list': () => page([]), 'model/list': () => page([]),
    ...overrides,
  };
  const call = vi.fn<CodexCall>(async (method, params) => {
    if (!handlers[method]) throw new Error(`Unexpected method ${method}`);
    return handlers[method](params);
  });
  return { call, handlers };
}
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe('Codex 0.180.0 thread lifecycle', () => {
  it('starts without unsolicited work or replacing user CLI configuration; a path is not persistence evidence', async () => {
    const { call } = fixture();
    const opened = await openCodexThread(call, target, 'new');
    expect(call.mock.calls).toEqual([['thread/start', { cwd: target.cwd }]]);
    expect(opened).toEqual({ threadId: ID, turns: [], persisted: false, settings: {
      model: 'configured-model', effort: 'xhigh', approvalPolicy: 'untrusted', reviewer: 'auto_review',
      sandbox: JSON.stringify(response().sandbox),
    } });
    expect(opened.threadId).not.toBe(SESSION);
  });

  it('checks metadata before resuming the exact thread, never the session tree or latest', async () => {
    const { call } = fixture();
    const opened = await openCodexThread(call, target, 'resume', ID);
    expect(call.mock.calls).toEqual([
      ['thread/read', { threadId: ID, includeTurns: false }],
      ['thread/resume', { threadId: ID, excludeTurns: true }],
      ['thread/turns/list', { threadId: ID, sortDirection: 'asc', itemsView: 'full', limit: 100 }],
      ['thread/read', { threadId: ID, includeTurns: false }],
    ]);
    expect(opened).toMatchObject({ threadId: ID, persisted: true, turns: [turn()] });
  });

  it('forks into a distinct thread and loads the fork history, even if sessionId is shared', async () => {
    const { call } = fixture();
    const opened = await openCodexThread(call, target, 'fork', ID);
    expect(opened.threadId).toBe(FORK);
    expect(call).toHaveBeenCalledWith('thread/fork', { threadId: ID, excludeTurns: true });
    expect(call).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ threadId: FORK }));
    expect(call.mock.calls.some(([, params]) => 'model' in params || 'config' in params || 'sandbox' in params || 'approvalPolicy' in params || 'approvalsReviewer' in params)).toBe(false);
  });

  it.each([undefined, '', 'latest', 'session-id', '--latest', `${ID}\n`])('rejects missing or invalid IDs (%s) before RPC', async id => {
    const { call } = fixture();
    await expect(openCodexThread(call, target, 'resume', id)).rejects.toThrow('exact');
    await expect(openCodexThread(call, target, 'fork', id)).rejects.toThrow('exact');
    expect(call).not.toHaveBeenCalled();
  });

  it('does not silently create a replacement when metadata or resume fails', async () => {
    for (const method of ['thread/read', 'thread/resume']) {
      const { call } = fixture({ [method]: () => { throw new Error('not found'); } });
      await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow('not found');
      expect(call.mock.calls.some(([name]) => name === 'thread/start')).toBe(false);
    }
    const { call } = fixture();
    await expect(openCodexThread(call, target, 'new', ID)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    { id: SESSION }, { cwd: '/other/project' }, { cwd: '/srv/project/nested' },
    { status: { type: 'active', activeFlags: [] } }, { status: { type: 'systemError' } },
    { status: { type: 'unknown' } }, { ephemeral: true }, { parentThreadId: FORK },
    { attachedToThreadId: FORK }, { canAcceptDirectInput: false }, { path: null }, { historyMode: 'future' },
    { source: { subAgent: { thread_spawn: { parent_thread_id: FORK } } } },
  ])('refuses unusable or mismatched metadata before resume/fork: %j', async patch => {
    const { call } = fixture({ 'thread/read': () => ({ thread: thread(patch) }) });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow();
    expect(call.mock.calls).toHaveLength(1);
  });

  it('cannot resume an unmaterialized loaded thread just because it has a rollout path', async () => {
    const { call } = fixture({
      'thread/read': () => ({ thread: thread({ status: { type: 'idle' } }) }),
      'thread/turns/list': () => { throw new Error('not materialized yet'); },
    });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow('not materialized');
    expect(call.mock.calls.map(([method]) => method)).toEqual(['thread/read', 'thread/turns/list']);
  });

  it.each([[], [turn('active', { status: 'inProgress' })]])('refuses empty/active loaded history without joining it', async data => {
    const { call } = fixture({
      'thread/read': () => ({ thread: thread({ status: { type: 'idle' } }) }),
      'thread/turns/list': () => page(data),
    });
    await expect(openCodexThread(call, target, 'fork', ID)).rejects.toThrow();
    expect(call).toHaveBeenCalledWith('thread/turns/list', { threadId: ID, itemsView: 'notLoaded', sortDirection: 'desc', limit: 1 });
    expect(call.mock.calls).toHaveLength(2);
  });

  it.each([
    { cwd: '/substituted' },
    { thread: thread({ cwd: '/substituted' }) },
    { thread: thread({ id: SESSION }) },
    { thread: thread({ status: { type: 'active', activeFlags: [] } }) },
  ])('rejects substituted resume response: %j', async patch => {
    const { call } = fixture({ 'thread/resume': () => response(patch) });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow();
    expect(call.mock.calls).toHaveLength(2);
  });

  it.each([{ id: ID, forkedFromId: ID }, { id: FORK, forkedFromId: SESSION }])('validates fork lineage: %j', async patch => {
    const { call } = fixture({ 'thread/fork': () => response({ thread: thread(patch) }) });
    await expect(openCodexThread(call, target, 'fork', ID)).rejects.toThrow('fork identity');
  });

  it('rejects empty or newly active history instead of advertising persistence', async () => {
    for (const data of [[], [turn('active', { status: 'inProgress' })]]) {
      const { call } = fixture({ 'thread/turns/list': () => page(data) });
      await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow();
    }
    let reads = 0;
    const { call } = fixture({ 'thread/read': () => ({ thread: thread(++reads === 2 ? { status: { type: 'active', activeFlags: [] } } : {}) }) });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow('active');
  });

  it('returns only whitelisted effective settings, including granular approval policies', async () => {
    const granular = { sandbox_approval: true, rules: false, skill_approval: true, request_permissions: false, mcp_elicitations: true };
    const { call } = fixture({ 'thread/start': () => response({
      approvalPolicy: { granular: { ...granular, credentials: 'DO_NOT_EXPOSE' } },
      sandbox: { type: 'externalSandbox', networkAccess: 'restricted', credentials: 'DO_NOT_EXPOSE' },
      activePermissionProfile: { id: 'my-profile', extends: ':read-only', token: 'DO_NOT_EXPOSE' },
      config: { api_key: 'DO_NOT_EXPOSE' }, account: { token: 'DO_NOT_EXPOSE' },
      reasoningEffort: null, approvalsReviewer: 'guardian_subagent',
    }) });
    const opened = await openCodexThread(call, target, 'new');
    expect(opened.settings).toMatchObject({ approvalPolicy: JSON.stringify({ granular }), effort: undefined, reviewer: 'guardian_subagent' });
    expect(opened.settings.sandbox).toBe('{"type":"externalSandbox","networkAccess":"restricted","activePermissionProfile":{"id":"my-profile","extends":":read-only"}}');
    expect(JSON.stringify(opened)).not.toContain('DO_NOT_EXPOSE');
  });
});

describe('Codex chronological history hydration', () => {
  it('uses forward full turn pages, not response tail/cursors or deprecated embedded history', async () => {
    const { call } = fixture({
      'thread/resume': () => response({ thread: thread({ turns: [turn('tail')] }), turnsBackwardsCursor: 'tail-turn', itemsBackwardsCursor: 'tail-item' }),
      'thread/turns/list': params => params.cursor ? page([turn('second')]) : page([turn('first')], 'older-to-newer'),
    });
    const opened = await openCodexThread(call, target, 'resume', ID);
    expect(opened.turns).toEqual([turn('first'), turn('second')]);
    expect(call).toHaveBeenCalledWith('thread/turns/list', { threadId: ID, itemsView: 'full', sortDirection: 'asc', limit: 100, cursor: 'older-to-newer' });
    expect(call.mock.calls.some(([method]) => method === 'thread/items/list')).toBe(false);
  });

  it('hydrates summary/notLoaded turns using all per-turn item pages in wire order', async () => {
    const item1 = { id: 'command', type: 'commandExecution', aggregatedOutput: 'complete output', startedAtMs: 100, completedAtMs: 200 };
    const item2 = { id: 'answer', type: 'agentMessage', text: 'answer' };
    const { call } = fixture({
      'thread/turns/list': () => page([turn('first', { itemsView: 'summary', items: [{ id: 'command', type: 'commandExecution', aggregatedOutput: null }] }), turn('second', { itemsView: 'notLoaded', items: [] })]),
      'thread/items/list': params => params.turnId === 'second' ? page([])
        : params.cursor ? page([{ turnId: 'first', item: item2 }]) : page([{ turnId: 'first', item: { ...item1, startedAtMs: undefined, completedAtMs: undefined }, startedAtMs: 100, completedAtMs: 200 }], 'next-item'),
    });
    const opened = await openCodexThread(call, target, 'resume', ID);
    expect(opened.turns).toEqual([turn('first', { items: [item1, item2] }), turn('second', { items: [] })]);
    expect(call).toHaveBeenCalledWith('thread/items/list', { threadId: ID, turnId: 'first', sortDirection: 'asc', limit: 100, cursor: 'next-item' });
  });

  it('fails closed if the server cannot hydrate non-full items', async () => {
    const { call } = fixture({
      'thread/turns/list': () => page([turn('first', { itemsView: 'summary' })]),
      'thread/items/list': () => { throw new Error('thread/items/list is not supported yet'); },
    });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow('not supported');
  });

  it.each([
    { data: [turn()], nextCursor: undefined }, { data: [turn()], nextCursor: '' },
    { data: null, nextCursor: null }, page([turn('duplicate'), turn('duplicate')]),
    page([turn('bad', { itemsView: 'future' })]), page([turn('bad', { items: [{}] })]),
    page([turn('bad', { items: [{ id: 'same', type: 'agentMessage' }, { id: 'same', type: 'agentMessage' }] })]),
  ])('rejects malformed or duplicate history without returning a partial result: %j', async data => {
    const { call } = fixture({ 'thread/turns/list': () => data });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow();
  });

  it('rejects item ownership mismatches', async () => {
    const { call } = fixture({
      'thread/turns/list': () => page([turn('one', { itemsView: 'notLoaded' })]),
      'thread/items/list': () => page([{ turnId: 'another-turn', item: { id: 'item', type: 'agentMessage' } }]),
    });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow('ownership');
  });

  it('bounds cycles and endless turn pages', async () => {
    for (const cycle of [true, false]) {
      let count = 0;
      const { call } = fixture({ 'thread/turns/list': () => page([turn(`turn-${++count}`)], cycle ? 'repeated' : `cursor-${count}`) });
      await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow(cycle ? 'cursor' : 'limit');
      expect(count).toBe(cycle ? 2 : 200);
    }
  });

  it('counts inline screenshots separately from the text budget, with a combined history cap', async () => {
    const url = `data:image/png;base64,${'A'.repeat(4 * 1024 * 1024)}`;
    const images = (count: number) => fixture({ 'thread/turns/list': () => page([turn('shots', { items: [
      { id: 'shots', type: 'userMessage', content: Array(count).fill({ type: 'image', url }) },
    ] })]) });
    expect((await openCodexThread(images(10).call, target, 'resume', ID)).turns).toHaveLength(1);
    await expect(openCodexThread(images(32).call, target, 'resume', ID)).rejects.toThrow('size limit');
  });

  it('bounds item pages and oversized history', async () => {
    let count = 0;
    const { call } = fixture({
      'thread/turns/list': () => page([turn('one', { itemsView: 'summary' })]),
      'thread/items/list': () => page([{ turnId: 'one', item: { id: `item-${++count}`, type: 'agentMessage' } }], `cursor-${count}`),
    });
    await expect(openCodexThread(call, target, 'resume', ID)).rejects.toThrow('limit');
    expect(count).toBe(199);
    const huge = fixture({ 'thread/turns/list': () => page([turn('huge', { items: [{ id: 'huge', type: 'agentMessage', text: 'x'.repeat(33 * 1024 * 1024) }] })]) });
    await expect(openCodexThread(huge.call, target, 'resume', ID)).rejects.toThrow('size limit');
  });
});

describe('Codex pinned folders', () => {
  it.each(['/srv/project/..', 'relative', '~', '//srv/project', '/srv/project\n', 'C:\\work'])('refuses unsafe POSIX target %s', async cwd => {
    const { call } = fixture();
    await expect(openCodexThread(call, { ...target, cwd }, 'new')).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it('compares WSL paths case-sensitively without reading host files or translating host paths', async () => {
    const f = fixture({ 'thread/read': () => ({ thread: thread({ cwd: '/srv/Project' }) }) });
    await expect(openCodexThread(f.call, target, 'resume', ID)).rejects.toThrow('different folder');
    const g = fixture({ 'thread/start': () => response({ cwd: '/srv/project/', thread: thread({ cwd: '/srv/project/./' }) }) });
    await expect(openCodexThread(g.call, target, 'new')).resolves.toMatchObject({ threadId: ID });
  });

  it.skipIf(process.platform === 'win32')('accepts equivalent Windows drive/UNC paths but never WSL or device namespace substitution', async () => {
    for (const [cwd, actual] of [['C:\\Work\\Project', 'c:/work/project/'], ['\\\\server\\share\\Project', '//SERVER/share/project/']]) {
      const { call } = fixture({
        'thread/read': () => ({ thread: thread({ cwd: actual }) }),
        'thread/resume': () => response({ cwd: actual, thread: thread({ cwd: actual }) }),
      });
      await expect(openCodexThread(call, { host: 'windows', cwd }, 'resume', ID)).resolves.toMatchObject({ threadId: ID });
    }
    for (const cwd of ['C:relative', '\\root-relative', '/srv/project', '\\\\wsl$\\Ubuntu\\srv', '\\\\wsl.localhost\\Ubuntu\\srv', '\\\\?\\C:\\work', '\\\\.\\C:\\work']) {
      const { call } = fixture();
      await expect(openCodexThread(call, { host: 'windows', cwd }, 'new')).rejects.toThrow();
      expect(call).not.toHaveBeenCalled();
    }
  });

  it.skipIf(process.platform !== 'win32')('compares real Windows folders and junction aliases without bypassing missing-folder checks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wmux-codex-threads-test-')); roots.push(root);
    const real = join(root, 'Project'); await mkdir(real);
    const other = join(root, 'Other'); await mkdir(other);
    const alias = join(root, 'alias'); await symlink(real, alias, 'junction');
    const actual = real.toUpperCase().replaceAll('\\', '/') + '/';
    const { call } = fixture({ 'thread/start': () => response({ cwd: actual, thread: thread({ cwd: actual }) }) });
    await expect(openCodexThread(call, { host: 'windows', cwd: alias }, 'new')).resolves.toMatchObject({ threadId: ID });
    expect(call).toHaveBeenCalledWith('thread/start', { cwd: alias });
    const bad = fixture({ 'thread/start': () => response({ cwd: other, thread: thread({ cwd: other }) }) });
    await expect(openCodexThread(bad.call, { host: 'windows', cwd: real }, 'new')).rejects.toThrow('different folder');
    const missing = fixture();
    await expect(openCodexThread(missing.call, { host: 'windows', cwd: join(root, 'missing') }, 'new')).rejects.toThrow();
    expect(missing.call).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'darwin')('compares real macOS folders, including /tmp and arbitrary symlink aliases', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wmux-codex-threads-test-')); roots.push(root);
    const real = join(root, 'real'); await mkdir(real);
    const alias = join(root, 'alias'); await symlink(real, alias);
    const privatePath = real.replace(/^\/tmp\//, '/private/tmp/');
    const { call } = fixture({ 'thread/start': () => response({ cwd: privatePath, thread: thread({ cwd: privatePath }) }) });
    await expect(openCodexThread(call, { host: 'darwin', cwd: alias }, 'new')).resolves.toMatchObject({ threadId: ID });
    expect(call).toHaveBeenCalledWith('thread/start', { cwd: alias });
    const bad = fixture({ 'thread/start': () => response({ cwd: root, thread: thread({ cwd: root }) }) });
    await expect(openCodexThread(bad.call, { host: 'darwin', cwd: real }, 'new')).rejects.toThrow('different folder');
  });
});

describe('Codex empty-tab history discovery and preflight', () => {
  it('can discover other original folders without changing the app-server host or overriding thread cwd', async () => {
    const { call } = fixture({ 'thread/list': () => page([
      thread(), thread({ id: FORK, cwd: '/srv/another/./', updatedAt: 120 }),
      thread({ id: SESSION, cwd: '/srv/../escape' }), thread({ id: SESSION, cwd: 'relative' }),
    ]) });
    expect(await listCodexHistory(call, target, true)).toEqual([
      { id: ID, title: 'A conversation', cwd: '/srv/project', updatedAt: 123000 },
      { id: FORK, title: 'A conversation', cwd: '/srv/another', updatedAt: 120000 },
    ]);
    expect(call.mock.calls).toEqual([['thread/list', expect.objectContaining({ sortKey: 'updated_at', sortDirection: 'desc' })]]);
    expect((await listCodexHistory(call, target, false)).map(item => item.id)).toEqual([ID]);
  });

  it('bounds search/show-more metadata to 500 choices and ten pages', async () => {
    const { call } = fixture({ 'thread/list': params => {
      const pageIndex = Number(params.cursor ?? 0);
      return page(Array.from({ length: 100 }, (_, i) => thread({ id: `01900000-0000-7000-8000-${String(pageIndex * 100 + i).padStart(12, '0')}` })), String(pageIndex + 1));
    } });
    expect(await listCodexHistory(call, target, true)).toHaveLength(500);
    expect(call).toHaveBeenCalledTimes(5);
    const empty = fixture({ 'thread/list': params => page([thread({ parentThreadId: FORK })], `${params.cursor ?? ''}next`) });
    expect(await listCodexHistory(empty.call, target, true)).toEqual([]);
    expect(empty.call).toHaveBeenCalledTimes(10);
  });

  it('checks exact identity, original folder and a completed recorded turn before any acquisition', async () => {
    const { call } = fixture();
    await checkCodexRecent(call, target, ID, 123000);
    expect(call.mock.calls).toEqual([
      ['thread/read', { threadId: ID, includeTurns: false }],
      ['thread/turns/list', { threadId: ID, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 }],
      ['thread/read', { threadId: ID, includeTurns: false }],
    ]);
  });

  it('does not trust a not-loaded path alone when the selected thread is empty or active', async () => {
    for (const data of [[], [turn('active', { status: 'inProgress' })]]) {
      const { call } = fixture({ 'thread/turns/list': () => page(data) });
      await expect(checkCodexRecent(call, target, ID, 123000)).rejects.toThrow(/recorded turns|active/);
      expect(call.mock.calls.some(([method]) => method === 'thread/resume')).toBe(false);
    }
  });

  it('refuses a thread moved to another folder while the preflight request is pending', async () => {
    let reads = 0;
    const { call } = fixture({ 'thread/read': () => ({ thread: thread(++reads === 2 ? { cwd: '/different' } : {}) }) });
    await expect(checkCodexRecent(call, target, ID, 123000)).rejects.toThrow(/different folder/);
  });

  it.each([1, 2])('rejects updated metadata in preflight read %s without acquiring the thread', async changedRead => {
    let reads = 0;
    const { call } = fixture({ 'thread/read': () => ({ thread: thread({ updatedAt: ++reads === changedRead ? 124 : 123 }) }) });
    await expect(checkCodexRecent(call, target, ID, 123000)).rejects.toThrow(/changed since listing/);
    expect(call.mock.calls).toHaveLength(changedRead === 1 ? 1 : 3);
  });

  it('accepts a rounded Windows thread/read timestamp only when recency still matches the listing', async () => {
    const { call } = fixture({ 'thread/read': () => ({ thread: thread({ updatedAt: 124, recencyAt: 123 }) }) });
    await expect(checkCodexRecent(call, target, ID, 123000)).resolves.toBe(124000);
    await expect(checkCodexRecent(call, target, ID, 122000)).rejects.toThrow(/changed since listing/);
  });

  it('pins listed metadata and canonical cwd again on the acquiring app-server read', async () => {
    const { call } = fixture({ 'thread/read': () => ({ thread: thread({ updatedAt: 124 }) }) });
    await expect(openCodexThread(call, target, 'resume', ID, { cwd: target.cwd, updatedAt: 123000 })).rejects.toThrow(/changed since listing/);
    expect(call.mock.calls).toHaveLength(1);
    call.mockClear();
    await expect(openCodexThread(call, target, 'resume', ID, { cwd: '/old-folder', updatedAt: 124000 })).rejects.toThrow(/folder changed/);
    expect(call).not.toHaveBeenCalled();
  });

  it('returns a stable nonblank title from name, preview or the fallback', async () => {
    const { call } = fixture({ 'thread/list': () => page([
      thread({ name: '  Named  ' }), thread({ id: FORK, name: '   ', preview: '  Preview  ' }),
      thread({ id: SESSION, name: '  ', preview: '\n\t' }),
    ]) });
    expect((await listCodexHistory(call, target)).map(item => item.title)).toEqual(['Named', 'Preview', 'Untitled thread']);
  });

  it('keeps canonical filesystem roots absolute', async () => {
    expect(await codexThreadFolder(target, '/')).toBe('/');
    if (process.platform !== 'win32') expect(await codexThreadFolder({ host: 'windows', cwd: 'C:\\' }, 'C:\\')).toBe('c:\\');
  });
});

describe('Codex recent history and model pickers', () => {
  it('lists recent same-folder main threads only, paginating and deduplicating by thread.id', async () => {
    const { call } = fixture({ 'thread/list': params => params.cursor ? page([thread(), thread({ id: FORK, name: 'Named fork', updatedAt: 120 })]) : page([
      thread(), thread({ id: FORK, cwd: '/other' }), thread({ id: FORK, ephemeral: true }),
      thread({ id: FORK, parentThreadId: ID }), thread({ id: FORK, path: null }),
      thread({ id: FORK, status: { type: 'active', activeFlags: [] } }), thread({ id: FORK, status: { type: 'systemError' } }),
      thread({ id: FORK, canAcceptDirectInput: false }), thread({ id: FORK, updatedAt: NaN }),
    ], 'next') });
    expect(await listCodexHistory(call, target, false)).toEqual([
      { id: ID, title: 'A conversation', cwd: target.cwd, updatedAt: 123000 },
      { id: FORK, title: 'Named fork', cwd: target.cwd, updatedAt: 120000 },
    ]);
    expect(call).toHaveBeenNthCalledWith(1, 'thread/list', { archived: false, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], limit: 100 });
    expect(call.mock.calls.every(([method]) => method === 'thread/list')).toBe(true);
  });

  it('omits loaded-but-unmaterialized or active threads from the picker', async () => {
    const { call } = fixture({
      'thread/list': () => page([thread({ status: { type: 'idle' } })]),
      'thread/turns/list': () => { throw new Error('not materialized'); },
    });
    expect(await listCodexHistory(call, target, false)).toEqual([]);
    expect(call.mock.calls).toHaveLength(2);
  });

  it('limits the recent scan rather than rejecting when other folders have more history', async () => {
    let scanned = 0;
    const { call } = fixture({ 'thread/list': () => page([thread({ cwd: '/elsewhere' })], `next-${++scanned}`) });
    expect(await listCodexHistory(call, target, false)).toEqual([]);
    expect(scanned).toBe(10);
  });

  it.each([false, true])('preserves folder scope and deduplication across metadata pages (all folders: %s)', async allFolders => {
    const { call } = fixture({ 'thread/list': params => params.cursor
      ? page([thread({ id: FORK }), thread()])
      : page([thread({ id: FORK, cwd: '/elsewhere' }), thread()], 'next') });
    expect(await listCodexHistory(call, target, allFolders)).toEqual(allFolders ? [
      { id: FORK, title: 'A conversation', cwd: '/elsewhere', updatedAt: 123000 },
      { id: ID, title: 'A conversation', cwd: target.cwd, updatedAt: 123000 },
    ] : [
      { id: ID, title: 'A conversation', cwd: target.cwd, updatedAt: 123000 },
      { id: FORK, title: 'A conversation', cwd: target.cwd, updatedAt: 123000 },
    ]);
    expect(call.mock.calls).toEqual([
      ['thread/list', { archived: false, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], limit: 100 }],
      ['thread/list', { archived: false, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], limit: 100, cursor: 'next' }],
    ]);
  });

  it('pages provider-configured visible models with sendable model identifiers and deduplicated efforts', async () => {
    const model = { id: 'catalog-id', model: 'sendable-model', displayName: 'Model Name', hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'high' };
    const { call } = fixture({ 'model/list': params => params.cursor ? page([
      { ...model, model: 'other', displayName: '', defaultReasoningEffort: 'invalid' },
      { ...model, model: 'hidden', hidden: true }, { id: 'bad' },
    ]) : page([model], 'next-model') });
    expect(await listCodexModels(call)).toEqual([
      { id: 'sendable-model', name: 'Model Name', efforts: ['high', 'xhigh'], defaultEffort: 'high' },
      { id: 'other', name: 'other', efforts: ['high', 'xhigh'] },
    ]);
    expect(call.mock.calls).toEqual([
      ['model/list', { includeHidden: false, limit: 100 }], ['model/list', { includeHidden: false, limit: 100, cursor: 'next-model' }],
    ]);
  });
});
