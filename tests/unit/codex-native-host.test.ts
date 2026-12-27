import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CodexNativeHost } from '../../src/main/codex-native-host';
import { NativeJsonl, NativeRpcRejection, promptScreenshots } from '../../src/main/native-host';
import type { CodexBatch } from '../../src/shared/codex-native-state';
import { MAX_BTW_CHARS, type NativeTarget } from '../../src/shared/native-agent';
import { nativeModelKey, type NativeModelPreferences } from '../../src/shared/native-model-preferences';

// Real 1x1/2x2 files encoded offline with ImageMagick; WebP covers lossy, lossless, extended and animated containers.
const tinyImages = [
  { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
  { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z' },
  { mimeType: 'image/gif', data: 'R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==' },
  { mimeType: 'image/webp', data: 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=' },
  { mimeType: 'image/webp', data: 'UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA' },
  { mimeType: 'image/webp', data: 'UklGRlwAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAA/wAAAABWUDggMAAAANABAJ0BKgIAAgACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAA==' },
  { mimeType: 'image/webp', data: 'UklGRsAAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GSAAAAAAAAAAAAAEAAAEAAGQAAAJWUDggMAAAANABAJ0BKgIAAgACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAEFOTUZEAAAAAAAAAAAAAQAAAQAAZAAAAFZQOCAsAAAAlAEAnQEqAgACAAAANCWgAnS6AAOYAP75k2//kB//kB//kB//ID/iF3sgMAA=' },
];
const owner = { windowId: 'win-test', webContentsId: 1 };
const folder = mkdtempSync(join(tmpdir(), 'wmux-codex-native-host-'));
const target = { host: 'windows' as const, cwd: process.platform === 'win32' ? folder : 'C:\\work' };
const otherFolder = process.platform === 'win32' ? join(folder, 'other') : 'C:\\elsewhere';
mkdirSync(join(folder, 'other'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const threadId = '01900000-0000-7000-8000-000000abc001';
const otherThread = '01900000-0000-7000-8000-000000abc002';
const forkId = '01900000-0000-7000-8000-000000000003';
const turnId = '01900000-0000-7000-8000-000000000011';
const nextTurn = '01900000-0000-7000-8000-000000000012';
type Json = Record<string, any>;
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

// Wire fixtures follow the generated Codex 0.180.0 schema/v2, not Pi RPC shapes.
const turn = (id = turnId, status = 'inProgress', items: Json[] = []) => ({
  id, clientTurnId: null, rootTurnId: null, items, itemsView: 'full', status, error: null,
  startedAt: 1, completedAt: status === 'inProgress' ? null : 2, durationMs: status === 'inProgress' ? null : 1000,
});
const thread = (id = threadId, patch: Json = {}) => ({
  id, sessionId: id, forkedFromId: null, parentThreadId: null, preview: 'Fixture conversation', ephemeral: false,
  section: null, sectionEnteredAt: null, projectId: null, historyMode: 'paginated', modelProvider: 'openai',
  model: 'fixture-model', reasoningEffort: 'medium', createdAt: 1, updatedAt: 2, recencyAt: null,
  status: { type: 'notLoaded' }, path: `C:\\fixtures\\${id}.jsonl`, cwd: target.cwd, cliVersion: '0.180.0',
  originator: 'wmux', source: 'appServer', threadSource: null, agentNickname: null, agentRole: null,
  gitInfo: null, name: null, turns: [], ...patch,
});
const opened = (value = thread()) => ({
  thread: value, model: 'fixture-model', modelProvider: 'openai', serviceTier: null, disabledPluginIds: [],
  cwd: target.cwd, instructionSources: [], approvalPolicy: 'on-request', approvalsReviewer: 'user',
  sandbox: { type: 'workspaceWrite', writableRoots: [target.cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  reasoningEffort: 'medium',
});
const command = (patch: Json = {}) => ({
  kind: 'command', threadId, turnId, itemId: 'command-1', startedAtMs: 1000, approvalId: null,
  environmentId: null, reason: null, networkApprovalContext: null, command: 'printf fixture', cwd: target.cwd,
  commandActions: [{ type: 'unknown', command: 'printf fixture' }], proposedExecpolicyAmendment: null,
  proposedNetworkPolicyAmendments: null, ...patch,
});
const questions = () => ({
  threadId, turnId, itemId: 'questions-1', isBlocking: true, autoResolutionMs: null,
  questions: [
    { id: 'choice', header: 'Direction', question: 'Choose a direction', isOther: false, isSecret: false,
      options: [{ label: 'North', description: 'First option' }, { label: 'South', description: 'Second option' }] },
    { id: 'secret', header: 'Value', question: 'Enter a value', isOther: false, isSecret: true, options: null },
  ],
});
const model = (patch: Json = {}) => ({
  id: 'catalog-id', model: 'fixture-model', upgrade: null, upgradeInfo: null, availabilityNux: null,
  displayName: 'Fixture model', description: 'Offline fixture', modelSpecialty: null, hidden: false,
  supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }, { reasoningEffort: 'medium', description: 'Medium' }],
  defaultReasoningEffort: 'medium', inputModalities: ['text'], supportsPersonality: false, multiAgentVersion: null,
  additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, availableAccessPrograms: null, isDefault: true, ...patch,
});

function fakeChild() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams & { stdout: PassThrough; stderr: PassThrough };
  Object.assign(child, { pid: 123, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough() });
  const sent: Json[] = [];
  const handlers = new Map<string, (request: Json) => Json | undefined>();
  const record = (value: Json) => child.stdout.write(JSON.stringify(value) + '\n');
  const reply = (request: Json, result: Json) => record({ id: request.id, result });
  const defaults = (request: Json): Json => {
    switch (request.method) {
      case 'initialize': return { userAgent: 'codex/0.180.0', codexHome: 'C:\\fixtures\\codex-home', platformFamily: 'windows', platformOs: 'windows' };
      case 'thread/start': return opened();
      case 'thread/read': return { thread: thread(request.params.threadId) };
      case 'thread/resume': return opened(thread(request.params.threadId));
      case 'thread/fork': return opened(thread(forkId, { forkedFromId: request.params.threadId }));
      case 'thread/turns/list': return { data: [turn(turnId, 'completed', [{ type: 'userMessage', id: 'history-user', clientId: null,
        content: [{ type: 'text', text: 'Recorded fixture', text_elements: [] }] }])], nextCursor: null };
      case 'turn/start': return { turn: turn() };
      case 'turn/steer': return { turnId: request.params.expectedTurnId };
      case 'model/list': return { data: [model()], nextCursor: null };
      case 'thread/list': return { data: [thread(otherThread)], nextCursor: null };
      case 'account/rateLimits/read': return { ordinaryUsageAllowed: null,
        rateLimits: { limitId: 'codex', limitName: 'Codex', normalModelSlug: null, primary: null, secondary: null,
          credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null },
        rateLimitsByLimitId: null, rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null };
      default: return {};
    }
  };
  let held: ((error?: Error | null) => void) | undefined;
  let holdMethod: string | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.stdout.end(); child.stderr.end();
    Object.assign(child, { exitCode: 0 }); child.emit('close', 0);
  };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    const request = JSON.parse(bytes.toString()); sent.push(request);
    if (request.method && Object.hasOwn(request, 'id')) {
      const result = handlers.has(request.method) ? handlers.get(request.method)!(request) : defaults(request);
      if (result !== undefined) reply(request, result);
    }
    if (holdMethod !== undefined && request.method === holdMethod) { holdMethod = undefined; held = done; }
    else done();
  } });
  child.stdin.on('finish', close);
  return { child, sent, handlers, record, reply, close, holdWrite: (method: string) => { holdMethod = method; },
    releaseWrite: () => { const pending = held; held = undefined; pending?.(); },
    request: (method: string) => sent.filter(value => value.method === method).at(-1)!,
  };
}
const hosts: CodexNativeHost[] = [];
function fixture(preferences?: NativeModelPreferences) {
  const children: ReturnType<typeof fakeChild>[] = [];
  const prepare = vi.fn<(child: ReturnType<typeof fakeChild>, index: number) => void>();
  const invocation = vi.fn(async (_target: NativeTarget) => ({ file: 'C:\\codex.exe', args: ['app-server'], cwd: target.cwd, env: {} }));
  const spawn = vi.fn(() => {
    const child = fakeChild(); prepare(child, children.length); children.push(child); return child.child;
  });
  const force = vi.fn(async (child: ChildProcessWithoutNullStreams, _target: NativeTarget, _root?: unknown) => {
    children.find(value => value.child === child)!.close();
  });
  const resolveTarget = vi.fn(async () => target as NativeTarget);
  const ledger = { add: vi.fn(), remove: vi.fn() };
  const publish = vi.fn<(_owner: unknown, batch: CodexBatch) => void>();
  const report = vi.fn(), modelPreferences = vi.fn(() => preferences!), recordModel = vi.fn(), notify = vi.fn();
  const terminalSessions = vi.fn((): string[] => []);
  const host = new CodexNativeHost({ invocation, spawn, force, resolveTarget, ledger, publish, report, recordModel, terminalSessions, notify,
    ...(preferences ? { modelPreferences } : {}), requestMs: 300 });
  hosts.push(host);
  const snapshot = () => host.attach('s', owner);
  const start = () => host.start('s', owner, target, async () => {});
  const active = () => { children.at(-1)!.record({ method: 'turn/started', params: { threadId, turn: turn() } }); };
  return { host, children, get child() { return children.at(-1)!; }, prepare, invocation, spawn, force, resolveTarget, ledger, publish, report, modelPreferences, recordModel, terminalSessions, notify, start, snapshot, active };
}
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.stopAll()));
});
const waitForRequest = async (child: ReturnType<typeof fakeChild>, method: string) => {
  await vi.waitFor(() => expect(child.request(method)).toBeDefined(), { interval: 1 });
  return child.request(method);
};

describe('Native Codex BTW', () => {
  const setup = async () => {
    const f = fixture(), { generation } = await f.start();
    const context = { generation, conversation: threadId };
    f.child.handlers.set('thread/fork', () => opened(thread(forkId, { forkedFromId: threadId, ephemeral: true })));
    f.child.handlers.set('turn/start', request => ({ turn: turn(request.params.threadId === forkId ? nextTurn : turnId) }));
    const ask = (text = 'Side question') => {
      const btw = f.snapshot().projection.btw;
      return f.host.btw('s', owner, context, { op: 'ask', id: btw?.id, run: btw?.run, text }, async () => { throw Error('Must not authorize'); });
    };
    const route = () => { const { id, run } = f.snapshot().projection.btw!; return { id, run }; };
    const notify = (method: string, params: Json = {}) => f.child.record({ method, params: { threadId: forkId, turnId: nextTurn, ...params } });
    return { ...f, ask, route, side: notify, context };
  };

  it('streams concurrently and keeps main activity, approvals, notifications and metadata independent', async () => {
    const f = await setup();
    f.active();
    const main = f.snapshot().projection;
    const reportCount = f.report.mock.calls.length;
    await f.ask();
    expect(f.child.request('thread/fork').params).toEqual({ threadId, experimentalPredictionMode: true,
      ephemeral: true, excludeTurns: true, config: { thread_unload_delay_secs: 0 } });
    expect(f.child.request('turn/start').params).toEqual({ threadId: forkId, model: 'fixture-model', effort: 'medium',
      input: [{ type: 'text', text: expect.stringContaining('Stay read-only'), text_elements: [] }] });
    f.side('item/agentMessage/delta', { itemId: 'side-answer', delta: 'Side reply' });
    f.side('item/completed', { item: { type: 'agentMessage', id: 'side-answer', text: 'Side reply' } });
    f.side('turn/completed', { turn: turn(nextTurn, 'completed') });
    const p = f.snapshot().projection;
    expect(p.btw).toMatchObject({ busy: false, messages: [{ role: 'user', text: 'Side question' }, { role: 'assistant', text: 'Side reply' }] });
    expect({ ...p, btw: undefined }).toEqual({ ...main, btw: undefined });
    expect(f.snapshot().sessionId).toBeNull();
    expect(f.report).toHaveBeenCalledTimes(reportCount);
    expect(f.notify).not.toHaveBeenCalled();
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    f.child.handlers.set('turn/start', () => ({ turn: turn('side-followup') }));
    await f.ask('Follow-up after main finished');
    expect(f.child.sent.filter(record => record.method === 'thread/fork')).toHaveLength(1);
    expect(f.snapshot().projection.btw?.messages).toHaveLength(4);
    expect(f.snapshot().projection.turnId).toBeUndefined();
    f.side('item/agentMessage/delta', { itemId: 'stale', delta: 'Old run' });
    expect(f.snapshot().projection.btw?.messages.at(-1)?.text).toBe('');
    expect(f.child.request('turn/start').params.input[0].text).toContain('Follow-up after main finished');
  });

  it.each([
    { id: threadId }, { id: 'invalid' }, { forkedFromId: otherThread }, { ephemeral: false }, { cwd: otherFolder },
  ])('refuses an unverified ephemeral fork without starting a turn: %j', async patch => {
    const f = await setup();
    f.child.handlers.set('thread/fork', () => opened(thread(forkId, { forkedFromId: threadId, ephemeral: true, ...patch })));
    await expect(f.ask()).rejects.toThrow();
    expect(f.child.request('turn/start')).toBeUndefined();
    expect(f.snapshot().projection.btw).toMatchObject({ busy: false, error: expect.any(String) });
    expect(f.snapshot().projection.threadId).toBe(threadId);
    expect(f.snapshot().projection.subagents).toEqual([]);
  });

  it('denies side approvals locally and preserves already streamed text without blocking the main turn', async () => {
    const f = await setup(); f.active(); await f.ask();
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'Completed portion' });
    f.child.record({ id: 501, method: 'item/commandExecution/requestApproval', params: command({ threadId: forkId, turnId: nextTurn }) });
    await vi.waitFor(() => expect(f.child.sent.find(record => record.id === 501)).toEqual({ id: 501, result: { decision: 'decline' } }));
    expect(f.snapshot().projection.btw).toMatchObject({ busy: false, error: expect.stringContaining('denied') });
    expect(f.snapshot().projection.btw?.messages.at(-1)?.text).toBe('Completed portion');
    expect(f.snapshot().projection.requests).toEqual([]);
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.snapshot().projection.notice).toBeUndefined();
    expect(f.child.request('turn/interrupt').params).toEqual({ threadId: forkId, turnId: nextTurn });
    expect(f.notify).not.toHaveBeenCalled();
    await expect(f.ask('Try again')).rejects.toThrow('Discard');
  });

  it('stops only the side turn, retains its fork for followups and rejects stale run routes and Move', async () => {
    const f = await setup(); f.active(); await f.ask(); const first = f.route();
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'Partial' });
    await f.host.btw('s', owner, f.context, { op: 'stop', ...first }, async () => {});
    expect(f.child.request('turn/interrupt').params).toEqual({ threadId: forkId, turnId: nextTurn });
    expect(f.child.request('thread/unsubscribe')).toBeUndefined();
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.snapshot().projection.btw?.messages.at(-1)?.text).toBe('Partial');
    await expect(f.ask()).rejects.toThrow('stopping');
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: ' ignored' });
    f.side('turn/completed', { turn: turn(nextTurn, 'interrupted') });
    f.child.handlers.set('turn/start', () => ({ turn: turn('followup') }));
    await f.ask('Follow-up');
    expect(f.child.sent.filter(record => record.method === 'thread/fork')).toHaveLength(1);
    await expect(f.host.btw('s', owner, f.context, { op: 'stop', ...first }, async () => {})).rejects.toThrow('Stale');
    await expect(f.host.btw('s', owner, f.context, { op: 'move', ...f.route(), destination: 'other' }, async () => {})).rejects.toThrow();
  });

  it('discards active replies and quarantines late turn, request and metadata notifications', async () => {
    const f = await setup(); await f.ask();
    await f.host.btw('s', owner, f.context, { op: 'discard', ...f.route() }, async () => {});
    expect(f.child.request('thread/unsubscribe').params).toEqual({ threadId: forkId });
    f.side('turn/started', { turn: turn('late-side-turn') });
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'Late' });
    f.side('turn/completed', { turn: turn('late-side-turn', 'completed') });
    f.child.record({ id: 502, method: 'unsupported/request', params: { threadId: forkId, turnId: nextTurn } });
    await vi.waitFor(() => expect(f.child.sent.find(record => record.id === 502)?.error).toBeDefined());
    expect(f.snapshot().projection).toMatchObject({ threadId, entries: [], requests: [], subagents: [] });
    expect(f.snapshot().projection.btw).toBeUndefined();
    expect(f.snapshot().projection.turnId).toBeUndefined();
    expect(f.snapshot().projection.notice).toBeUndefined();
    expect(f.snapshot().sessionId).toBeNull();
  });

  it('bounds streamed output, keeps the accepted prefix and never aborts the main run', async () => {
    const f = await setup(); f.active(); await f.ask();
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'x'.repeat(MAX_BTW_CHARS + 100) });
    const btw = f.snapshot().projection.btw!;
    expect(btw.busy).toBe(false);
    expect(btw.error).toContain('limit');
    expect(btw.messages.reduce((n, message) => n + message.text.length, 0)).toBe(MAX_BTW_CHARS);
    expect(f.snapshot().projection.turnId).toBe(turnId);
    await vi.waitFor(() => expect(f.child.request('turn/interrupt').params).toEqual({ threadId: forkId, turnId: nextTurn }));
  });

  it('does not answer or claim a side request colliding with an outstanding main approval', async () => {
    const f = await setup(); f.active(); await f.ask();
    f.child.record({ id: 501, method: 'item/commandExecution/requestApproval', params: command() });
    const main = f.snapshot().projection.requests[0];
    f.child.record({ id: 501, method: 'item/commandExecution/requestApproval', params: command({ threadId: forkId, turnId: nextTurn }) });
    f.child.record({ id: 502, method: 'item/commandExecution/requestApproval', params: command({ threadId: forkId, turnId: 'stale-side-turn' }) });
    await vi.waitFor(() => expect(f.child.sent.find(record => record.id === 502)?.result).toEqual({ decision: 'decline' }));
    expect(f.child.sent.filter(record => record.id === 501)).toEqual([]);
    expect(f.snapshot().projection.requests).toEqual([main]);
    expect(f.snapshot().projection.btw?.busy).toBe(true);
    expect(f.snapshot().phase).toBe('live');
    await f.host.respond('s', owner, f.context.generation, main.token, { decision: 'decline' });
    expect(f.child.sent.filter(record => record.id === 501)).toEqual([{ id: 501, result: { decision: 'decline' } }]);
  });

  it.each(['metadata', 'spawn'])('quarantines side descendants from normal child capabilities via %s', async correlation => {
    const f = await setup(); f.active(); await f.ask();
    const childTurn = 'side-descendant-turn';
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(childTurn) } });
    const runtime = (f.host as any).records.get('s');
    const oldToken = runtime.children.get(otherThread).token;
    if (correlation === 'metadata') {
      f.child.record({ method: 'thread/started', params: { thread: thread(otherThread, { parentThreadId: forkId }) } });
    } else {
      f.side('item/completed', { item: { type: 'collabAgentToolCall', id: 'side-spawn', senderThreadId: forkId,
        tool: 'spawnAgent', status: 'completed', receiverThreadIds: [otherThread] } });
    }
    expect(runtime.children.has(otherThread)).toBe(false);
    await expect(f.host.inspectChild('s', owner, { ...f.context, turnId }, oldToken)).rejects.toThrow('Stale Codex child');
    f.child.record({ id: 503, method: 'item/commandExecution/requestApproval', params: command({ threadId: otherThread, turnId: childTurn }) });
    await vi.waitFor(() => expect(f.child.sent.find(record => record.id === 503)?.result).toEqual({ decision: 'decline' }));
    expect(f.snapshot().projection.requests).toEqual([]);
    expect(f.snapshot().projection.subagents).toEqual([]);
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.snapshot().projection.btw?.error).toContain('denied');
    expect(f.child.sent.filter(record => record.method === 'turn/interrupt').map(record => record.params.threadId)).toContain(otherThread);
  });

  it('tracks nested side descendants and includes them in side-only Stop and discard', async () => {
    const f = await setup(); f.active(); await f.ask();
    const nested = '01900000-0000-7000-8000-000000abc099';
    f.side('item/completed', { item: { type: 'collabAgentToolCall', id: 'side-spawn', senderThreadId: forkId,
      tool: 'spawnAgent', receiverThreadIds: [otherThread] } });
    f.child.record({ method: 'thread/started', params: { thread: thread(nested, { source: { subAgent: { thread_spawn: { parent_thread_id: otherThread } } } }) } });
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn('child-turn') } });
    f.child.record({ method: 'turn/started', params: { threadId: nested, turn: turn('nested-turn') } });
    await f.host.btw('s', owner, f.context, { op: 'stop', ...f.route() }, async () => {});
    expect(f.child.sent.filter(record => record.method === 'turn/interrupt').map(record => record.params.threadId).sort())
      .toEqual([forkId, otherThread, nested].sort());
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.snapshot().projection.subagents).toEqual([]);
    await f.host.btw('s', owner, f.context, { op: 'discard', ...f.route() }, async () => {});
    expect(f.child.sent.filter(record => record.method === 'thread/unsubscribe').map(record => record.params.threadId).sort())
      .toEqual([forkId, otherThread, nested].sort());
  });

  it('never claims main children mentioned by a side send, wait or conflicting spawn', async () => {
    const f = await setup(); f.active();
    f.child.record({ method: 'item/completed', params: { threadId, turnId, item: { type: 'collabAgentToolCall', id: 'main-spawn',
      senderThreadId: threadId, tool: 'spawnAgent', status: 'completed', receiverThreadIds: [otherThread] } } });
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn('main-child-turn') } });
    const token = f.snapshot().projection.subagents[0].token!;
    await f.ask();
    for (const tool of ['sendInput', 'wait', 'spawnAgent']) f.side('item/completed', { item: { type: 'collabAgentToolCall',
      id: `side-${tool}`, senderThreadId: forkId, tool, status: 'completed', receiverThreadIds: [otherThread] } });
    expect(f.snapshot().projection.subagents[0].token).toBe(token);
    await expect(f.host.inspectChild('s', owner, { ...f.context, turnId }, token)).resolves.toEqual([]);
    await f.host.btw('s', owner, f.context, { op: 'stop', ...f.route() }, async () => {});
    expect(f.child.sent.filter(record => record.method === 'turn/interrupt').map(record => record.params.threadId)).toEqual([forkId]);
  });

  it('bounds abandoned forks and cleanup without blocking or stopping the main run', async () => {
    const f = await setup(); f.active();
    f.child.handlers.set('thread/fork', () => undefined);
    const asking = f.ask();
    const fork = await waitForRequest(f.child, 'thread/fork');
    await f.host.btw('s', owner, f.context, { op: 'discard', ...f.route() }, async () => {});
    await expect(f.ask('New question')).rejects.toThrow('opening');
    expect(f.child.sent.filter(record => record.method === 'thread/fork')).toHaveLength(1);
    f.child.handlers.set('thread/unsubscribe', () => undefined);
    f.child.reply(fork, opened(thread(forkId, { forkedFromId: threadId, ephemeral: true })));
    await asking;
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.child.request('turn/start')).toBeUndefined();
  });

  it('handles synchronous side notifications before fork/turn acknowledgements without creating a child', async () => {
    const f = await setup(); f.active();
    f.child.handlers.set('thread/fork', () => {
      const value = thread(forkId, { forkedFromId: threadId, ephemeral: true });
      f.child.record({ method: 'thread/started', params: { thread: value } });
      return opened(value);
    });
    f.child.handlers.set('turn/start', () => {
      f.side('turn/started', { turn: turn(nextTurn) });
      f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'Fast reply' });
      f.side('turn/completed', { turn: turn(nextTurn, 'completed') });
      return { turn: turn(nextTurn) };
    });
    await f.ask();
    expect(f.snapshot().projection.btw).toMatchObject({ busy: false });
    expect(f.snapshot().projection.btw?.messages.at(-1)?.text).toBe('Fast reply');
    expect(f.snapshot().projection.subagents).toEqual([]);
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.child.request('turn/interrupt')).toBeUndefined();
  });

  it('unsubscribes a late verified fork after discard without ever starting it', async () => {
    const f = await setup();
    f.child.handlers.set('thread/fork', () => undefined);
    const asking = f.ask();
    const fork = await waitForRequest(f.child, 'thread/fork');
    await f.host.btw('s', owner, f.context, { op: 'discard', ...f.route() }, async () => {});
    f.child.reply(fork, opened(thread(forkId, { forkedFromId: threadId, ephemeral: true })));
    await asking;
    expect(f.child.request('turn/start')).toBeUndefined();
    expect(f.child.request('thread/unsubscribe').params).toEqual({ threadId: forkId });
    f.side('turn/started', { turn: turn(nextTurn) });
    expect(f.snapshot().projection.subagents).toEqual([]);
    expect(f.snapshot().projection.btw).toBeUndefined();
  });

  it('quarantines and unloads a fork announced after its request timed out', async () => {
    const f = await setup(); f.active();
    f.child.handlers.set('thread/fork', () => undefined);
    await expect(f.ask()).rejects.toThrow('deadline');
    f.child.record({ method: 'thread/started', params: { thread: thread(forkId, { forkedFromId: threadId, ephemeral: true }) } });
    await vi.waitFor(() => expect(f.child.request('thread/unsubscribe').params).toEqual({ threadId: forkId }));
    f.side('turn/started', { turn: turn(nextTurn) });
    await vi.waitFor(() => expect(f.child.request('turn/interrupt').params).toEqual({ threadId: forkId, turnId: nextTurn }));
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.snapshot().projection.subagents).toEqual([]);
    expect(f.snapshot().projection.btw?.busy).toBe(false);
  });

  it('interrupts only the late side turn when Stop precedes its acknowledgement', async () => {
    const f = await setup(); f.active();
    f.child.handlers.set('turn/start', () => undefined);
    const asking = f.ask();
    const starting = await waitForRequest(f.child, 'turn/start');
    await f.host.btw('s', owner, f.context, { op: 'stop', ...f.route() }, async () => {});
    f.child.reply(starting, { turn: turn(nextTurn) });
    await asking;
    expect(f.child.request('turn/interrupt').params).toEqual({ threadId: forkId, turnId: nextTurn });
    expect(f.snapshot().projection.turnId).toBe(turnId);
    expect(f.snapshot().projection.btw?.busy).toBe(false);
    expect(f.child.request('thread/unsubscribe')).toBeUndefined();
  });

  it('tears down side work on a real parent switch and fences old context', async () => {
    const f = await setup(); await f.ask();
    await f.host.switchThread('s', owner, f.context.generation, 'new', undefined, async () => {});
    expect(f.child.request('turn/interrupt').params).toEqual({ threadId: forkId, turnId: nextTurn });
    expect(f.snapshot().projection.btw).toBeUndefined();
    await expect(f.ask()).rejects.toThrow('Stale');
  });

  it('finishes a crashed side reply without erasing its completed text', async () => {
    const f = await setup(); await f.ask();
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'Retained answer' });
    f.child.close();
    expect(f.snapshot().projection.btw).toMatchObject({ busy: false, error: 'Codex session ended' });
    expect(f.snapshot().projection.btw?.messages.at(-1)?.text).toBe('Retained answer');
  });

  it('lets Codex finish its own recoverable retries', async () => {
    const f = await setup(); await f.ask();
    f.side('error', { willRetry: true, error: { message: 'Reconnecting' } });
    expect(f.snapshot().projection.btw?.busy).toBe(true);
    expect(f.child.sent.some(r => r.method === 'turn/interrupt')).toBe(false);
    f.side('turn/completed', { turn: turn(nextTurn, 'completed') });
    expect(f.snapshot().projection.btw?.error).toBeUndefined();
    expect(f.snapshot().projection.btw?.busy).toBe(false);
  });

  it('preserves partial output on a provider failure and rejects ambiguous retries', async () => {
    const f = await setup(); await f.ask();
    f.side('item/agentMessage/delta', { itemId: 'answer', delta: 'Useful prefix' });
    f.side('error', { error: { message: 'Side provider failed' } });
    expect(f.snapshot().projection.btw).toMatchObject({ busy: false, error: 'Side provider failed' });
    expect(f.snapshot().projection.btw?.messages.at(-1)?.text).toBe('Useful prefix');
    expect(f.snapshot().projection.notice).toBeUndefined();
    await expect(f.ask()).rejects.toThrow('Discard');
  });

  it('rejects stale conversation/generation/owner and a durable-fork failure without a fallback', async () => {
    const f = await setup();
    for (const context of [{ ...f.context, generation: 'old' }, { ...f.context, conversation: otherThread }]) {
      await expect(f.host.btw('s', owner, context, { op: 'ask', text: 'Question' }, async () => {})).rejects.toThrow('Stale');
    }
    await expect(f.host.btw('s', { ...owner, webContentsId: 99 }, f.context, { op: 'ask', text: 'Question' }, async () => {})).rejects.toThrow('owner');
    f.child.handlers.set('thread/fork', request => {
      f.child.record({ id: request.id, error: { code: -32602, message: 'Prediction fork unsupported' } }); return undefined;
    });
    await expect(f.ask()).rejects.toThrow('unsupported');
    expect(f.child.sent.filter(record => record.method === 'thread/fork')).toHaveLength(1);
    expect(f.child.request('turn/start')).toBeUndefined();
    expect(f.snapshot().projection.btw).toMatchObject({ busy: false, error: expect.stringContaining('unsupported') });
  });
});

describe('Native Codex notifications', () => {
  const completed = (f: ReturnType<typeof fixture>, id = turnId, status = 'completed', source = threadId) =>
    f.child.record({ method: 'turn/completed', params: { threadId: source, turn: turn(id, status) } });
  afterEach(() => vi.useRealTimers());

  it('ignores startup, history, unsolicited turns, child completions and attach replay', async () => {
    const f = fixture();
    f.prepare.mockImplementation(child => child.handlers.set('thread/resume', () => {
      child.record({ method: 'turn/started', params: { threadId, turn: turn() } });
      child.record({ id: 1, method: 'item/tool/requestUserInput', params: questions() });
      return opened();
    }));
    await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    vi.useFakeTimers();
    f.active();
    f.child.record({ id: 2, method: 'item/tool/requestUserInput', params: questions() });
    f.child.record({ method: 'item/started', params: { threadId, turnId,
      item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: [otherThread] } } });
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(nextTurn) } });
    completed(f, nextTurn, 'completed', otherThread); completed(f);
    f.host.attach('s', owner); await f.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('notifies once per live request without leaking payloads or blocking nonblocking questions', async () => {
    const f = fixture(); const { generation } = await f.start();
    await f.host.prompt('s', owner, generation, 'private prompt');
    f.child.record({ id: 1, method: 'item/tool/requestUserInput', params: { ...questions(), isBlocking: false } });
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: false, runDepth: 1 }));
    f.host.attach('s', owner);
    f.child.record({ method: 'serverRequest/resolved', params: { threadId, requestId: 1 } });
    f.child.record({ id: 1, method: 'item/tool/requestUserInput', params: { ...questions(), isBlocking: false } });
    f.child.record({ id: 2, method: 'item/commandExecution/requestApproval', params: command() });
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: true, runDepth: 1 }));
    expect(f.notify.mock.calls).toEqual([
      [owner, { event: 'CodexInput', surfaceId: 's' }], [owner, { event: 'CodexInput', surfaceId: 's' }],
    ]);
  });

  it('binds fast events to the acknowledged user turn and waits until requests and children settle', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => {
      f.active();
      f.child.record({ id: 3, method: 'item/tool/requestUserInput', params: { ...questions(), isBlocking: false } });
      f.child.record({ method: 'item/started', params: { threadId, turnId,
        item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: [otherThread] } } });
      f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(nextTurn) } });
      completed(f);
      return undefined;
    });
    const prompt = f.host.prompt('s', owner, generation, 'run');
    const request = await waitForRequest(f.child, 'turn/start');
    expect(f.notify).not.toHaveBeenCalled();
    f.child.reply(request, { turn: turn() }); await prompt;
    expect(f.notify).not.toHaveBeenCalled(); // The main turn already retired its unanswered question.
    vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    f.child.record({ id: 4, method: 'item/commandExecution/requestApproval', params: command({ threadId: otherThread, turnId: nextTurn }) });
    expect(f.notify).toHaveBeenLastCalledWith(owner, { event: 'CodexInput', surfaceId: 's' });
    completed(f, nextTurn, 'completed', otherThread);
    await vi.advanceTimersByTimeAsync(1499);
    expect(f.notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.notify).toHaveBeenLastCalledWith(owner, { event: 'CodexFinished', surfaceId: 's' });
    completed(f); f.active(); completed(f); f.host.attach('s', owner);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).toHaveBeenCalledTimes(2);
  });

  it('notifies pending input only after the user start acknowledgement', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => {
      f.active(); f.child.record({ id: 1, method: 'item/tool/requestUserInput', params: questions() }); return undefined;
    });
    const prompt = f.host.prompt('s', owner, generation, 'run');
    const request = await waitForRequest(f.child, 'turn/start');
    expect(f.notify).not.toHaveBeenCalled();
    f.child.reply(request, { turn: turn() }); await prompt;
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(owner, { event: 'CodexInput', surfaceId: 's' });
  });

  it.each(['interrupted', 'failed', 'abort', 'stop', 'quit', 'close', 'new run'])('suppresses a stale finish after %s', async mode => {
    const f = fixture(); const { generation } = await f.start();
    await f.host.prompt('s', owner, generation, 'run'); vi.useFakeTimers();
    if (mode === 'abort') await f.host.abort('s', owner, generation, turnId);
    completed(f, turnId, mode === 'failed' || mode === 'interrupted' ? mode : 'completed');
    if (mode === 'stop') await f.host.stop('s', owner);
    if (mode === 'quit') await f.host.stopAll();
    if (mode === 'close') f.child.close();
    if (mode === 'new run') {
      f.child.handlers.set('turn/start', () => ({ turn: turn(nextTurn) }));
      await f.host.prompt('s', owner, generation, 'next');
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('finishes a user run even when completion precedes the start reply', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => { f.active(); completed(f); return { turn: turn() }; });
    vi.useFakeTimers(); await f.host.prompt('s', owner, generation, 'run');
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(owner, { event: 'CodexFinished', surfaceId: 's' });
  });

  it('does not rearm an aborted run when its delayed start reply arrives', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => { f.active(); return undefined; });
    const prompt = f.host.prompt('s', owner, generation, 'run');
    const request = await waitForRequest(f.child, 'turn/start');
    await f.host.abort('s', owner, generation, turnId);
    completed(f); f.child.reply(request, { turn: turn() }); await prompt;
    vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('does not arm a run after an explicit start refusal', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', request => {
      f.active(); f.child.record({ id: request.id, error: { code: -32000, message: 'refused' } }); return undefined;
    });
    await expect(f.host.prompt('s', owner, generation, 'run')).rejects.toThrow('refused');
    f.child.record({ id: 1, method: 'item/tool/requestUserInput', params: questions() }); completed(f);
    vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it.each(['skill', 'compact'])('arms only the conversational command: %s', async mode => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('skills/list', () => ({ data: [{ cwd: target.cwd, skills: [
      { name: 'fixture', path: 'C:\\skills\\SKILL.md', enabled: true, description: 'fixture' },
    ] }] }));
    await f.host.command('s', owner, { generation, conversation: threadId }, mode === 'skill' ? '/skill:fixture run' : '/compact');
    if (mode === 'compact') f.active();
    vi.useFakeTimers(); completed(f); await vi.advanceTimersByTimeAsync(1500);
    expect(f.notify.mock.calls).toEqual(mode === 'skill' ? [[owner, { event: 'CodexFinished', surfaceId: 's' }]] : []);
  });

  it('lets a checked user steer arm an otherwise unsolicited live turn', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    await f.host.prompt('s', owner, generation, 'steer', turnId);
    vi.useFakeTimers(); completed(f); await vi.advanceTimersByTimeAsync(1500);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(owner, { event: 'CodexFinished', surfaceId: 's' });
  });

  it('does not let notification delivery failures fail an RPC or change request state', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.notify.mockImplementation(() => { throw Error('window closed'); });
    await f.host.prompt('s', owner, generation, 'run');
    expect(() => f.child.record({ id: 1, method: 'item/tool/requestUserInput', params: { ...questions(), isBlocking: false } })).not.toThrow();
    expect(f.snapshot().projection.requests).toMatchObject([{ isBlocking: false }]);
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: false }));
    vi.useFakeTimers(); completed(f); await vi.advanceTimersByTimeAsync(1500);
    expect(f.snapshot().phase).toBe('live');
    expect(f.notify).toHaveBeenCalledTimes(2);
  });
});

describe('Codex native lifecycle and JSONL', () => {
  it('uses fatal UTF-8, LF framing and CRLF without splitting Unicode separators', () => {
    const records: Json[] = [];
    const parser = new NativeJsonl(value => records.push(value));
    for (const byte of Buffer.from('{"text":"é\u2028\u2029"}\r\n\n')) parser.push(Buffer.from([byte]));
    parser.push(new Uint8Array(), true);
    expect(records).toEqual([{ text: 'é\u2028\u2029' }]);
    expect(() => new NativeJsonl(() => {}).push(Buffer.from([255]))).toThrow();
    for (const value of ['[]\n', 'null\n', '1\n', 'not json\n']) expect(() => new NativeJsonl(() => {}).push(Buffer.from(value))).toThrow();
    expect(() => new NativeJsonl(() => {}).push(Buffer.from('{}'), true)).toThrow(/Truncated/);
  });

  it('handshakes before creating a thread, and attach/start are read-only for a live owner', async () => {
    const f = fixture();
    f.prepare.mockImplementation(child => child.handlers.set('initialize', () => undefined));
    expect(f.host.attachIfPresent('s', owner)).toBeUndefined();
    const launch = f.start();
    await vi.waitFor(() => expect(f.children).toHaveLength(1), { interval: 1 });
    const init = await waitForRequest(f.child, 'initialize');
    expect(init.params).toMatchObject({ clientInfo: { name: 'wmux' }, capabilities: { experimentalApi: true, requiredHumanApproval: true } });
    expect(f.child.sent.map(value => value.method)).toEqual(['initialize']);
    f.child.reply(init, { userAgent: 'codex/0.180.0', codexHome: 'C:\\fixtures\\codex-home', platformFamily: 'windows', platformOs: 'windows' });
    const snapshot = await launch;
    expect(f.child.sent.slice(0, 3).map(value => value.method)).toEqual(['initialize', 'initialized', 'thread/start']);
    expect(f.child.request('thread/start').params).toEqual({ cwd: target.cwd });
    expect(snapshot).toMatchObject({ phase: 'live', sessionId: null, target, projection: { threadId } });
    snapshot.projection.entries.push({ id: 'mutated', complete: true, message: { role: 'user', content: 'not shared' } });
    expect(f.snapshot().projection.entries).toEqual([]);
    await f.start();
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.ledger.add).toHaveBeenCalledWith(123, 'codex.exe');
  });

  it('allows large replies only for pending history requests, not unrelated notifications', () => {
    const pending = new Map([['history', { history: 'codex' as const }], ['pi-history', { history: 'pi' as const, command: 'get_messages' }], ['pi-tree', { history: 'pi' as const, command: 'get_entries' }]]);
    const chunk = Buffer.alloc(64 * 1024, 65);
    const accepted: unknown[] = [];
    const feed = (id: string, fields = '', body = 'result') => {
      const parser = new NativeJsonl(record => accepted.push(record.id), pending);
      parser.push(Buffer.from(`{"id":"${id}",${fields}"${body}":{"url":"data:image/png;base64,`));
      for (let i = 0; i < 512; i++) parser.push(chunk);
      parser.push(Buffer.from('"}}\n'));
    };
    feed('history');
    feed('pi-history', '"type":"response","command":"get_messages",', 'data');
    feed('pi-tree', '"type":"response","command":"get_entries",', 'data');
    expect(() => feed('pi-history', '"type":"response","command":"get_entries",', 'data')).toThrow('RPC record too large');
    expect(() => feed('unrelated')).toThrow('RPC record too large');
    expect(() => feed('history', '"method":"item/completed",')).toThrow('RPC record too large');
    expect(() => feed('pi-history', '"type":"tool_execution_end",')).toThrow('RPC record too large');
    expect(accepted).toEqual(['history', 'pi-history', 'pi-tree']);
  });

  it('sniffs real image headers and retains exact bytes, independent of claimed MIME or buffer offsets', () => {
    for (const image of tinyImages) {
      const bytes = Buffer.from(image.data, 'base64'), padded = Buffer.concat([Buffer.from('prefix'), bytes]);
      const view = Object.assign(new Uint8Array(padded.buffer, padded.byteOffset + 6, bytes.length), { type: 'text/plain' });
      expect(promptScreenshots([view])).toEqual([image]);
      for (let end = 0; end < bytes.length; end++) expect(() => promptScreenshots([bytes.subarray(0, end)])).toThrow(/screenshot/i);
    }
    const gif87 = Buffer.from(tinyImages[2].data, 'base64'); gif87.write('GIF87a');
    expect(promptScreenshots([gif87])[0].mimeType).toBe('image/gif');
    const jpeg = Buffer.from(tinyImages[1].data, 'base64');
    const metadata = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, 6, 0xff, 0xd9, 0xff, 0xc0]), jpeg.subarray(2)]);
    expect(promptScreenshots([metadata])[0].mimeType).toBe('image/jpeg');
    expect(promptScreenshots([Buffer.concat([jpeg, Buffer.from('trailing metadata')])])[0].mimeType).toBe('image/jpeg');
  });

  it('rejects unsafe dimensions, broken headers/lengths and unsupported or non-byte attachments', () => {
    const changed = (index: number, mutate: (bytes: Buffer) => void) => {
      const bytes = Buffer.from(tinyImages[index].data, 'base64'); mutate(bytes); return bytes;
    };
    const bad = [
      changed(0, b => b.writeUInt32BE(0, 16)), changed(0, b => b.writeUInt32BE(0xffffffff, 16)),
      changed(0, b => { b[b.length - 1] = 0; }),
      changed(1, b => b.writeUInt16BE(0xffff, 4)),
      changed(1, b => b.writeUInt16BE(0, b.indexOf(Buffer.from([0xff, 0xc0])) + 7)),
      changed(2, b => { b.writeUInt16LE(65535, 6); b.writeUInt16LE(65535, 8); }),
      changed(2, b => b.writeUInt16LE(0, 6)),
      changed(3, b => b.writeUInt32LE(0xffffffff, 16)), changed(3, b => { b[23] = 0; }),
      changed(3, b => { b.writeUInt16LE(16383, 26); b.writeUInt16LE(16383, 28); }),
      changed(4, b => b.writeUInt32LE(0x20000000, 21)), changed(4, b => b.writeUInt32LE(0x0fffffff, 21)),
      changed(5, b => { b.writeUIntLE(0xffffff, 24, 3); b.writeUIntLE(0xffffff, 27, 3); }),
      changed(2, b => { b[0] |= 0x80; }), changed(3, b => { b[0] |= 0x80; }),
      changed(3, b => { b[8] |= 0x80; }), changed(3, b => { b[12] |= 0x80; }),
      Buffer.from('file:///secret'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    ];
    for (const bytes of bad) expect(() => promptScreenshots([bytes])).toThrow(/screenshot/i);
    for (const value of ['C:\\secret.png', [{ mimeType: 'image/png', data: 'AAAA' }], [], [new Uint8Array(8 * 1024 * 1024 + 1)]]) {
      expect(() => promptScreenshots(value)).toThrow(/screenshot/i);
    }
    const jpeg = Buffer.from(tinyImages[1].data, 'base64');
    const large = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(3 * 1024 * 1024), jpeg.subarray(-2)]);
    expect(() => promptScreenshots([large, large, large])).toThrow('Screenshots too large');
    expect(promptScreenshots(undefined)).toEqual([]);
  });

  it('starts and steers with original mixed-format data URIs', async () => {
    const f = fixture(); const { generation } = await f.start();
    const start = tinyImages.slice(0, 4), steer = tinyImages.slice(4);
    const bytes = (images: typeof tinyImages) => images.map(image => Buffer.from(image.data, 'base64'));
    const input = (images: typeof tinyImages) => images.map(({ mimeType, data }) => ({ type: 'image', url: `data:${mimeType};base64,${data}` }));
    await f.host.prompt('s', owner, generation, '', undefined, bytes(start));
    expect(f.child.request('turn/start').params).toEqual({ threadId, input: input(start) });
    await f.host.prompt('s', owner, generation, '', turnId, bytes(steer));
    expect(f.child.request('turn/steer').params).toEqual({ threadId, expectedTurnId: turnId, input: input(steer) });
  });

  it('starts and steers with inline PNGs, never file paths or silently stripped attachments', async () => {
    const f = fixture(); const { generation } = await f.start();
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const png = Buffer.from(data, 'base64');
    const huge = Buffer.from(png); huge.writeUInt32BE(0xffffffff, 16);
    for (const bad of [[], [Buffer.from('file:///secret')], [png, Buffer.from('file:///secret')], [huge], Array(5).fill(png), [new Uint8Array(8 * 1024 * 1024 + 1)]]) {
      await expect(f.host.prompt('s', owner, generation, 'caption', undefined, bad)).rejects.toThrow(/screenshot/i);
    }
    expect(f.child.sent.some(r => r.method === 'turn/start')).toBe(false);
    await f.host.prompt('s', owner, generation, '', undefined, [png]);
    const image = { type: 'image', url: `data:image/png;base64,${data}` };
    expect(f.child.request('turn/start').params).toEqual({ threadId, input: [image] });
    await f.host.prompt('s', owner, generation, 'compare', turnId, [png, png]);
    expect(f.child.request('turn/steer').params).toEqual({ threadId, expectedTurnId: turnId,
      input: [{ type: 'text', text: 'compare', text_elements: [] }, image, image] });
    f.child.record({ method: 'item/completed', params: { threadId, turnId, item: { id: 'user', type: 'userMessage', content: [image] } } });
    expect(f.snapshot().projection.entries[0].message).toMatchObject({ role: 'user', imageCount: 1 });
    expect(f.snapshot().projection.entries[0].message.content).toEqual([{ type: 'image', mimeType: 'image/png', data }]);
  });

  it('does not resurrect a turn completed before the turn/start response', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => undefined);
    const pending = f.host.prompt('s', owner, generation, 'Begin');
    const request = await waitForRequest(f.child, 'turn/start');
    f.active();
    f.child.record({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'reply', delta: 'early text' } });
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    f.child.reply(request, { turn: turn() });
    await pending;
    expect(request.params).toEqual({ threadId, input: [{ type: 'text', text: 'Begin', text_elements: [] }] });
    expect(f.snapshot().projection.turnId).toBeUndefined();
    expect(f.snapshot().projection.entries[0]).toMatchObject({ complete: true, message: { content: 'early text' } });
    expect(f.snapshot().sessionId).toBe(threadId);
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ runDepth: 0, awaitingHuman: false }));
  });

  it('keeps early turn notifications and approvals when turn/start finally replies', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => undefined);
    const pending = f.host.prompt('s', owner, generation, 'Begin');
    const request = await waitForRequest(f.child, 'turn/start');
    f.active();
    f.child.record({ method: 'turn/plan/updated', params: { threadId, turnId, explanation: 'Fixture plan', plan: [{ step: 'Inspect', status: 'inProgress' }] } });
    f.child.record({ id: 5, method: 'item/commandExecution/requestApproval', params: command() });
    const before = f.snapshot().projection;
    f.child.reply(request, { turn: turn() }); await pending;
    expect(f.snapshot().projection).toEqual(before);
    expect(f.snapshot().projection).toMatchObject({ turnId, requests: [{ kind: 'command' }], plan: [{ step: 'Inspect', status: 'inProgress' }] });
  });

  it('requires intentional steer against the exact active turn and never retries a pending prompt', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.child.handlers.set('turn/start', () => undefined);
    const pending = f.host.prompt('s', owner, generation, 'Begin');
    const request = await waitForRequest(f.child, 'turn/start');
    await expect(f.host.prompt('s', owner, generation, 'Duplicate')).rejects.toThrow(/pending/);
    f.active(); f.child.reply(request, { turn: turn() }); await pending;
    await expect(f.host.prompt('s', owner, generation, 'Accidental')).rejects.toThrow(/Stale/);
    await expect(f.host.prompt('s', owner, generation, 'Old', nextTurn)).rejects.toThrow(/Stale/);
    await f.host.prompt('s', owner, generation, 'Intentional', turnId);
    expect(f.child.request('turn/steer').params).toEqual({ threadId, expectedTurnId: turnId,
      input: [{ type: 'text', text: 'Intentional', text_elements: [] }] });
    expect(f.child.sent.filter(value => value.method === 'turn/start')).toHaveLength(1);
    f.child.handlers.set('turn/steer', () => ({ turnId: nextTurn }));
    await expect(f.host.prompt('s', owner, generation, 'Wrong reply', turnId)).rejects.toThrow(/Unexpected/);
  });

  it('awaits the exact interrupt acknowledgement before EOF and still verifies cleanup', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    await expect(f.host.abort('s', owner, generation, nextTurn)).rejects.toThrow(/Stale/);
    await f.host.abort('s', owner, generation, turnId);
    expect(f.child.request('turn/interrupt').params).toEqual({ threadId, turnId });
    expect(f.child.child.stdin.writableEnded).toBe(false);
    f.child.handlers.set('turn/interrupt', () => undefined);
    const stop = f.host.stop('s', owner);
    await vi.waitFor(() => expect(f.child.sent.filter(value => value.method === 'turn/interrupt')).toHaveLength(2), { interval: 1 });
    expect(f.child.child.stdin.writableEnded).toBe(false);
    f.child.reply(f.child.request('turn/interrupt'), {});
    await stop;
    expect(f.child.child.stdin.writableEnded).toBe(true);
    expect(f.force).toHaveBeenCalledTimes(1);
    expect(f.ledger.remove).toHaveBeenCalledWith(123);
    expect(f.host.pendingCount).toBe(0);
    expect(f.snapshot()).toMatchObject({ phase: 'stopped', projection: { entries: [], requests: [] } });
  });

  it('still sends EOF and cleans the child after an interrupt RPC error', async () => {
    const f = fixture(); await f.start(); f.active();
    f.child.handlers.set('turn/interrupt', request => {
      f.child.record({ id: request.id, error: { code: -32000, message: 'Fixture interrupt rejected' } });
      return undefined;
    });
    await f.host.stop('s', owner);
    expect(f.child.child.stdin.writableEnded).toBe(true);
    expect(f.force).toHaveBeenCalledTimes(1);
    expect(f.host.pendingCount).toBe(0);
  });

  it('keeps WSL cleanup pending after wrapper close and passes the captured Linux identity', async () => {
    const f = fixture();
    const wsl = { host: 'wsl' as const, distro: 'FixtureLinux', cwd: '/work' };
    f.prepare.mockImplementation(child => child.handlers.set('thread/start', () => ({ ...opened(thread(threadId, { cwd: '/work' })), cwd: '/work' })));
    await f.host.start('s', owner, wsl, async () => {});
    f.child.child.stderr.write('wmux-native-root:{"pid":321,"startTime":"12345"}\n');
    const cleanup = deferred();
    f.force.mockImplementationOnce(async () => cleanup.promise);
    const stopping = f.host.stop('s', owner);
    await vi.waitFor(() => expect(f.force).toHaveBeenCalled(), { interval: 1 });
    expect(f.child.child.exitCode).toBe(0);
    expect(f.force).toHaveBeenCalledWith(f.child.child, wsl, { pid: 321, startTime: '12345' });
    expect(f.host.pendingCount).toBe(1);
    cleanup.resolve(); await stopping;
    expect(f.host.pendingCount).toBe(0);
  });

  it('fences ownership, generations and late turns without writing stale actions', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    const sent = f.child.sent.length;
    for (const badOwner of [{ ...owner, windowId: 'other' }, { ...owner, webContentsId: 2 }]) {
      expect(() => f.host.attach('s', badOwner)).toThrow(/Unauthorized/);
      await expect(f.host.prompt('s', badOwner, generation, 'bad', turnId)).rejects.toThrow(/Unauthorized/);
      expect(() => f.host.stop('s', badOwner)).toThrow(/Unauthorized/);
    }
    await expect(f.host.prompt('s', owner, 'old-generation', 'bad', turnId)).rejects.toThrow(/Stale/);
    await expect(f.host.abort('s', owner, generation, nextTurn)).rejects.toThrow(/Stale/);
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(nextTurn, 'completed') } });
    f.child.record({ method: 'item/agentMessage/delta', params: { threadId: otherThread, turnId, itemId: 'wrong-thread', delta: 'ignored' } });
    f.child.record({ method: 'item/agentMessage/delta', params: { threadId, turnId: nextTurn, itemId: 'wrong-turn', delta: 'ignored' } });
    expect(f.snapshot().projection).toMatchObject({ turnId, entries: [] });
    expect(f.child.sent).toHaveLength(sent);
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } }); f.active();
    expect(f.snapshot().projection.turnId).toBeUndefined();
  });

  it.each(['{invalid}\n', '[]\n', '{"method":"request","id":null}\n', 'utf8', 'truncated'])('fails closed on malformed input: %s', async input => {
    const f = fixture(); await f.start();
    if (input === 'truncated') { f.child.child.stdout.write('{"method":'); f.child.close(); }
    else f.child.child.stdout.write(input === 'utf8' ? Buffer.from([255]) : input);
    await vi.waitFor(() => expect(f.host.pendingCount).toBe(0), { interval: 1 });
    expect(f.snapshot().phase).toBe('failed');
    expect(f.snapshot().projection.requests).toEqual([]);
    expect(f.force).toHaveBeenCalledTimes(1);
  });
});

describe('Codex observed child inspection and actions', () => {
  const supported = () => {
    const f = fixture();
    f.prepare.mockImplementation(child => child.handlers.set('initialize', () => ({ userAgent: 'wmux/0.166.0 (Windows)' })));
    return f;
  };
  const spawn = (f: ReturnType<typeof fixture>, patch: Json = {}) => f.child.record({ method: 'item/completed', params: { threadId, turnId,
    item: { type: 'collabAgentToolCall', id: 'spawn-child', tool: 'spawnAgent', status: 'completed', senderThreadId: threadId,
      receiverThreadIds: [otherThread], agentsStates: { [otherThread]: { status: 'running' } }, ...patch } } });
  const childTurn = (f: ReturnType<typeof fixture>) => f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(nextTurn) } });
  const context = (f: ReturnType<typeof fixture>) => ({ generation: f.snapshot().generation, conversation: threadId, turnId });
  const row = (f: ReturnType<typeof fixture>) => f.snapshot().projection.subagents[0];

  it('inspects only bounded live-observed direct children, retaining completed details without a read or attach RPC', async () => {
    const f = supported(); await f.start(); f.active(); spawn(f); childTurn(f);
    const notify = (method: string, extra: Json) => f.child.record({ method, params: { threadId: otherThread, turnId: nextTurn, ...extra } });
    notify('item/agentMessage/delta', { itemId: 'reply', delta: 'Live child reply' });
    notify('item/reasoning/textDelta', { itemId: 'reasoning', delta: 'private-child-reasoning', contentIndex: 0 });
    notify('item/completed', { item: { id: 'image', type: 'userMessage', content: [{ type: 'image', url: `data:image/png;base64,${tinyImages[0].data}` },
      { type: 'localImage', path: 'C:\\private.png' }] } });
    expect(row(f)).toMatchObject({ inspect: true, token: expect.any(String), actionToken: expect.any(String), actions: ['steer', 'stop'] });
    const token = row(f).token!, sent = f.child.sent.length;
    const entries = await f.host.inspectChild('s', owner, context(f), token);
    expect(entries.find(entry => entry.id === 'reply')?.message.content).toBe('Live child reply');
    expect(JSON.stringify(entries)).not.toMatch(/private-child-reasoning|base64|private\.png/);
    expect(f.snapshot().projection.entries.map(entry => entry.id)).toEqual(['spawn-child']);
    f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(nextTurn, 'completed', [{ id: 'reply', type: 'agentMessage', text: 'Final child reply', phase: 'final_answer' }]) } });
    expect(row(f)).toMatchObject({ status: 'completed', inspect: true, token, actions: [] });
    expect(row(f).actionToken).toBeUndefined();
    expect(await f.host.inspectChild('s', owner, context(f), token)).toContainEqual(expect.objectContaining({ id: 'reply', complete: true, message: expect.objectContaining({ content: 'Final child reply' }) }));
    expect(f.child.sent).toHaveLength(sent);
    childTurn(f);
    expect(row(f).status).toBe('completed');
    expect(row(f).actions).toEqual([]);
    await expect(f.host.inspectChild('s', { ...owner, webContentsId: 2 }, context(f), token)).rejects.toThrow(/Unauthorized/);
    await expect(f.host.inspectChild('s', owner, { ...context(f), conversation: otherThread }, token)).rejects.toThrow(/Stale/);
    await expect(f.host.inspectChild('s', owner, { ...context(f), generation: 'old' }, token)).rejects.toThrow(/Stale/);
    await expect(f.host.inspectChild('s', owner, context(f), otherThread)).rejects.toThrow(/Stale/);
  });

  it('retains early passive details until a live direct spawn correlates, without promoting approval authority', async () => {
    const f = supported(); await f.start(); f.active(); childTurn(f);
    f.child.record({ method: 'item/agentMessage/delta', params: { threadId: otherThread, turnId: nextTurn, itemId: 'early', delta: 'Early observed child' } });
    f.child.record({ id: 8, method: 'item/commandExecution/requestApproval', params: command({ threadId: otherThread, turnId: nextTurn }) });
    expect(f.snapshot().projection.requests).toEqual([]);
    expect(f.snapshot().projection.subagents).toEqual([]);
    spawn(f);
    expect(await f.host.inspectChild('s', owner, context(f), row(f).token!)).toContainEqual(expect.objectContaining({ id: 'early' }));
    f.child.record({ id: 9, method: 'item/commandExecution/requestApproval', params: command({ threadId: otherThread, turnId: nextTurn }) });
    expect(f.snapshot().projection.requests).toEqual([]);
    await vi.waitFor(() => expect(f.child.sent.find(record => record.id === 9)).toHaveProperty('error'), { interval: 1 });
    expect(f.child.sent.find(record => record.id === 8)).toHaveProperty('error');
  });

  it.each([{ tool: 'sendInput' }, { senderThreadId: forkId }, { status: 'inProgress' }])('does not turn non-spawn or mismatched evidence into capabilities: %j', async patch => {
    const f = supported(); await f.start(); f.active(); spawn(f, patch); childTurn(f);
    expect(row(f)?.token).toBeUndefined();
    expect(row(f)?.actions).toBeUndefined();
    await expect(f.host.childAction('s', owner, context(f), otherThread, 'stop')).rejects.toThrow(/Stale/);
    expect(f.child.request('turn/interrupt')).toBeUndefined();
  });

  it('does not mint child capabilities from a live parent item missing exact turn correlation', async () => {
    const f = supported(); await f.start(); f.active();
    f.child.record({ method: 'item/completed', params: { threadId, item: { type: 'collabAgentToolCall', id: 'uncorrelated', tool: 'spawnAgent',
      status: 'completed', senderThreadId: threadId, receiverThreadIds: [otherThread] } } });
    childTurn(f);
    expect(row(f)?.token).toBeUndefined();
    expect(row(f)?.actions).toBeUndefined();
    await expect(f.host.inspectChild('s', owner, context(f), otherThread)).rejects.toThrow(/Stale/);
  });

  it('keeps inspection available but hides actions on versions whose exact-turn child behavior was not verified', async () => {
    const f = fixture(); await f.start(); f.active(); spawn(f); childTurn(f);
    expect(row(f)).toMatchObject({ inspect: true, actions: [] });
    await expect(f.host.childAction('s', owner, context(f), row(f).actionToken!, 'steer', 'Do not send')).rejects.toThrow(/Stale/);
    expect(f.child.request('turn/steer')).toBeUndefined();
  });

  it('steers exactly the observed active child and makes action tokens one-shot, including while a reply is pending', async () => {
    const f = supported(); await f.start(); f.active(); spawn(f); childTurn(f);
    const token = row(f).actionToken!;
    await expect(f.host.childAction('s', { ...owner, webContentsId: 2 }, context(f), token, 'steer', 'Unauthorized')).rejects.toThrow(/Unauthorized/);
    await expect(f.host.childAction('s', owner, { ...context(f), turnId: 'stale-parent' }, token, 'steer', 'Stale')).rejects.toThrow(/Stale/);
    f.child.handlers.set('turn/steer', () => undefined);
    const pending = f.host.childAction('s', owner, context(f), token, 'steer', 'Synthetic child steer');
    const request = await waitForRequest(f.child, 'turn/steer');
    expect(request.params).toEqual({ threadId: otherThread, expectedTurnId: nextTurn, input: [{ type: 'text', text: 'Synthetic child steer', text_elements: [] }] });
    await expect(f.host.childAction('s', owner, context(f), token, 'steer', 'Replay')).rejects.toThrow(/Stale/);
    expect(row(f).actions).toEqual([]);
    f.child.reply(request, { turnId: nextTurn });
    await expect(pending).resolves.toBe(true);
    expect(row(f).actionToken).not.toBe(token);
    await expect(f.host.childAction('s', owner, context(f), token, 'stop')).rejects.toThrow(/Stale/);
    await expect(f.host.childAction('s', owner, context(f), row(f).actionToken!, 'resume' as 'steer', 'Unsupported')).rejects.toThrow(/Invalid/);
  });

  it('revalidates parent context immediately before a queued child action writes', async () => {
    const f = supported(); const { generation } = await f.start(); f.active(); spawn(f); childTurn(f);
    const token = row(f).actionToken!;
    f.child.holdWrite('turn/steer');
    const blocker = f.host.prompt('s', owner, generation, 'Hold transport', turnId);
    await waitForRequest(f.child, 'turn/steer');
    const stale = expect(f.host.childAction('s', owner, context(f), token, 'steer', 'Stale child steer')).rejects.toThrow(/Stale/);
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    f.child.releaseWrite(); await blocker; await stale;
    expect(f.child.sent.filter(record => record.method === 'turn/steer')).toHaveLength(1);
  });

  it('suspends child approvals on Stop and never replays their old consent after a rejected interrupt', async () => {
    const f = supported(); const { generation } = await f.start(); f.active(); spawn(f); childTurn(f);
    f.child.record({ id: 8, method: 'item/commandExecution/requestApproval', params: command({ threadId: otherThread, turnId: nextTurn }) });
    const review = f.snapshot().projection.requests[0];
    f.child.handlers.set('turn/interrupt', () => undefined);
    const token = row(f).actionToken!, stopping = f.host.childAction('s', owner, context(f), token, 'stop');
    expect(f.snapshot().projection.requests).toEqual([]);
    await expect(f.host.respond('s', owner, generation, review.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    const request = await waitForRequest(f.child, 'turn/interrupt');
    expect(request.params).toEqual({ threadId: otherThread, turnId: nextTurn });
    f.child.record({ id: request.id, error: { code: -32600, message: 'Fixture rejection' } });
    await expect(stopping).rejects.toThrow(/Fixture rejection/);
    expect(f.snapshot().projection.requests[0].token).not.toBe(review.token);
    expect(row(f).actionToken).not.toBe(token);
    await expect(f.host.respond('s', owner, generation, review.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    f.child.handlers.delete('turn/interrupt');
    await f.host.childAction('s', owner, context(f), row(f).actionToken!, 'stop');
    expect(row(f).actions).toEqual([]);
    f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(nextTurn, 'interrupted') } });
    expect(f.snapshot().projection.requests).toEqual([]);
    expect(row(f)).toMatchObject({ status: 'stopped', inspect: true, actions: [] });
    expect(f.child.sent.some(record => record.id === 8)).toBe(false);
  });

  it.each(['steer', 'stop'] as const)('never offers an automatic %s retry after unknown delivery', async op => {
    const f = supported(); await f.start(); f.active(); spawn(f); childTurn(f);
    const method = op === 'steer' ? 'turn/steer' : 'turn/interrupt', token = row(f).actionToken!;
    f.child.handlers.set(method, () => undefined);
    await expect(f.host.childAction('s', owner, context(f), token, op, op === 'steer' ? 'One-shot guidance' : undefined)).rejects.toThrow(/delivery unknown/);
    expect(row(f).actions).toEqual([]);
    expect(row(f).actionToken).toBeUndefined();
    await expect(f.host.childAction('s', owner, context(f), token, op, op === 'steer' ? 'Replay' : undefined)).rejects.toThrow(/Stale/);
    expect(f.child.sent.filter(record => record.method === method)).toHaveLength(1);
  });

  it('retires old completed inspection tokens at the aggregate child bound without making completed children busy', async () => {
    const f = supported(); await f.start(); f.active();
    let first: string | undefined;
    for (let i = 0; i < 129; i++) {
      const childId = `01900000-0000-7000-8000-${(0x100000 + i).toString(16).padStart(12, '0')}`;
      spawn(f, { id: `spawn-${i}`, receiverThreadIds: [childId], agentsStates: { [childId]: { status: 'running' } } });
      f.child.record({ method: 'turn/started', params: { threadId: childId, turn: turn(nextTurn) } });
      first ??= f.snapshot().projection.subagents.find(agent => agent.agentId === childId)?.token;
      f.child.record({ method: 'turn/completed', params: { threadId: childId, turn: turn(nextTurn, 'completed') } });
    }
    expect(f.snapshot().projection.subagents).toHaveLength(128);
    await expect(f.host.inspectChild('s', owner, context(f), first!)).rejects.toThrow(/Stale/);
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    await f.host.command('s', owner, { ...context(f), turnId: undefined }, '/compact');
    expect(f.child.request('thread/compact/start').params).toEqual({ threadId });
  });

  it('bounds each observed child transcript by bytes and entries', async () => {
    const f = supported(); await f.start(); f.active(); spawn(f); childTurn(f);
    for (let i = 0; i < 80; i++) f.child.record({ method: 'item/completed', params: { threadId: otherThread, turnId: nextTurn,
      item: { id: `reply-${i}`, type: 'agentMessage', text: 'x'.repeat(32768), phase: 'commentary' } } });
    const entries = await f.host.inspectChild('s', owner, context(f), row(f).token!);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.length).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThanOrEqual(256 * 1024);
    expect(entries.at(-1)?.id).toBe('reply-79');
  });
});

describe('Codex incoming requests', () => {
  it('keeps string/number incoming IDs separate from outbound response correlation', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.handlers.set('turn/steer', () => undefined);
    const steering = f.host.prompt('s', owner, generation, 'Steer', turnId);
    const outbound = await waitForRequest(f.child, 'turn/steer');
    for (const id of [1, '1', outbound.id]) f.child.record({ id, method: 'item/commandExecution/requestApproval', params: command() });
    const requests = f.snapshot().projection.requests;
    expect(requests).toHaveLength(3);
    f.child.reply(outbound, { turnId }); await steering;
    for (const request of requests) await f.host.respond('s', owner, generation, request.token, { decision: 'decline' });
    expect(f.child.sent.filter(value => Object.hasOwn(value, 'result')).map(value => value.id)).toEqual([1, '1', outbound.id]);
    expect(f.snapshot().projection.requests).toEqual([]);
  });

  it('matches resolved IDs by type, and refuses stale owners/generations without consuming the request', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    for (const id of [1, '1']) f.child.record({ id, method: 'item/commandExecution/requestApproval', params: command() });
    const [numeric, textual] = f.snapshot().projection.requests;
    await expect(f.host.respond('s', { ...owner, webContentsId: 2 }, generation, numeric.token, { decision: 'allow' })).rejects.toThrow(/Unauthorized/);
    await expect(f.host.respond('s', owner, 'old-generation', numeric.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    expect(f.snapshot().projection.requests).toHaveLength(2);
    f.child.record({ method: 'serverRequest/resolved', params: { threadId, requestId: 1 } });
    expect(f.snapshot().projection.requests.map(value => value.token)).toEqual([textual.token]);
    await expect(f.host.respond('s', owner, generation, numeric.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    await f.host.respond('s', owner, generation, textual.token, { decision: 'decline' });
    expect(f.child.sent.filter(value => Object.hasOwn(value, 'result'))).toEqual([{ id: '1', result: { decision: 'decline' } }]);
  });

  it('makes approval tokens single-use, validates answer types and rejects wrong-turn requests', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.record({ id: 8, method: 'item/commandExecution/requestApproval', params: command({ proposedExecpolicyAmendment: ['printf'] }) });
    const request = f.snapshot().projection.requests[0];
    expect(request).toMatchObject({ kind: 'command', canAllow: true });
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: true }));
    await expect(f.host.respond('s', owner, generation, request.token, { answers: [] })).rejects.toThrow(/Invalid/);
    expect(f.snapshot().projection.requests).toHaveLength(1);
    const response = f.host.respond('s', owner, generation, request.token, { decision: 'allow' });
    await expect(f.host.respond('s', owner, generation, request.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    await response;
    expect(f.child.sent.find(value => value.id === 8)).toEqual({ id: 8, result: { decision: 'accept' } });
    f.child.record({ id: 9, method: 'item/commandExecution/requestApproval', params: command({ turnId: nextTurn }) });
    f.child.record({ id: 10, method: 'account/login/start', params: {} });
    await vi.waitFor(() => expect(f.child.sent.filter(value => value.error)).toHaveLength(2), { interval: 1 });
    expect(f.child.sent.filter(value => value.error).every(value => value.error.code === -32601)).toBe(true);
    expect(f.snapshot().projection.requests).toEqual([]);
  });

  it('only allows declining incomplete commands or stdin approval, and rejects unknown request fields', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    for (const [id, patch] of [[15, { command: null }], [16, { kind: 'writeStdin' }]] as const) {
      f.child.record({ id, method: 'item/commandExecution/requestApproval', params: command(patch) });
      const request = f.snapshot().projection.requests[0];
      expect(request).toMatchObject({ kind: 'command', canAllow: false });
      await expect(f.host.respond('s', owner, generation, request.token, { decision: 'allow' })).rejects.toThrow(/Invalid/);
      await f.host.respond('s', owner, generation, request.token, { decision: 'decline' });
      expect(f.child.sent.find(value => value.id === id)).toEqual({ id, result: { decision: 'decline' } });
    }
    f.child.record({ id: 17, method: 'item/commandExecution/requestApproval', params: command({ unexpectedGrant: true }) });
    await vi.waitFor(() => expect(f.child.sent.find(value => value.id === 17)).toMatchObject({ error: { code: -32601 } }), { interval: 1 });
    expect(f.snapshot().projection.requests).toEqual([]);
  });

  it('approves exact unabridged current-item file changes and refuses missing changes or root grants', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    const changes = [{ path: 'C:\\work\\fixture.ts', kind: { type: 'update', move_path: null }, diff: '-old\n+new\n' + 'x'.repeat(40000) }];
    f.child.record({ method: 'item/started', params: { threadId, turnId, item: { type: 'fileChange', id: 'patch', changes, status: 'inProgress' } } });
    f.child.record({ id: 'patch-approval', method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'patch', startedAtMs: 1000, reason: null, grantRoot: null } });
    const request = f.snapshot().projection.requests[0];
    expect(request).toMatchObject({ kind: 'file', canAllow: true });
    if (request.kind !== 'questions') expect(JSON.parse(request.detail.slice(request.detail.indexOf('{'))).changes).toEqual(changes);
    await f.host.respond('s', owner, generation, request.token, { decision: 'allow' });
    expect(f.child.sent.find(value => value.id === 'patch-approval')).toEqual({ id: 'patch-approval', result: { decision: 'accept' } });
    for (const [id, itemId, grantRoot] of [[11, 'missing', null], [12, 'patch', 'C:\\work']] as const) {
      f.child.record({ id, method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId, startedAtMs: 1000, reason: null, grantRoot } });
      const denied = f.snapshot().projection.requests[0];
      expect(denied).toMatchObject({ kind: 'file', canAllow: false });
      await expect(f.host.respond('s', owner, generation, denied.token, { decision: 'allow' })).rejects.toThrow(/Invalid/);
      await f.host.respond('s', owner, generation, denied.token, { decision: 'decline' });
    }
  });

  it.each(['item/fileChange/patchUpdated', 'item/completed'])('revokes an approval queued before %s changes the reviewed patch', async method => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    const changes = [{ path: 'file.txt', kind: { type: 'add' }, diff: '+one' }];
    const item = { type: 'fileChange', id: 'patch', changes, status: 'inProgress' };
    f.child.record({ method: 'item/started', params: { threadId, turnId, item } });
    f.child.record({ id: 8, method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: item.id, startedAtMs: 42 } });
    const [reviewed] = f.snapshot().projection.requests;
    f.child.holdWrite('turn/steer');
    const steer = f.host.prompt('s', owner, generation, 'Hold transport', turnId);
    await waitForRequest(f.child, 'turn/steer');
    const stale = expect(f.host.respond('s', owner, generation, reviewed.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    f.child.record({ method, params: { threadId, turnId, itemId: item.id, item: { ...item, status: 'completed' }, changes: [{ ...changes[0], diff: '+two' }] } });
    f.child.releaseWrite(); await steer; await stale;
    const [replacement] = f.snapshot().projection.requests;
    expect(replacement.token).not.toBe(reviewed.token);
    expect(replacement).toMatchObject({ canAllow: false });
    expect(f.child.sent.some(value => value.id === 8)).toBe(false);
  });

  it('keeps nonblocking questions available without triggering a blocked alert', async () => {
    const f = fixture(); await f.start(); f.active();
    f.child.record({ id: 1, method: 'item/tool/requestUserInput', params: { ...questions(), isBlocking: false } });
    expect(f.snapshot().projection.requests).toMatchObject([{ isBlocking: false }]);
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: false, runDepth: 1 }));
    f.child.record({ id: 2, method: 'item/commandExecution/requestApproval', params: command() });
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: true }));
    f.child.record({ method: 'serverRequest/resolved', params: { threadId, requestId: 2 } });
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: false, runDepth: 1 }));
  });

  it('settles an unwaited child only for its own current turn', async () => {
    const f = fixture(); await f.start(); f.active();
    const item = { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: [otherThread] };
    f.child.record({ method: 'item/started', params: { threadId, turnId, item } });
    const status = () => f.snapshot().projection.subagents[0].status;
    expect(status()).toBe('accepted');
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(nextTurn) } });
    expect(status()).toBe('active');
    f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(turnId, 'completed') } });
    expect(status()).toBe('active');
    f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(nextTurn, 'completed') } });
    expect(status()).toBe('completed');
    expect(f.snapshot().projection.turnId).toBe(turnId);
  });

  it.each(['before', 'after'])('correlates a child ending %s spawn confirmation without granting request authority', async when => {
    const f = fixture(); await f.start(); f.active();
    const item = { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: [] };
    f.child.record({ method: 'item/started', params: { threadId, turnId, item } });
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(nextTurn) } });
    const finish = () => f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(nextTurn, 'completed') } });
    if (when === 'before') finish();
    expect(f.snapshot().projection.subagents).toEqual([]);
    f.child.record({ method: 'item/completed', params: { threadId, turnId, item: { ...item, receiverThreadIds: [otherThread],
      agentsStates: { [otherThread]: { status: 'running', message: 'Old progress' } } } } });
    if (when === 'after') {
      f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(turnId, 'completed') } });
      expect(f.snapshot().projection.subagents[0].status).toBe('active');
      f.child.record({ id: 8, method: 'item/commandExecution/requestApproval', params: { ...command(), threadId: otherThread, turnId: nextTurn } });
      expect(f.snapshot().projection.requests).toEqual([]);
      finish();
    }
    expect(f.snapshot().projection.subagents[0].status).toBe('completed');
    expect(f.snapshot().projection.subagents[0].result).toBeUndefined();
  });

  it('isolates child patch approvals from same-ID parent items and revokes them on child completion', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.record({ method: 'item/started', params: { threadId, turnId, item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: [otherThread] } } });
    f.child.record({ method: 'turn/started', params: { threadId: otherThread, turn: turn(nextTurn) } });
    for (const [source, active, diff] of [[threadId, turnId, '+parent'], [otherThread, nextTurn, '+child']]) {
      f.child.record({ method: 'item/started', params: { threadId: source, turnId: active, item: { type: 'fileChange', id: 'patch', status: 'inProgress', changes: [{ path: 'file.ts', kind: { type: 'add' }, diff }] } } });
    }
    f.child.record({ id: 8, method: 'item/fileChange/requestApproval', params: { threadId: otherThread, turnId: nextTurn, itemId: 'patch', startedAtMs: 42 } });
    const [review] = f.snapshot().projection.requests;
    expect(review).toMatchObject({ kind: 'file', canAllow: true, detail: expect.stringContaining('+child') });
    f.child.record({ method: 'turn/completed', params: { threadId: otherThread, turn: turn(nextTurn, 'completed') } });
    await expect(f.host.respond('s', owner, generation, review.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    expect(f.snapshot().projection.turnId).toBe(turnId);
  });

  it('allows exactly one matching Codex tool confirmation, not arbitrary elicitation or persistence', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    const item = { type: 'mcpToolCall', id: 'call', status: 'inProgress', server: 'fx', environmentId: null, tool: 'show', arguments: { path: '/test' } };
    const params = { threadId, turnId, serverName: 'fx', environmentId: null, message: 'Allow?', mode: 'form', requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: item.tool, tool_params: item.arguments, persist: ['always'] } };
    f.child.record({ method: 'item/started', params: { threadId, turnId, item } });
    const method = 'mcpServer/elicitation/request';
    f.child.record({ id: 0, method, params });
    const [review] = f.snapshot().projection.requests;
    expect(review).toMatchObject({ canAllow: true, kind: 'mcp', reason: 'Allow?', detail: expect.stringContaining('/test') });
    await f.host.respond('s', owner, generation, review.token, { decision: 'allow' });
    expect(f.child.sent.find(value => value.id === 0)).toEqual({ id: 0, result: { action: 'accept', content: {}, _meta: null } });
    f.child.record({ id: 1, method, params: { ...params, _meta: { ...params._meta, tool_params: { path: '/other' } } } });
    expect(f.snapshot().projection.requests[0]).toMatchObject({ canAllow: false });
    f.child.record({ id: 2, method, params: { ...params, requestedSchema: { type: 'object', properties: { secret: {} } } } });
    f.child.record({ id: 3, method, params: { ...params, requestedSchema: { ...params.requestedSchema, additionalProperties: true } } });
    await vi.waitFor(() => expect(f.child.sent.find(value => value.id === 3)).toHaveProperty('error'), { interval: 1 });
    expect(f.child.sent.find(value => value.id === 2)).toHaveProperty('error');
    const message = 'Different consent?\n<literal> **untrusted**';
    const empty = { ...params, message, _meta: { ...params._meta, tool_params: undefined } };
    f.child.record({ method: 'item/started', params: { threadId, turnId, item: { ...item, id: 'empty', arguments: null } } });
    f.child.record({ id: 4, method, params: empty });
    const noArgs = f.snapshot().projection.requests.at(-1)!;
    expect(noArgs).toMatchObject({ canAllow: true, reason: message });
    f.child.record({ method: 'item/started', params: { threadId, turnId, item: { ...item, id: 'same', arguments: null } } });
    await expect(f.host.respond('s', owner, generation, noArgs.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    expect(f.snapshot().projection.requests.at(-1)).toMatchObject({ canAllow: false, reason: message });
  });

  it('never sends a queued approval after Stop fails before dispatch', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.record({ id: 11, method: 'item/commandExecution/requestApproval', params: command() });
    const [review] = f.snapshot().projection.requests;
    f.child.holdWrite('turn/steer');
    const steer = f.host.prompt('s', owner, generation, 'Hold transport', turnId);
    await waitForRequest(f.child, 'turn/steer');
    const queued = expect(f.host.respond('s', owner, generation, review.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    const pending = Promise.all(Array.from({ length: 64 }, () => f.host.models('s', owner, generation)));
    try { await expect(f.host.abort('s', owner, generation, turnId)).rejects.toThrow(/Too many pending/); }
    finally { f.child.releaseWrite(); }
    await Promise.all([steer, queued, pending]);
    expect(f.child.sent.some(value => value.id === 11)).toBe(false);
    expect(f.snapshot().projection.requests[0].token).not.toBe(review.token);
  });

  it('suspends approvals immediately on interrupt and needs a new token after rejection', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.record({ id: 11, method: 'item/commandExecution/requestApproval', params: command() });
    const [review] = f.snapshot().projection.requests;
    f.child.handlers.set('turn/interrupt', () => undefined);
    const interrupted = f.host.abort('s', owner, generation, turnId);
    expect(f.snapshot().projection.requests).toEqual([]);
    await expect(f.host.respond('s', owner, generation, review.token, { decision: 'allow' })).rejects.toThrow(/Stale/);
    const pending = await waitForRequest(f.child, 'turn/interrupt');
    f.child.record({ id: pending.id, error: { code: -32000, message: 'not interrupted' } });
    await expect(interrupted).rejects.toThrow(/not interrupted/);
    const [replacement] = f.snapshot().projection.requests;
    expect(replacement.token).not.toBe(review.token);
    await f.host.respond('s', owner, generation, replacement.token, { decision: 'decline' });
    f.child.handlers.delete('turn/interrupt');
  });

  it('replies with exact turn-scoped permissions, never session or network grants', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    const permissions = { network: { enabled: false }, fileSystem: { read: ['C:\\work\\fixture.ts'], write: null } };
    for (const [id, value, canAllow] of [[21, permissions, true], [22, { ...permissions, network: { enabled: true } }, false]] as const) {
      f.child.record({ id, method: 'item/permissions/requestApproval', params: { threadId, turnId, itemId: 'permission', startedAtMs: 1000,
        environmentId: null, cwd: target.cwd, reason: null, permissions: value } });
      const request = f.snapshot().projection.requests[0];
      expect(request).toMatchObject({ kind: 'permissions', canAllow });
      if (!canAllow) await expect(f.host.respond('s', owner, generation, request.token, { decision: 'allow' })).rejects.toThrow(/Invalid/);
      await f.host.respond('s', owner, generation, request.token, { decision: canAllow ? 'allow' : 'decline' });
      expect(f.child.sent.find(value => value.id === id)).toEqual({ id, result: { permissions: canAllow ? permissions : {}, scope: 'turn' } });
    }
  });

  it('validates complete question answers, preserves wire labels and keeps secret answers out of snapshots/batches', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.record({ id: 'question', method: 'item/tool/requestUserInput', params: questions() });
    const request = f.snapshot().projection.requests[0];
    expect(request).toMatchObject({ kind: 'questions', questions: [{ id: 'choice', other: false }, { id: 'secret', other: true, secret: true }] });
    for (const answers of [[], [{ id: 'choice', value: 'North' }], [{ id: 'choice', value: 'forged' }, { id: 'secret', value: 'fake-secret-value' }],
      [{ id: 'choice', value: 'North' }, { id: 'choice', value: 'South' }]]) {
      await expect(f.host.respond('s', owner, generation, request.token, { answers })).rejects.toThrow(/Invalid/);
    }
    await f.host.respond('s', owner, generation, request.token, { answers: [{ id: 'secret', value: 'fake-secret-value' }, { id: 'choice', value: 'South' }] });
    expect(f.child.sent.find(value => value.id === 'question')).toEqual({ id: 'question', result: { answers: {
      secret: { answers: ['fake-secret-value'] }, choice: { answers: ['South'] },
    } } });
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalled(), { interval: 1 });
    expect(JSON.stringify([f.snapshot(), f.publish.mock.calls])).not.toContain('fake-secret-value');
    await expect(f.host.respond('s', owner, generation, request.token, { answers: [] })).rejects.toThrow(/Stale/);
  });

  it('projects only public settings and suppresses raw reasoning, question tool arguments and secret outputs', async () => {
    const f = fixture();
    f.prepare.mockImplementation(child => child.handlers.set('thread/start', () => ({ ...opened(),
      config: { apiKey: 'fake-config-secret' }, auth: { accessToken: 'fake-auth-secret' },
    })));
    await f.start(); f.active();
    const notify = (method: string, extra: Json) => f.child.record({ method, params: { threadId, turnId, ...extra } });
    notify('item/reasoning/textDelta', { itemId: 'reasoning', contentIndex: 0, delta: 'fake-private-reasoning' });
    notify('item/completed', { item: { type: 'reasoning', id: 'reasoning', summary: ['Public summary'], content: ['fake-raw-reasoning'] } });
    notify('item/completed', { item: { type: 'functionCallOutput', id: 'secret-output', name: 'request_user_input', namespace: null,
      output: 'fake-answer-secret' } });
    notify('item/completed', { item: { type: 'dynamicToolCall', id: 'secret-tool', namespace: null, tool: 'ask_user',
      arguments: { secret: 'fake-argument-secret' }, status: 'completed', contentItems: [{ type: 'inputText', text: 'fake-tool-secret' }], success: true, durationMs: 1 } });
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalled(), { interval: 1 });
    const serialized = JSON.stringify([f.snapshot(), f.publish.mock.calls]);
    expect(serialized).toContain('Public summary');
    for (const secret of ['fake-config-secret', 'fake-auth-secret', 'fake-private-reasoning', 'fake-raw-reasoning', 'fake-answer-secret', 'fake-argument-secret', 'fake-tool-secret']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('invalidates resolved, completed and closed tokens, including answers queued behind a write', async () => {
    const f = fixture(); const { generation } = await f.start(); f.active();
    f.child.record({ id: 31, method: 'item/tool/requestUserInput', params: questions() });
    const token = f.snapshot().projection.requests[0].token;
    f.child.record({ method: 'serverRequest/resolved', params: { threadId: otherThread, requestId: 31 } });
    expect(f.snapshot().projection.requests).toHaveLength(1);
    f.child.record({ method: 'serverRequest/resolved', params: { threadId, requestId: 31 } });
    await expect(f.host.respond('s', owner, generation, token, { answers: [] })).rejects.toThrow(/Stale/);
    f.child.holdWrite('turn/steer');
    const steer = f.host.prompt('s', owner, generation, 'Hold transport', turnId);
    await waitForRequest(f.child, 'turn/steer');
    f.child.record({ id: 32, method: 'item/commandExecution/requestApproval', params: command() });
    const queuedToken = f.snapshot().projection.requests[0].token;
    const answer = f.host.respond('s', owner, generation, queuedToken, { decision: 'allow' });
    const rejected = expect(answer).rejects.toThrow(/Stale/);
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    f.child.releaseWrite(); await steer; await rejected;
    expect(f.child.sent.some(value => value.id === 32)).toBe(false);
    f.child.record({ method: 'turn/started', params: { threadId, turn: turn(nextTurn) } });
    f.child.record({ id: 33, method: 'item/tool/requestUserInput', params: { ...questions(), turnId: nextTurn } });
    const closedToken = f.snapshot().projection.requests[0].token;
    await f.host.stop('s', owner);
    await expect(f.host.respond('s', owner, generation, closedToken, { answers: [] })).rejects.toThrow(/Unauthorized|Stale/);
    expect(f.child.sent.some(value => value.id === 33)).toBe(false);
  });

  it('fails closed on duplicate incoming IDs rather than choosing an approval owner', async () => {
    const f = fixture(); await f.start(); f.active();
    for (let i = 0; i < 2; i++) f.child.record({ id: 41, method: 'item/commandExecution/requestApproval', params: command() });
    await vi.waitFor(() => expect(f.host.pendingCount).toBe(0), { interval: 1 });
    expect(f.snapshot()).toMatchObject({ phase: 'failed', projection: { requests: [] } });
    expect(f.child.sent.some(value => value.id === 41)).toBe(false);
  });
});

const modelPreferences = (patch: Partial<NativeModelPreferences> = {}): NativeModelPreferences => ({
  favorites: [], hidden: [], recent: [], remember: true, levels: {}, ...patch,
});
const savedModelKey = nativeModelKey('codex', 'saved-model');
const providerModelKey = nativeModelKey('codex', 'fixture-model');

describe('Codex local model preferences', () => {
  it('validates an exact saved model before going live and applies it to the first turn without changing permissions', async () => {
    const f = fixture(modelPreferences({ defaultModel: savedModelKey, levels: { [savedModelKey]: 'low' } }));
    f.prepare.mockImplementation(child => child.handlers.set('model/list', () => undefined));
    const launch = f.start();
    await vi.waitFor(() => expect(f.children).toHaveLength(1), { interval: 1 });
    const request = await waitForRequest(f.child, 'model/list');
    expect(f.snapshot().phase).toBe('starting');
    f.child.reply(request, { data: [model(), model({ model: 'saved-model' })], nextCursor: null });
    const snapshot = await launch;
    expect(snapshot).toMatchObject({ phase: 'live', projection: { model: 'saved-model', effort: 'low',
      approvalPolicy: 'on-request', reviewer: 'user', sandbox: expect.stringContaining('workspaceWrite') } });
    expect(f.child.request('thread/start').params).toEqual({ cwd: target.cwd });
    expect(request.params).toMatchObject({ includeHidden: false });
    expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.prompt('s', owner, snapshot.generation, 'Begin');
    expect(f.child.request('turn/start').params).toMatchObject({ model: 'saved-model', effort: 'low' });
  });

  it('re-reads preferences for a fresh conversation selected with New', async () => {
    const preferences = modelPreferences({ defaultModel: savedModelKey });
    const f = fixture(preferences);
    f.prepare.mockImplementation(child => child.handlers.set('model/list', () => ({ data: [model(), model({ model: 'saved-model' })], nextCursor: null })));
    const { generation } = await f.start();
    preferences.defaultModel = providerModelKey; preferences.levels[providerModelKey] = 'low';
    const authorize = vi.fn(async () => {});
    await f.host.switchThread('s', owner, generation, 'new', undefined, authorize);
    const replacement = f.snapshot();
    expect(replacement.generation).not.toBe(generation);
    expect(replacement).toMatchObject({ phase: 'live', projection: { model: 'fixture-model', effort: 'low' } });
    expect(f.modelPreferences).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenCalledTimes(2);
    await f.host.prompt('s', owner, replacement.generation, 'Begin');
    expect(f.child.request('turn/start').params).toMatchObject({ model: 'fixture-model', effort: 'low' });
  });

  it.each(['missing', 'catalog-id', 'hidden', 'catalog-error'])('silently keeps agent defaults when the saved model is %s', async scenario => {
    const key = nativeModelKey('codex', scenario === 'catalog-id' ? 'catalog-id' : 'saved-model');
    const f = fixture(modelPreferences({ defaultModel: key }));
    f.prepare.mockImplementation(child => child.handlers.set('model/list', request => {
      if (scenario === 'catalog-error') {
        child.record({ id: request.id, error: { code: -32000, message: 'Catalog unavailable' } }); return undefined;
      }
      return { data: [model(), ...(scenario === 'hidden' ? [model({ model: 'saved-model', hidden: true })] : [])], nextCursor: null };
    }));
    const snapshot = await f.start();
    expect(snapshot).toMatchObject({ phase: 'live', projection: { model: 'fixture-model', effort: 'medium' } });
    expect(snapshot.error).toBeUndefined(); expect(snapshot.projection.notice).toBeUndefined();
    await f.host.prompt('s', owner, snapshot.generation, 'Begin');
    expect(f.child.request('turn/start').params).not.toHaveProperty('model');
    expect(f.child.request('turn/start').params).not.toHaveProperty('effort');
    expect(f.recordModel).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'saved model with remembering off', saved: true, remember: false, level: 'low', effort: 'medium' },
    { label: 'saved model with unsupported effort', saved: true, remember: true, level: 'xhigh', effort: 'medium' },
    { label: 'agent default with supported effort', saved: false, remember: true, level: 'low', effort: 'low' },
    { label: 'agent default with unsupported effort', saved: false, remember: true, level: 'xhigh', effort: 'medium' },
  ])('uses only compatible enabled effort for $label', async ({ saved, remember, level, effort }) => {
    const key = saved ? savedModelKey : providerModelKey;
    const f = fixture(modelPreferences({ defaultModel: saved ? savedModelKey : nativeModelKey('codex', 'unavailable'), remember, levels: { [key]: level } }));
    f.prepare.mockImplementation(child => child.handlers.set('model/list', () => ({ data: [model(), model({ model: 'saved-model' })], nextCursor: null })));
    const snapshot = await f.start();
    expect(snapshot.projection).toMatchObject({ model: saved ? 'saved-model' : 'fixture-model', effort });
    await f.host.prompt('s', owner, snapshot.generation, 'Begin');
    if (saved || effort === 'low') expect(f.child.request('turn/start').params.effort).toBe(effort);
    else expect(f.child.request('turn/start').params).not.toHaveProperty('effort');
  });

  it('remembers effort for the agent default without requiring a saved default model', async () => {
    const f = fixture(modelPreferences({ levels: { [providerModelKey]: 'low' } }));
    const snapshot = await f.start();
    expect(snapshot.projection).toMatchObject({ model: 'fixture-model', effort: 'low' });
    await f.host.prompt('s', owner, snapshot.generation, 'Begin');
    expect(f.child.request('turn/start').params).toMatchObject({ model: 'fixture-model', effort: 'low' });
  });

  it.each([
    undefined, modelPreferences(),
    modelPreferences({ favorites: [providerModelKey], hidden: [providerModelKey], recent: [providerModelKey] }),
    modelPreferences({ levels: { [savedModelKey]: 'low' } }),
    modelPreferences({ remember: false, levels: { [providerModelKey]: 'low' } }),
  ])('does not query the catalog for irrelevant preferences %#', async preferences => {
    const f = fixture(preferences); await f.start();
    expect(f.child.request('model/list')).toBeUndefined();
  });

  it.each(['resume', 'fork'] as const)('leaves %s settings and reattachment unchanged', async action => {
    const f = fixture(modelPreferences({ defaultModel: savedModelKey, levels: { [providerModelKey]: 'low' } }));
    const snapshot = await f.host.start('s', owner, target, async () => {}, action === 'resume' ? { sessionId: threadId } : {}, action === 'fork' ? threadId : undefined);
    expect(snapshot.projection).toMatchObject({ model: 'fixture-model', effort: 'medium' });
    expect(f.child.request('model/list')).toBeUndefined();
    expect(f.modelPreferences).not.toHaveBeenCalled();
    f.host.attach('s', owner); await f.start();
    expect(f.modelPreferences).not.toHaveBeenCalled();
    await f.host.prompt('s', owner, snapshot.generation, 'Continue');
    expect(f.child.request('turn/start').params).not.toHaveProperty('model');
    expect(f.child.request('turn/start').params).not.toHaveProperty('effort');
  });

  it('records a switch as recent without adopting the previous model’s compatible effort', async () => {
    const f = fixture(modelPreferences({ defaultModel: savedModelKey }));
    f.prepare.mockImplementation(child => child.handlers.set('model/list', () => ({ data: [model(), model({ model: 'saved-model' })], nextCursor: null })));
    const { generation } = await f.start();
    f.host.configure('s', owner, generation, 'fixture-model', 'medium');
    expect(f.recordModel).toHaveBeenLastCalledWith(providerModelKey, undefined);
    f.host.configure('s', owner, generation, 'fixture-model', 'low');
    expect(f.recordModel).toHaveBeenLastCalledWith(providerModelKey, 'low');
  });

  it('records only validated user choices and never overrides explicit effort with a remembered level', async () => {
    const f = fixture(modelPreferences({ levels: { [providerModelKey]: 'low' } }));
    const { generation } = await f.start();
    expect(() => f.host.configure('s', owner, generation, 'catalog-id')).toThrow('Invalid');
    expect(() => f.host.configure('s', owner, generation, 'fixture-model', 'xhigh')).toThrow('Invalid');
    expect(() => f.host.configure('s', { ...owner, webContentsId: 2 }, generation, 'fixture-model')).toThrow('Unauthorized');
    expect(() => f.host.configure('s', owner, 'stale', 'fixture-model')).toThrow('Stale');
    expect(f.recordModel).not.toHaveBeenCalled();
    f.host.configure('s', owner, generation, 'fixture-model', 'medium');
    expect(f.snapshot().projection.effort).toBe('medium');
    expect(f.recordModel).toHaveBeenLastCalledWith(providerModelKey, 'medium');
    f.host.configure('s', owner, generation, 'fixture-model');
    expect(f.recordModel).toHaveBeenLastCalledWith(providerModelKey, undefined);
    expect(f.recordModel).toHaveBeenCalledTimes(2);
    await f.host.prompt('s', owner, generation, 'Begin');
    expect(f.child.request('turn/start').params).toMatchObject({ model: 'fixture-model', effort: 'medium' });
    expect(() => f.host.configure('s', owner, generation, 'fixture-model', 'low')).toThrow('Invalid');
    expect(f.recordModel).toHaveBeenCalledTimes(2);
  });

  it('cannot go live after shutdown cancels preference validation', async () => {
    const f = fixture(modelPreferences({ defaultModel: savedModelKey }));
    f.prepare.mockImplementation(child => child.handlers.set('model/list', () => undefined));
    const launch = f.start(), outcome = expect(launch).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(f.children).toHaveLength(1), { interval: 1 });
    await waitForRequest(f.child, 'model/list');
    await f.host.stop('s', owner); await outcome;
    expect(f.snapshot().phase).not.toBe('live');
    expect(f.host.pendingCount).toBe(0);
    expect(f.child.request('turn/start')).toBeUndefined();
  });
});

describe('Codex exact conversations and launch ownership', () => {
  it('rejects terminal-style non-UUID handles before launch and refuses a busy destination without dropping the current tab', async () => {
    const f = fixture();
    await expect(f.host.start('s', owner, target, async () => {}, { sessionId: 'thread-saved' })).rejects.toThrow(/Invalid/);
    expect(f.spawn).not.toHaveBeenCalled();
    const { generation } = await f.start();
    const original = f.child;
    original.handlers.set('thread/list', () => ({ data: [thread(otherThread)], nextCursor: null }));
    const context = { generation, conversation: threadId };
    expect(await f.host.recent('s', owner, context, false)).toHaveLength(1);
    await f.host.start('other', { windowId: 'win-other', webContentsId: 2 }, target, async () => {}, { sessionId: otherThread });
    await expect(f.host.resumeRecent('s', owner, context, otherThread, async () => {})).rejects.toThrow(/writer/);
    expect(original.child.stdin.writableEnded).toBe(false);
    expect(f.snapshot()).toMatchObject({ generation, phase: 'live' });
    expect(await f.host.recent('s', owner, context, false)).toEqual([]);
  });

  it('reserves an exact resume before authorization, hydrates it and never supplies cwd on resume', async () => {
    const f = fixture(); const gate = deferred();
    const launch = f.host.start('s', owner, target, () => gate.promise, { sessionId: threadId });
    await expect(f.host.start('other', owner, target, async () => {}, { sessionId: threadId.toUpperCase() })).rejects.toThrow(/writer/);
    expect(f.spawn).not.toHaveBeenCalled();
    gate.resolve(); const snapshot = await launch;
    expect(f.child.request('thread/resume').params).toEqual({ threadId, excludeTurns: true });
    expect(f.child.sent.some(value => value.method === 'thread/start')).toBe(false);
    expect(snapshot).toMatchObject({ sessionId: threadId, projection: { threadId, entries: [expect.objectContaining({ complete: true })] } });
    expect(f.child.sent.filter(value => value.method === 'thread/read')).toHaveLength(2);
    await f.host.stop('s', owner);
    await expect(f.host.start('other', owner, target, async () => {}, { restart: true, sessionId: threadId })).resolves.toMatchObject({ sessionId: threadId });
  });

  it.each(['missing', 'wrong-folder', 'wrong-id', 'active', 'empty-history'])('refuses %s resume without falling back to a new conversation', async scenario => {
    const f = fixture();
    f.prepare.mockImplementation(child => {
      if (scenario === 'missing') child.handlers.set('thread/read', request => { child.record({ id: request.id, error: { code: -32000, message: 'Thread unavailable' } }); return undefined; });
      if (scenario === 'wrong-folder') child.handlers.set('thread/read', () => ({ thread: thread(threadId, { cwd: otherFolder }) }));
      if (scenario === 'wrong-id') child.handlers.set('thread/read', () => ({ thread: thread(otherThread) }));
      if (scenario === 'active') child.handlers.set('thread/read', () => ({ thread: thread(threadId, { status: { type: 'active', activeFlags: [] } }) }));
      if (scenario === 'empty-history') child.handlers.set('thread/turns/list', () => ({ data: [], nextCursor: null }));
    });
    await expect(f.host.start('s', owner, target, async () => {}, { sessionId: threadId })).rejects.toThrow(scenario === 'wrong-folder' ? 'different folder' : undefined);
    await vi.waitFor(() => expect(f.host.pendingCount).toBe(0), { interval: 1 });
    expect(f.child.sent.some(value => value.method === 'thread/start')).toBe(false);
    expect(f.snapshot().phase).toBe('failed');
  });

  it('cancels partial discovery before spawn and refuses restart until deferred cleanup completes', async () => {
    const f = fixture(); const gate = deferred<NativeTarget>();
    f.resolveTarget.mockImplementation(() => gate.promise);
    const launch = f.host.start('s', owner, { host: 'context', cwd: target.cwd }, async () => {});
    const rejected = expect(launch).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(f.resolveTarget).toHaveBeenCalled(), { interval: 1 });
    await f.host.stop('s', owner); gate.resolve(target); await rejected;
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.host.pendingCount).toBe(0);
    await f.host.start('s', owner, target, async () => {}, { restart: true });
    const cleanup = deferred();
    f.force.mockImplementationOnce(async () => cleanup.promise);
    const stopping = f.host.stop('s', owner, false);
    await vi.waitFor(() => expect(f.force).toHaveBeenCalled(), { interval: 1 });
    await expect(f.host.start('s', owner, target, async () => {}, { restart: true })).rejects.toThrow(/safely closed/);
    expect(f.host.pendingCount).toBe(1);
    cleanup.resolve(); await stopping;
    expect(f.host.pendingCount).toBe(0);
  });

  it('cleans a child spawned before initialization fails, and closeOwner cancels an outstanding authorization', async () => {
    const f = fixture();
    f.prepare.mockImplementationOnce(child => child.handlers.set('initialize', request => {
      child.record({ id: request.id, error: { code: -32000, message: 'Fixture handshake failure' } }); return undefined;
    }));
    await expect(f.start()).rejects.toThrow(/handshake failure/);
    await vi.waitFor(() => expect(f.host.pendingCount).toBe(0), { interval: 1 });
    expect(f.child.child.stdin.writableEnded).toBe(true);
    expect(f.force).toHaveBeenCalledTimes(1);
    expect(f.snapshot().phase).toBe('failed');
    const authorize = deferred();
    const launch = f.host.start('waiting', owner, target, () => authorize.promise);
    const rejected = expect(launch).rejects.toThrow(/cancelled/);
    await f.host.closeOwner({ ...owner, webContentsId: 2 });
    expect(f.host.attach('waiting', owner).phase).toBe('starting');
    await f.host.closeOwner(owner); authorize.resolve(); await rejected;
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.host.pendingCount).toBe(0);
  });

  it('retains the writer reservation across failed cleanup and releases it only after successful cleanup', async () => {
    const f = fixture(); await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    f.force.mockRejectedValueOnce(new Error('Fixture cleanup failure'));
    await expect(f.host.stop('s', owner, false)).rejects.toThrow(/cleanup failure/);
    await expect(f.host.start('other', owner, target, async () => {}, { sessionId: threadId })).rejects.toThrow(/writer/);
    await f.host.stop('s', owner, false);
    await expect(f.host.start('other', owner, target, async () => {}, { restart: true, sessionId: threadId })).resolves.toMatchObject({ sessionId: threadId });
  });

  it('filters models/history, sends selected model effort only on a new turn, and forks into a new generation', async () => {
    const f = fixture(); const { generation } = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    f.child.handlers.set('model/list', () => ({ data: [model(), model({ model: 'hidden-model', hidden: true })], nextCursor: null }));
    const models = await f.host.models('s', owner, generation);
    expect(models).toEqual([{ id: 'fixture-model', name: 'Fixture model', efforts: ['low', 'medium'], defaultEffort: 'medium' }]);
    expect(() => f.host.configure('s', owner, generation, 'catalog-id')).toThrow(/Invalid/);
    expect(() => f.host.configure('s', owner, generation, 'fixture-model', 'xhigh')).toThrow(/Invalid/);
    f.host.configure('s', owner, generation, 'fixture-model', 'low');
    await f.host.prompt('s', owner, generation, 'Begin');
    expect(f.child.request('turn/start').params).toMatchObject({ model: 'fixture-model', effort: 'low' });
    expect(() => f.host.configure('s', owner, generation, 'fixture-model')).toThrow(/Invalid/);
    await expect(f.host.switchThread('s', owner, generation, 'fork', undefined, async () => {})).rejects.toThrow(/busy/);
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    f.child.handlers.set('thread/list', () => ({ data: [thread(otherThread), thread(forkId, { cwd: 'C:\\elsewhere' }), thread(forkId, { parentThreadId: threadId })], nextCursor: null }));
    const context = { generation, conversation: threadId };
    expect(await f.host.recent('s', owner, context, false)).toEqual([{ id: otherThread, title: 'Fixture conversation', cwd: target.cwd.toLowerCase(), updatedAt: 2000 }]);
    await expect(f.host.resumeRecent('s', owner, context, forkId, async () => {})).rejects.toThrow(/Invalid/);
    const oldChild = f.child;
    await f.host.switchThread('s', owner, generation, 'fork', threadId, async () => {});
    const replacement = f.snapshot();
    expect(replacement.generation).not.toBe(generation);
    expect(replacement).toMatchObject({ phase: 'live', sessionId: forkId, projection: { threadId: forkId, model: 'fixture-model', effort: 'low' } });
    expect(oldChild.child.stdin.writableEnded).toBe(true);
    expect(f.child.request('thread/fork').params).toEqual({ threadId, excludeTurns: true });
    expect(f.child.sent.some(value => value.method === 'turn/start')).toBe(false);
    await expect(f.host.prompt('s', owner, generation, 'stale')).rejects.toThrow(/Stale/);
    const before = f.snapshot();
    oldChild.child.stdout.emit('data', Buffer.from('{"method":"turn/started","params":{"threadId":"ignored"}}\n'));
    oldChild.child.emit('close', 0);
    expect(f.snapshot()).toEqual(before);
    await f.host.prompt('s', owner, replacement.generation, 'Continue the fork');
    expect(f.child.request('turn/start').params).toMatchObject({ model: 'fixture-model', effort: 'low' });
  });
});

const branchUser = (id: string, text = id) => ({ type: 'userMessage', id, content: [{ type: 'text', text, text_elements: [] }] });
const branchReply = (id: string) => ({ type: 'agentMessage', id, text: id, phase: 'final_answer' });
const branchHistory = [turn(turnId, 'completed', [branchUser('prompt-1'), branchReply('reply-1')]),
  turn(nextTurn, 'completed', [branchUser('prompt-2', 'Restore the full prompt'), branchReply('reply-2')])];
const branchContext = (f: ReturnType<typeof fixture>) => ({ generation: f.snapshot().generation, conversation: threadId });
const branchPages = (child: ReturnType<typeof fakeChild>, forkTurns = branchHistory.slice(0, 1)) => {
  child.handlers.set('thread/turns/list', request => ({ data: request.params.threadId === threadId ? branchHistory : forkTurns, nextCursor: null }));
};

describe('Codex empty-tab history', () => {
  const context = (f: ReturnType<typeof fixture>) => ({ generation: f.snapshot().generation, conversation: f.snapshot().projection.threadId! });

  it('lists only persisted same-folder choices by default, excludes self/active rows and keeps main-owned copies', async () => {
    const f = fixture(); await f.start(); const ctx = context(f);
    f.child.handlers.set('thread/list', () => ({ data: [thread(), thread(otherThread), thread(forkId, { cwd: otherFolder }),
      thread(turnId, { status: { type: 'active' } })], nextCursor: null }));
    const current = await f.host.recent('s', owner, ctx, false);
    expect(current).toEqual([{ id: otherThread, title: 'Fixture conversation', cwd: target.cwd.toLowerCase(), updatedAt: 2000 }]);
    current[0].id = forkId; current[0].cwd = otherFolder;
    await expect(f.host.resumeRecent('s', owner, ctx, forkId, async () => {})).rejects.toThrow(/selection/);
    const all = await f.host.recent('s', owner, ctx, true);
    expect(all.map(item => item.id)).toEqual([otherThread, forkId]);
    expect(all[1].cwd).toBe(otherFolder.toLowerCase());
    await f.host.recent('s', owner, ctx, false);
    await expect(f.host.resumeRecent('s', owner, ctx, forkId, async () => {})).rejects.toThrow(/selection/);
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it('does not reserve the composer while a metadata read waits for the server', async () => {
    const f = fixture(); await f.start(); const ctx = context(f);
    f.child.handlers.set('thread/list', () => undefined);
    const listing = f.host.recent('s', owner, ctx, false).catch(error => error);
    const request = await waitForRequest(f.child, 'thread/list');
    await f.host.prompt('s', owner, ctx.generation, 'Keep my prompt');
    f.child.reply(request, { data: [thread(otherThread)], nextCursor: null });
    expect(await listing).toBeInstanceOf(Error);
    expect(f.child.request('turn/start').params.input[0].text).toBe('Keep my prompt');
    expect(f.snapshot().projection.turnId).toBe(turnId);
  });

  it('rejects unauthorized, stale and busy sources but allows history from a saved idle conversation', async () => {
    const f = fixture(); await f.start(); const ctx = context(f);
    await expect(f.host.recent('s', { ...owner, webContentsId: 99 }, ctx, true)).rejects.toThrow(/owner/);
    await expect(f.host.recent('s', owner, { ...ctx, conversation: otherThread }, true)).rejects.toThrow(/context/);
    await f.host.start('saved', owner, target, async () => {}, { sessionId: otherThread });
    const saved = f.host.attach('saved', owner);
    await expect(f.host.recent('saved', owner, { generation: saved.generation, conversation: otherThread }, true)).resolves.toEqual([]);
    expect(f.children[0].request('thread/list')).toBeUndefined();
    f.children[0].record({ method: 'turn/started', params: { threadId, turn: turn() } });
    await expect(f.host.recent('s', owner, ctx, true)).rejects.toThrow(/context|busy/);
  });

  it('replaces an occupied idle surface with a main-listed session while preserving the original persisted thread', async () => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const child = f.child, ctx = { generation: original.generation, conversation: threadId };
    expect(original.projection.entries.length).toBeGreaterThan(0);
    expect(await f.host.recent('s', owner, ctx, false)).toMatchObject([{ id: otherThread }]);
    await f.host.resumeRecent('s', owner, ctx, otherThread, async () => {});
    expect(child.child.stdin.writableEnded).toBe(true);
    expect(f.snapshot()).toMatchObject({ phase: 'live', sessionId: otherThread, projection: { threadId: otherThread } });
    expect(f.child.request('thread/start')).toBeUndefined();
    expect(f.child.request('turn/start')).toBeUndefined();
    await expect(f.host.start('original-again', owner, target, async () => {}, { sessionId: threadId })).resolves.toMatchObject({ sessionId: threadId });
  });

  it('refuses late settled history and pending approvals before replacing an occupied source', async () => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const child = f.child, ctx = { generation: original.generation, conversation: threadId }, gate = deferred();
    await f.host.recent('s', owner, ctx, false);
    const pending = f.host.resumeRecent('s', owner, ctx, otherThread, () => gate.promise);
    child.record({ method: 'turn/started', params: { threadId, turn: turn(nextTurn) } });
    child.record({ method: 'item/completed', params: { threadId, turnId: nextTurn, item: { type: 'agentMessage', id: 'late', text: 'Late reply' } } });
    child.record({ method: 'turn/completed', params: { threadId, turn: turn(nextTurn, 'completed') } });
    gate.resolve(); await expect(pending).rejects.toThrow(/Stale/);
    expect(child.child.stdin.writableEnded).toBe(false);
    const approvalTurn = '01900000-0000-7000-8000-000000000013';
    child.record({ method: 'turn/started', params: { threadId, turn: turn(approvalTurn) } });
    child.record({ id: 700, method: 'item/commandExecution/requestApproval', params: command({ turnId: approvalTurn }) });
    await expect(f.host.recent('s', owner, { ...ctx, turnId: approvalTurn }, false)).rejects.toThrow(/busy/);
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: 'resume', thread: otherThread }, { action: 'new', thread: threadId }, { action: 'fork', thread: otherThread },
  ])('rejects obsolete or malformed switch calls before authorization: %j', async ({ action, thread }) => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    if (action === 'resume') await f.host.recent('s', owner, { generation: original.generation, conversation: threadId }, false);
    const child = f.child, authorize = vi.fn(async () => {}), sent = child.sent.length;
    await expect(f.host.switchThread('s', owner, original.generation, action as 'new' | 'fork', thread, authorize)).rejects.toThrow(/Invalid/);
    expect(authorize).not.toHaveBeenCalled();
    expect(child.sent).toHaveLength(sent);
    expect(child.child.stdin.writableEnded).toBe(false);
    expect(f.snapshot()).toMatchObject({ generation: original.generation, sessionId: threadId, phase: 'live' });
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['new', 'fork'] as const)('rejects unauthorized and stale %s calls before authorization or shutdown', async action => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const authorize = vi.fn(async () => {});
    await expect(f.host.switchThread('s', { ...owner, webContentsId: 99 }, original.generation, action, undefined, authorize)).rejects.toThrow(/owner/);
    await expect(f.host.switchThread('s', owner, 'stale-generation', action, undefined, authorize)).rejects.toThrow(/Stale/);
    expect(authorize).not.toHaveBeenCalled();
    expect(f.child.child.stdin.writableEnded).toBe(false);
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['new', 'fork'] as const)('releases the %s switch guard after rejected authorization so the original generation can still prompt', async action => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const child = f.child;
    await expect(f.host.switchThread('s', owner, original.generation, action, undefined, async () => { throw Error('Locked'); })).rejects.toThrow('Locked');
    expect(f.snapshot()).toMatchObject({ generation: original.generation, sessionId: threadId, phase: 'live' });
    expect(child.child.stdin.writableEnded).toBe(false);
    await f.host.prompt('s', owner, original.generation, 'Continue my original conversation');
    expect(child.request('turn/start').params).toMatchObject({ threadId, input: [{ type: 'text', text: 'Continue my original conversation', text_elements: [] }] });
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['new', 'fork'] as const)('authorizes %s before stopping and refuses a late active turn', async action => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const child = f.child, gate = deferred();
    const pending = f.host.switchThread('s', owner, original.generation, action, undefined, () => gate.promise);
    child.record({ method: 'turn/started', params: { threadId, turn: turn() } });
    gate.resolve(); await expect(pending).rejects.toThrow(/Stale|busy/);
    expect(child.child.stdin.writableEnded).toBe(false);
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['new', 'fork'] as const)('rejects %s after a late turn settles during authorization', async action => {
    const f = fixture();
    const original = await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const child = f.child, gate = deferred();
    const pending = f.host.switchThread('s', owner, original.generation, action, undefined, () => gate.promise);
    child.record({ method: 'turn/started', params: { threadId, turn: turn(nextTurn) } });
    child.record({ method: 'item/completed', params: { threadId, turnId: nextTurn, item: { type: 'agentMessage', id: 'late', text: 'Late reply' } } });
    child.record({ method: 'turn/completed', params: { threadId, turn: turn(nextTurn, 'completed') } });
    gate.resolve(); await expect(pending).rejects.toThrow(/Stale/);
    expect(child.child.stdin.writableEnded).toBe(false);
    expect(f.snapshot()).toMatchObject({ generation: original.generation, sessionId: threadId, phase: 'live' });
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it('advertises already-open same-window native sessions for focus, but never resumes them again', async () => {
    const f = fixture(); await f.start(); const ctx = context(f);
    await f.host.start('open', owner, target, async () => {}, { sessionId: otherThread });
    f.children[1].record({ method: 'turn/started', params: { threadId: otherThread, turn: turn() } });
    f.children[0].handlers.set('thread/list', () => ({ data: [thread(otherThread, { status: { type: 'active' } })], nextCursor: null }));
    expect(await f.host.recent('s', owner, ctx, true)).toEqual([expect.objectContaining({ id: otherThread, openSurfaceId: 'open' })]);
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, async () => {}, 'duplicate')).rejects.toThrow(/selection/);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it('does not advertise a native writer in another window', async () => {
    const f = fixture(); await f.start(); const ctx = context(f);
    await f.host.start('other-window', { windowId: 'win-other', webContentsId: 2 }, target, async () => {}, { sessionId: otherThread });
    expect(await f.host.recent('s', owner, ctx, true)).toEqual([]);
  });

  it('keeps WSL discovery on the exact distro and user', async () => {
    const f = fixture();
    const wsl: NativeTarget = { host: 'wsl', distro: 'Ubuntu', user: 'alice', cwd: '/srv/project' };
    f.prepare.mockImplementation(child => {
      child.handlers.set('thread/start', () => ({ ...opened(thread(threadId, { cwd: wsl.cwd })), cwd: wsl.cwd }));
      child.handlers.set('thread/read', request => ({ thread: thread(request.params.threadId, { cwd: wsl.cwd }) }));
      child.handlers.set('thread/resume', request => ({ ...opened(thread(request.params.threadId, { cwd: wsl.cwd })), cwd: wsl.cwd }));
      child.handlers.set('thread/list', () => ({ data: [], nextCursor: null }));
    });
    const source = await f.host.start('s', owner, wsl, async () => {});
    await f.host.start('same', owner, wsl, async () => {}, { sessionId: otherThread });
    await f.host.start('user', owner, { ...wsl, user: 'bob' }, async () => {}, { sessionId: forkId });
    await f.host.start('distro', owner, { ...wsl, distro: 'Debian' }, async () => {}, { sessionId: turnId });
    const choices = await f.host.recent('s', owner, { generation: source.generation, conversation: threadId }, true);
    expect(choices.map(item => item.openSurfaceId)).toEqual(['same']);
  });

  it('requires an exact main-listed choice and checks authorization before stopping the source', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), child = f.child;
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, async () => {})).rejects.toThrow(/selection/);
    await f.host.recent('s', owner, ctx, false);
    await expect(f.host.resumeRecent('s', owner, ctx, `${otherThread}\n`, async () => {})).rejects.toThrow(/selection/);
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, async () => { throw new Error('Locked'); })).rejects.toThrow('Locked');
    expect(child.child.stdin.writableEnded).toBe(false);
    expect(f.snapshot().generation).toBe(ctx.generation);
    expect(child.request('thread/read')).toBeUndefined();
  });

  it.each(['folder', 'metadata', 'active', 'empty', 'terminal'])('rechecks %s before stopping or replacing an empty tab', async failure => {
    const f = fixture(); await f.start(); const ctx = context(f), child = f.child;
    await f.host.recent('s', owner, ctx, false);
    if (failure === 'folder') child.handlers.set('thread/read', () => ({ thread: thread(otherThread, { cwd: otherFolder }) }));
    if (failure === 'metadata') child.handlers.set('thread/read', () => ({ thread: thread(otherThread, { updatedAt: 3 }) }));
    if (failure === 'active') child.handlers.set('thread/read', () => ({ thread: thread(otherThread, { status: { type: 'active' } }) }));
    if (failure === 'empty') child.handlers.set('thread/turns/list', () => ({ data: [], nextCursor: null }));
    const authorize = async () => { if (failure === 'terminal') f.terminalSessions.mockReturnValue([otherThread.toUpperCase()]); };
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, authorize)).rejects.toThrow();
    expect(child.child.stdin.writableEnded).toBe(false);
    expect(f.snapshot()).toMatchObject({ generation: ctx.generation, phase: 'live', sessionId: null });
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it('reserves the selected writer during authorization and safely restarts the same tab', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), original = f.child, gate = deferred();
    await f.host.recent('s', owner, ctx, false);
    const resumed = f.host.resumeRecent('s', owner, ctx, otherThread, () => gate.promise);
    await expect(f.host.start('racer', owner, target, async () => {}, { sessionId: otherThread })).rejects.toThrow(/writer/);
    gate.resolve(); await resumed;
    expect(original.child.stdin.writableEnded).toBe(true);
    expect(f.snapshot()).toMatchObject({ phase: 'live', sessionId: otherThread, projection: { threadId: otherThread } });
    expect(f.snapshot().generation).not.toBe(ctx.generation);
    expect(f.child.request('thread/resume').params).toEqual({ threadId: otherThread, excludeTurns: true });
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, async () => {})).rejects.toThrow(/Stale/);
  });

  it('opens a sibling at the original listed folder, without stopping or resetting the source/draft generation', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), original = f.child;
    original.handlers.set('thread/list', () => ({ data: [thread(otherThread, { cwd: otherFolder })], nextCursor: null }));
    original.handlers.set('thread/read', () => ({ thread: thread(otherThread, { cwd: otherFolder }) }));
    f.prepare.mockImplementation(child => {
      child.handlers.set('thread/read', () => ({ thread: thread(otherThread, { cwd: otherFolder }) }));
      child.handlers.set('thread/resume', () => ({ ...opened(thread(otherThread, { cwd: otherFolder })), cwd: otherFolder }));
    });
    await f.host.recent('s', owner, ctx, true);
    await f.host.resumeRecent('s', owner, ctx, otherThread, async () => {}, 'sibling');
    expect(original.child.stdin.writableEnded).toBe(false);
    expect(f.snapshot()).toMatchObject({ generation: ctx.generation, sessionId: null, projection: { entries: [] } });
    expect(f.host.attach('sibling', owner)).toMatchObject({ phase: 'live', sessionId: otherThread, target: { cwd: otherFolder.toLowerCase() } });
    expect(f.invocation).toHaveBeenLastCalledWith({ ...target, cwd: otherFolder.toLowerCase() });
    expect(f.child.request('thread/resume').params).toEqual({ threadId: otherThread, excludeTurns: true });
    await expect(f.host.start('duplicate', owner, target, async () => {}, { sessionId: otherThread })).rejects.toThrow(/writer/);
  });

  it('keeps the destination reservation through its own authorization after sibling handoff', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), gate = deferred();
    await f.host.recent('s', owner, ctx, false);
    let authorizations = 0;
    const authorize = vi.fn(() => ++authorizations === 2 ? gate.promise : Promise.resolve());
    const resumed = f.host.resumeRecent('s', owner, ctx, otherThread, authorize, 'sibling');
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(2), { interval: 1 });
    await expect(f.host.start('racer', owner, target, async () => {}, { sessionId: otherThread })).rejects.toThrow(/writer/);
    gate.resolve(); await resumed;
    expect(f.snapshot()).toMatchObject({ generation: ctx.generation, phase: 'live', sessionId: null });
    expect(f.host.attach('sibling', owner).sessionId).toBe(otherThread);
  });

  it('rejects a formerly listed selection once the source has begun an ordinary prompt', async () => {
    const f = fixture(); await f.start(); const ctx = context(f);
    await f.host.recent('s', owner, ctx, false);
    await f.host.prompt('s', owner, ctx.generation, 'Keep working here');
    const authorize = vi.fn(async () => {});
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, authorize, 'sibling')).rejects.toThrow(/context|busy/);
    expect(authorize).not.toHaveBeenCalled();
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it('rejects an occupied sibling after authorization instead of attaching or replacing it', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), original = f.child, gate = deferred();
    await f.host.recent('s', owner, ctx, false);
    const resumed = f.host.resumeRecent('s', owner, ctx, otherThread, () => gate.promise, 'occupied');
    await f.host.start('occupied', owner, target, async () => {}, { sessionId: forkId });
    gate.resolve(); await expect(resumed).rejects.toThrow(/already exists/);
    expect(original.child.stdin.writableEnded).toBe(false);
    expect(f.host.attach('occupied', owner).sessionId).toBe(forkId);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it('revalidates source ownership/liveness after destination discovery without spawning on stale source', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), invocation = deferred<Awaited<ReturnType<typeof f.invocation>>>();
    await f.host.recent('s', owner, ctx, false);
    f.invocation.mockImplementationOnce(() => invocation.promise);
    const resumed = f.host.resumeRecent('s', owner, ctx, otherThread, async () => {}, 'sibling');
    const rejected = expect(resumed).rejects.toThrow(/Stale|owner/);
    await vi.waitFor(() => expect(f.invocation).toHaveBeenCalledTimes(2), { interval: 1 });
    await f.host.stop('s', owner);
    invocation.resolve({ file: 'C:\\codex.exe', args: ['app-server'], cwd: target.cwd, env: {} });
    await rejected;
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it('rechecks terminal activity after destination invocation discovery before spawning', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), invocation = deferred<Awaited<ReturnType<typeof f.invocation>>>();
    await f.host.recent('s', owner, ctx, false);
    f.invocation.mockImplementationOnce(() => invocation.promise);
    const resumed = f.host.resumeRecent('s', owner, ctx, otherThread, async () => {}, 'sibling');
    const rejected = expect(resumed).rejects.toThrow(/terminal/);
    await vi.waitFor(() => expect(f.invocation).toHaveBeenCalledTimes(2), { interval: 1 });
    f.terminalSessions.mockReturnValue([otherThread]);
    invocation.resolve({ file: 'C:\\codex.exe', args: ['app-server'], cwd: target.cwd, env: {} });
    await rejected;
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.snapshot()).toMatchObject({ generation: ctx.generation, phase: 'live' });
  });

  it('never falls back to a new conversation if exact sibling resume fails', async () => {
    const f = fixture(); await f.start(); const ctx = context(f), original = f.child;
    await f.host.recent('s', owner, ctx, false);
    f.prepare.mockImplementation(child => child.handlers.set('thread/read', request => {
      child.record({ id: request.id, error: { code: -1, message: 'Thread disappeared' } }); return undefined;
    }));
    await expect(f.host.resumeRecent('s', owner, ctx, otherThread, async () => {}, 'sibling')).rejects.toThrow(/disappeared/);
    expect(f.snapshot().generation).toBe(ctx.generation);
    expect(original.child.stdin.writableEnded).toBe(false);
    expect(f.children[1].request('thread/start')).toBeUndefined();
  });
});

describe('Codex native commands and exact branches', () => {
  it('lists skills and dispatches native compact/structured skill input without forwarding slash text', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f);
    f.child.handlers.set('skills/list', () => ({ data: [{ cwd: target.cwd, skills: [
      { name: 'review', description: 'Review changes', path: 'C:\\skills\\review\\SKILL.md', enabled: true },
    ] }] }));
    expect(await f.host.commands('s', owner, context)).toEqual([
      { name: 'compact', description: 'Compact this conversation', source: 'Codex' },
      { name: 'skill:review', description: 'Review changes', source: 'Codex skill' },
    ]);
    await f.host.command('s', owner, context, '/compact');
    expect(f.child.request('thread/compact/start').params).toEqual({ threadId });
    expect(f.child.sent.filter(item => item.method === 'turn/start')).toHaveLength(0);
    await f.host.command('s', owner, context, '/skill:review inspect this');
    expect(f.child.request('turn/start').params.input).toEqual([
      { type: 'skill', name: 'review', path: 'C:\\skills\\review\\SKILL.md' }, { type: 'text', text: 'inspect this', text_elements: [] },
    ]);
    expect(f.child.request('turn/start').params.input.some((item: Json) => typeof item.text === 'string' && item.text.startsWith('/'))).toBe(false);
  });
  it('revalidates skills and rejects unknown commands, active turns and foreign context', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f);
    f.child.handlers.set('skills/list', () => ({ data: [{ cwd: target.cwd, skills: [] }] }));
    await expect(f.host.command('s', owner, context, '/skill:missing')).rejects.toThrow('missing');
    await expect(f.host.command('s', owner, context, '/compact instructions')).rejects.toThrow('Unsupported');
    await expect(f.host.command('s', owner, { ...context, conversation: otherThread }, '/compact')).rejects.toThrow('context');
    await expect(f.host.commands('s', { ...owner, webContentsId: 2 }, context)).rejects.toThrow('owner');
    f.active();
    await expect(f.host.command('s', owner, { ...context, turnId }, '/compact')).rejects.toThrow('busy');
    expect(f.child.request('thread/compact/start')).toBeUndefined();
    expect(f.child.request('turn/start')).toBeUndefined();
  });
  it('cancels a command when its context changes while skills discovery is pending', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f);
    f.child.handlers.set('skills/list', () => undefined);
    const pending = f.host.command('s', owner, context, '/skill:review');
    const outcome = expect(pending).rejects.toThrow('context');
    const request = await waitForRequest(f.child, 'skills/list'); f.active();
    f.child.reply(request, { data: [{ cwd: target.cwd, skills: [{ name: 'review', description: 'Review', path: 'C:\\skills\\review\\SKILL.md', enabled: true }] }] });
    await outcome;
    expect(f.child.request('turn/start')).toBeUndefined();
  });
  it.each([['s', 'prompt-1'], ['adjacent', 'reply-1']])('keeps the active model and effort in %s when defaults change', async (destination, entryId) => {
    const prefs = modelPreferences({ defaultModel: savedModelKey, levels: { [savedModelKey]: 'low' } });
    const f = fixture(prefs);
    f.prepare.mockImplementation(child => child.handlers.set('model/list', () => ({ data: [model({ model: 'saved-model' })], nextCursor: null })));
    await f.start(); prefs.defaultModel = providerModelKey;
    branchPages(f.child); f.prepare.mockImplementation(child => branchPages(child));
    f.child.handlers.set('thread/start', () => opened(thread(forkId, { status: { type: 'idle' } })));
    f.child.handlers.set('thread/unsubscribe', () => ({ status: 'unsubscribed' }));
    const result = await f.host.branch('s', owner, { ...branchContext(f), entryId, destination }, async () => {});
    expect(f.host.attach(destination, owner).projection).toMatchObject({ model: 'saved-model', effort: 'low' });
    expect(f.modelPreferences).toHaveBeenCalledOnce();
    await f.host.prompt(destination, owner, result.generation, 'Continue');
    expect(f.children.at(-1)!.request('turn/start').params).toMatchObject({ model: 'saved-model', effort: 'low' });
  });
  it.each(['s', 'adjacent'])('preserves a resumed chat’s effective model before its first prompt in %s', async destination => {
    const f = fixture();
    const prepare = (child: ReturnType<typeof fakeChild>) => {
      branchPages(child);
      child.handlers.set('thread/resume', () => ({ ...opened(), model: 'resumed', reasoningEffort: 'low' }));
      child.handlers.set('thread/start', () => opened(thread(forkId, { status: { type: 'idle' } })));
      child.handlers.set('thread/unsubscribe', () => ({ status: 'unsubscribed' }));
    };
    f.prepare.mockImplementation(prepare);
    await f.host.start('s', owner, target, async () => {}, { sessionId: threadId });
    const result = await f.host.branch('s', owner, { ...branchContext(f), entryId: 'prompt-1', destination }, async () => {});
    expect(f.host.attach(destination, owner).projection).toMatchObject({ model: 'resumed', effort: 'low' });
    await f.host.prompt(destination, owner, result.generation, 'New first prompt');
    expect(f.children.at(-1)!.request('turn/start').params).toMatchObject({ model: 'resumed', effort: 'low' });
  });
  it('rewinds only after verified fork hydration, restores a prompt draft, and ignores old-thread events', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f); branchPages(f.child);
    await f.host.models('s', owner, context.generation); f.host.configure('s', owner, context.generation, 'fixture-model', 'low');
    f.child.handlers.set('thread/unsubscribe', () => ({ status: 'unsubscribed' }));
    const result = await f.host.branch('s', owner, { ...context, entryId: 'prompt-2', destination: 's' }, async () => {});
    expect(result).toMatchObject({ conversation: forkId, draft: { text: 'Restore the full prompt' } });
    expect(result.generation).not.toBe(context.generation);
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.child.request('thread/fork').params).toEqual({ threadId, lastTurnId: turnId, excludeTurns: true });
    expect(f.snapshot()).toMatchObject({ generation: result.generation, sessionId: forkId, projection: { threadId: forkId, model: 'fixture-model', effort: 'low' } });
    expect(f.snapshot().projection.entries.map(entry => entry.id)).toEqual(['prompt-1', 'reply-1']);
    expect(f.snapshot().projection.entries.map(entry => entry.branch)).toEqual(['prompt', 'reply']);
    const before = f.snapshot(); f.active(); expect(f.snapshot()).toEqual(before);
    await expect(f.host.prompt('s', owner, context.generation, 'stale')).rejects.toThrow('Stale');
    expect(f.child.request('turn/start')).toBeUndefined();
  });
  it('forks an adjacent destination through the selected reply without touching the original generation', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f); branchPages(f.child);
    await f.host.models('s', owner, context.generation); f.host.configure('s', owner, context.generation, 'fixture-model', 'low');
    f.prepare.mockImplementation(child => branchPages(child));
    const result = await f.host.branch('s', owner, { ...context, entryId: 'reply-1', destination: 'adjacent' }, async () => {});
    expect(result).toMatchObject({ conversation: forkId }); expect(result.draft).toBeUndefined();
    expect(f.snapshot()).toMatchObject({ generation: context.generation, projection: { threadId } });
    expect(f.host.attach('adjacent', owner)).toMatchObject({ generation: result.generation, projection: { threadId: forkId, model: 'fixture-model', effort: 'low' } });
    expect(f.children[0].request('thread/fork')).toBeUndefined();
    expect(f.children[1].request('thread/fork').params).toEqual({ threadId, lastTurnId: turnId, excludeTurns: true });
    expect(f.children.every(child => !child.request('turn/start'))).toBe(true);
  });
  it('uses a fresh empty thread before the first prompt and does not advertise an unused restore handle', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f); branchPages(f.child);
    f.child.handlers.set('thread/start', () => opened(thread(forkId, { status: { type: 'idle' } })));
    const result = await f.host.branch('s', owner, { ...context, entryId: 'prompt-1', destination: 's' }, async () => {});
    expect(result).toMatchObject({ conversation: forkId, draft: { text: 'prompt-1' } });
    expect(f.snapshot()).toMatchObject({ sessionId: null, projection: { entries: [] } });
    expect(f.child.request('thread/fork')).toBeUndefined();
  });
  it('retains the original on ignored lastTurnId, metadata failure or authorization failure, with no retry', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f); branchPages(f.child, branchHistory);
    await vi.waitFor(() => expect(f.snapshot().projection.limits).toEqual([]), { interval: 1 });
    const before = f.snapshot();
    await expect(f.host.branch('s', owner, { ...context, entryId: 'prompt-2', destination: 's' }, async () => {})).rejects.toThrow('boundary');
    expect(f.snapshot()).toEqual(before);
    expect(f.child.sent.filter(item => item.method === 'thread/fork')).toHaveLength(1);
    await expect(f.host.branch('s', owner, { ...context, entryId: 'reply-1', destination: 's' }, async () => { throw new Error('denied'); })).rejects.toThrow('denied');
    expect(f.snapshot()).toEqual(before);
    expect(f.child.sent.some(item => item.method === 'thread/rollback' || item.method === 'thread/revert')).toBe(false);
  });
  it('rejects branches that race an active turn and locks concurrent prompts until the operation finishes', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f); branchPages(f.child);
    const authorization = deferred();
    const pending = f.host.branch('s', owner, { ...context, entryId: 'reply-1', destination: 's' }, () => authorization.promise);
    const outcome = expect(pending).rejects.toThrow('context');
    await expect(f.host.prompt('s', owner, context.generation, 'race')).rejects.toThrow('Stale');
    f.active(); authorization.resolve(); await outcome;
    expect(f.child.request('thread/fork')).toBeUndefined();
  });
  it('keeps the previous writer reserved until unsubscribe confirms unload', async () => {
    const f = fixture(); await f.start(); const context = branchContext(f); branchPages(f.child);
    f.child.handlers.set('thread/unsubscribe', () => undefined);
    await f.host.branch('s', owner, { ...context, entryId: 'reply-1', destination: 's' }, async () => {});
    await expect(f.host.start('conflict', owner, target, async () => {}, { sessionId: threadId })).rejects.toThrow('writer');
    const unsubscribe = await waitForRequest(f.child, 'thread/unsubscribe');
    f.child.reply(unsubscribe, { status: 'unsubscribed' });
    await vi.waitFor(() => expect((f.host as any).records.get('s').heldThreads.size).toBe(0), { interval: 1 });
  });
  it('marks failed and interrupted turns as steer failures for held UI drafts', async () => {
    const f = fixture(); const { generation } = await f.start();
    f.active(); f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'interrupted') } });
    expect(f.snapshot().projection.steerFailure).toBe(turnId);
    f.child.handlers.set('turn/start', () => ({ turn: turn(nextTurn) }));
    await f.host.prompt('s', owner, generation, 'next');
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(nextTurn, 'failed') } });
    expect(f.snapshot().projection.steerFailure).toBe(nextTurn);
  });
  it('marks prompt delivery only at the serialized write, never during initial or stale queued validation', async () => {
    const f = fixture(); const { generation } = await f.start(); const onWrite = vi.fn();
    await expect(f.host.prompt('s', owner, generation, '', undefined, undefined, onWrite)).rejects.toThrow('Invalid');
    expect(onWrite).not.toHaveBeenCalled();
    f.child.holdWrite('model/list'); await f.host.models('s', owner, generation);
    const prompt = f.host.prompt('s', owner, generation, 'queued', undefined, undefined, onWrite);
    const outcome = expect(prompt).rejects.toThrow('context');
    expect(onWrite).not.toHaveBeenCalled(); f.active(); f.child.releaseWrite(); await outcome;
    expect(onWrite).not.toHaveBeenCalled(); expect(f.child.request('turn/start')).toBeUndefined();
    f.child.record({ method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed') } });
    f.child.handlers.set('turn/start', request => {
      expect(onWrite).toHaveBeenCalledTimes(1); f.child.record({ id: request.id, error: { message: 'Rejected after write' } }); return undefined;
    });
    await expect(f.host.prompt('s', owner, generation, 'delivered', undefined, undefined, onWrite)).rejects.toBeInstanceOf(NativeRpcRejection);
    expect(onWrite).toHaveBeenCalledTimes(1);
  });
});
