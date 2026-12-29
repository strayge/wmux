import { EventEmitter } from 'events';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, existsSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough, Writable } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiJsonl, PiNativeHost, type PiNativeHostDeps } from '../../src/main/pi-native-host';
import { nativeModelKey, type NativeModelPreferences } from '../../src/shared/native-model-preferences';
import { piSessionsDir } from '../../src/main/pi-resume';
import { listPiHistory, validatePiHistory } from '../../src/main/pi-native-history';
vi.mock('../../src/main/pi-native-history', () => ({ listPiHistory: vi.fn(), validatePiHistory: vi.fn() }));
import { planQuit } from '../../src/main/quit-sequence';
import { applyPiNativeBatch, emptyPiProjection, reducePiEvent, type PiRecord, type PiNativeBatch } from '../../src/shared/pi-native-state';

vi.mock('../../src/main/pi-context', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/pi-context')>(),
  getPiAgentDir: () => 'C:\\Users\\test\\.pi\\agent',
}));

const owner = { windowId: 'win-1', webContentsId: 1 };
const target = { host: 'windows' as const, cwd: 'C:\\work' };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
function fixture(resolveTarget?: PiNativeHostDeps['resolveTarget'], preferences: Pick<PiNativeHostDeps, 'modelPreferences' | 'recordModel' | 'notify' | 'terminalSessions'> = {}) {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  Object.assign(child, { pid: 123, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough() });
  const sent: PiRecord[] = [];
  const rpcData = new Map<string, unknown>();
  let auto = true;
  let autoDetails = true;
  let onRequest: ((request: PiRecord) => void) | undefined;
  let heldType: string | undefined;
  let releaseWrite!: (error?: Error) => void;
  const held = deferred();
  const record = (value: object) => child.stdout.write(JSON.stringify(value) + '\n');
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    const request = JSON.parse(bytes.toString()); sent.push(request); onRequest?.(request);
    if ((auto || autoDetails && ['get_available_thinking_levels', 'get_session_stats'].includes(request.type)) && request.type !== 'extension_ui_response') record({ type: 'response', command: request.type, id: request.id, success: true, data: rpcData.get(request.type) ?? (request.type === 'prompt' ? { disposition: 'handled' } : { messages: [] }) });
    if (request.type === heldType) {
      heldType = undefined; releaseWrite = error => done(error); held.resolve();
    } else done();
  } });
  const close = () => { child.stdout.end(); child.stderr.end(); Object.assign(child, { exitCode: 0 }); child.emit('close', 0); };
  child.stdin.on('finish', close);
  const publish = vi.fn<(owner: unknown, batch: PiNativeBatch) => void>();
  const spawn = vi.fn(() => child);
  const invocation = vi.fn(async (_target?: unknown, sessionFile?: string) => {
    if (!rpcData.has('get_state')) rpcData.set('get_state', { sessionId: 'conversation-1', sessionFile });
    return { file: 'C:\\node.exe', args: [], cwd: target.cwd, env: {} };
  });
  const force = vi.fn<(_child: ChildProcessWithoutNullStreams, _target: unknown, root?: { pid: number; startTime: string }) => Promise<void>>(async () => { if (child.exitCode === null) close(); });
  const ledger = { add: vi.fn(), remove: vi.fn() };
  const report = vi.fn();
  const notify = vi.fn<NonNullable<PiNativeHostDeps['notify']>>();
  const sessionExists = vi.fn(async (_target: unknown, _file: string) => true);
  const host = new PiNativeHost({ resolveTarget, invocation, sessionExists, spawn, force, ledger, publish, report, notify, requestMs: 200, ...preferences });
  return { rpcData, sessionExists, host, child, sent, record, close, report, notify, publish, spawn, invocation, force, ledger, onRequest: (handler: (request: PiRecord) => void) => { onRequest = handler; }, manual: () => { auto = false; }, manualDetails: () => { autoDetails = false; }, automatic: () => { auto = true; }, holdNextResponse: () => { heldType = 'extension_ui_response'; }, holdNextWrite: (type: string) => { heldType = type; }, held: held.promise, releaseWrite: (error?: Error) => releaseWrite(error) };
}
afterEach(() => vi.useRealTimers());

describe('Native Pi temporary side runtime', () => {
  const model = { provider: 'anthropic', id: 'm' }, thinkingLevel = 'medium';
  const authorize = async () => {};
  async function setup(saved: object = { error: 'Export failed' }) {
    const f = fixture(), side = fixture();
    f.force.mockImplementation(child => child === side.child ? side.force(child, target) : Promise.resolve());
    const parentId = crypto.randomUUID();
    f.rpcData.set('get_state', { sessionId: parentId, model, thinkingLevel });
    const { generation } = await f.host.start('s', owner, target, authorize);
    f.rpcData.set('get_messages', { messages: [
      { role: 'user', content: 'parent' },
      { role: 'assistant', stopReason: 'aborted', content: [{ type: 'toolCall', id: 'abandoned' }] },
      { role: 'user', content: 'latest question' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'running' }] },
    ] });
    const context = { generation, conversation: generation };
    f.record({ type: 'agent_start' });
    const childId = crypto.randomUUID();
    side.rpcData.set('get_state', { sessionId: childId, model, thinkingLevel });
    f.spawn.mockImplementationOnce((invocation: any) => {
      const nonce = invocation.env.WMUX_NATIVE_BTW;
      expect(invocation.env).toMatchObject({ WMUX_BTW_MODEL: 'anthropic/m', WMUX_BTW_EFFORT: 'medium' });
      const command = 'wmux-btw-' + nonce, key = 'wmux:btw:' + nonce;
      side.rpcData.set('get_commands', { commands: [{ name: command, source: 'extension' }] });
      side.onRequest(request => {
        if (request.type !== 'prompt') return;
        if (request.message === `/${command} init`) {
          side.record({ type: 'extension_ui_request', method: 'input', title: key, placeholder: 'init', id: 'seed' });
          side.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: key, statusText: JSON.stringify({ op: 'init', id: childId }) });
        } else if (request.message === `/${command} save`) {
          side.rpcData.set('prompt', { disposition: 'handled' });
          side.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: key, statusText: JSON.stringify({ op: 'save', ...saved }) });
        } else side.rpcData.set('prompt', { disposition: 'started' });
      });
      return side.child;
    });
    const state = () => f.host.attach('s', owner).projection;
    const ask = () => f.host.btw('s', owner, context, { op: 'ask', text: 'side question' }, authorize);
    const action = (op: 'stop' | 'discard') => {
      const { id, run } = state().btw!;
      return f.host.btw('s', owner, context, { op, id, run }, authorize);
    };
    return { f, side, context, ask, action, state, parentId };
  }
  it('uses the last coherent snapshot, preserves parent activity and rejects stale side actions', async () => {
    const { f, side, context, ask, state, action, parentId } = await setup();
    const before = state();
    await ask();
    const seed = JSON.parse(String(side.sent.find(r => r.id === 'seed')?.value));
    expect(seed.parentId).toBe(parentId);
    expect(seed.messages).toHaveLength(3);
    expect(seed.messages.at(-1).content).toBe('latest question');
    expect(f.sent.some(r => r.type === 'get_entries')).toBe(false);
    expect(side.sent.at(-1)?.message).toContain('Stay read-only unless');
    side.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'result' } });
    side.record({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'result' }] } });
    side.record({ type: 'agent_settled' });
    const { id, run } = state().btw!;
    expect(state().btw).toMatchObject({ busy: false, movable: true, messages: [{ text: 'side question' }, { text: 'result' }] });
    await expect(f.host.btw('s', owner, context, { op: 'move', destination: 'dest', id, run }, authorize)).rejects.toThrow('Export failed');
    expect(state().btw?.movable).toBe(true);
    await f.host.btw('s', owner, context, { op: 'ask', id, run, text: 'follow-up' }, authorize);
    await expect(f.host.btw('s', owner, context, { op: 'stop', id, run }, authorize)).rejects.toThrow('Stale');
    await action('stop');
    expect(side.sent.at(-1)?.type).toBe('abort');
    expect(f.sent.some(r => r.type === 'prompt' || r.type === 'abort')).toBe(false);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect({ ...state(), btw: undefined }).toEqual({ ...before, btw: undefined });
    await action('discard');
    side.record({ type: 'agent_settled' });
    expect(state().btw).toBeUndefined();
    await f.host.stopAll();
    expect(f.host.pendingCount).toBe(0);
    expect(f.publish.mock.calls.every(([, batch]) => batch.surfaceId === 's')).toBe(true);
  });
  it('moves through validated history restore without replaying prompts or stopping the parent', async () => {
    const file = 'C:\\Users\\test\\.pi\\agent\\sessions\\--C-work--\\moved.jsonl';
    const saved = { id: crypto.randomUUID(), file, updatedAt: 123 };
    const { f, side, context, ask, state } = await setup(saved);
    await ask();
    side.record({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'answer' }] } });
    side.record({ type: 'agent_settled' });
    const { id, run } = state().btw!;
    const next = fixture();
    next.rpcData.set('get_state', { sessionId: saved.id, sessionFile: file });
    next.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'parent' }, { role: 'user', content: 'side question' }, { role: 'assistant', content: 'answer' }] });
    f.spawn.mockReturnValueOnce(next.child);
    const moved = await f.host.btw('s', owner, context, { op: 'move', destination: 'dest', id, run }, authorize);
    expect(validatePiHistory).toHaveBeenCalledWith(target, expect.objectContaining({ id: file, sessionId: saved.id, updatedAt: 123 }), expect.anything());
    expect(f.host.attach('dest', owner)).toMatchObject({ generation: moved?.generation, phase: 'live', sessionFile: file });
    expect(next.sent.some(r => r.type === 'prompt')).toBe(false);
    expect(state().btw).toBeUndefined();
    expect(state().busy).toBe(true);
    expect(f.sent.some(r => r.type === 'abort')).toBe(false);
    await f.host.stopAll();
  });
  it('drops failed attempt text on retry and separates answers across tool calls', async () => {
    const { f, side, ask, state } = await setup();
    await ask();
    const delta = (text: string) => side.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    const end = (stopReason: string) => side.record({ type: 'message_end', message: { role: 'assistant', stopReason, errorMessage: '529' } });
    delta('Checking'); end('toolUse'); delta('partial'); end('error');
    side.record({ type: 'auto_retry_start' }); delta('Full answer'); end('stop'); side.record({ type: 'agent_settled' });
    expect(state().btw?.messages.at(-1)?.text).toBe('Checking\n\nFull answer');
    expect(state().btw?.error).toBeUndefined();
    await f.host.stopAll();
  });
  it('keeps side dialogs, tool output and child failures out of main', async () => {
    const { f, side, ask, state } = await setup();
    await ask();
    side.record({ type: 'extension_ui_request', method: 'confirm', id: 'confirm', title: 'Run?' });
    side.record({ type: 'tool_execution_end', toolName: 'Agent', toolCallId: 'side-call', result: { content: ['private'] } });
    await vi.waitFor(() => expect(side.sent.at(-1)).toMatchObject({ type: 'extension_ui_response', id: 'confirm', cancelled: true }));
    side.close();
    expect(state()).toMatchObject({ busy: true, entries: [], dialogs: [], btw: { busy: false, movable: false, error: expect.stringContaining('exited') } });
    expect(state().subagents).toBeUndefined();
    expect(f.notify).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it('drops the private runtime and never replays its events after a parent context change', async () => {
    const { f, side, ask, state } = await setup();
    const reset = () => f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: crypto.randomUUID() });
    reset(); await ask(); expect(state().btw?.busy).toBe(true);
    reset();
    side.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'late' } });
    await vi.waitFor(() => expect(side.sent.at(-1)?.type).toBe('abort'));
    expect(state().btw).toBeUndefined();
    expect(state().entries).toEqual([]);
    await f.host.stopAll();
  });
  it('drains an oversized late snapshot without losing the next Main record or relaxing other RPC limits', async () => {
    const { f, ask, state } = await setup();
    f.manual(); await ask();
    const id = f.sent.at(-1)?.id;
    expect(id).toMatch(/^btw-/);
    const oversized = Buffer.alloc(32 * 1024 * 1024, 97);
    f.child.stdout.write(`{"id":"${id}","type":"response","command":"get_messages","success":true,"data":{"messages":["`);
    f.child.stdout.write(oversized);
    f.child.stdout.write('tail"]}}\n{"type":"message_end","message":{"role":"user","content":"Main"}}\n');
    expect(f.host.attach('s', owner).phase).toBe('live');
    expect(state().busy).toBe(true);
    expect(state().entries.at(-1)?.message.content).toBe('Main');
    expect(state().btw?.busy).toBe(false);
    const parser = new PiJsonl(() => {});
    parser.push(Buffer.from('{"id":"other"'));
    expect(() => parser.push(oversized)).toThrow('RPC record too large');
    f.automatic(); await f.host.stopAll();
  });
  it('cancels before spawn while the snapshot is pending, without falling through to prompt', async () => {
    const { f, ask, state, action } = await setup();
    f.manual();
    const pending = ask();
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('get_messages'));
    await action('stop');
    f.record({ type: 'response', command: 'get_messages', id: f.sent.at(-1)?.id, success: true, data: f.rpcData.get('get_messages') });
    await pending;
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(state().btw?.busy).toBe(false);
    f.automatic(); await f.host.stopAll();
  });
});

describe('Native Pi steering polls', () => {
  async function active() {
    const f = fixture();
    const { generation } = await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:steer:${invocation.env.WMUX_NATIVE_STEER}`, context = crypto.randomUUID();
    const status = (statusKey: string, statusText: string) => f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey, statusText });
    status('wmux:ask:context', context); status(key, context);
    f.record({ type: 'agent_start' });
    f.rpcData.set('steer', { disposition: 'queued' });
    const state = () => f.host.attach('s', owner).projection;
    const observed = { generation, conversation: generation, turnId: state().steerRun };
    const poll = (placeholder = context) => {
      f.record({ type: 'extension_ui_request', method: 'input', title: key, placeholder, id: crypto.randomUUID() });
      return state().steerBoundary;
    };
    return { ...f, observed, state, poll, status, send: (token: string, text: string) => f.host.steerTurn('s', owner, observed, token, { text, more: true }, () => {}) };
  }
  it.each(['all', 'one-at-a-time'])('claims a private poll once and respects %s mode', async mode => {
    const f = await active();
    f.rpcData.set('get_state', { steeringMode: mode });
    expect(f.poll(crypto.randomUUID())).toBeUndefined();
    const token = f.poll()!;
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const first = f.host.steerTurn('s', owner, f.observed, token, { text: 'first', images: [Buffer.from(data, 'base64')], more: true }, () => {});
    expect((await f.send(token, 'duplicate')).written).toBe(false);
    const result = await first;
    expect(result.written).toBe(true);
    if (mode === 'all') {
      expect(result.next).not.toBe(token);
      await f.host.steerTurn('s', owner, f.observed, result.next!, { text: 'second' }, () => {});
    } else expect(result.next).toBeUndefined();
    expect(f.state().steerBoundary).toBeUndefined();
    expect(f.sent.filter(m => m.type === 'steer').map(m => m.message)).toEqual(mode === 'all' ? ['first', 'second'] : ['first']);
    expect(f.sent.find(m => m.type === 'steer')?.images).toEqual([{ type: 'image', data, mimeType: 'image/png' }]);
    expect(f.state().dialogs).toEqual([]);
    expect(JSON.stringify(f.publish.mock.calls)).not.toContain('wmux:steer:');
    expect(f.sent.some(m => m.type === 'clear_queue' || m.type === 'prompt')).toBe(false);
    await f.host.stopAll();
  });
  it('misses a poll without a write or error when the write queue stalls or a dialog opens', async () => {
    const f = await active();
    f.rpcData.set('get_available_models', { models: [] });
    f.holdNextWrite('get_available_models'); const blocker = f.host.models('s', owner); await f.held;
    const now = Date.now();
    const send = f.send(f.poll()!, 'first');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 3000);
    try {
      f.releaseWrite(); await blocker;
      expect(await send).toEqual({ written: false });
    } finally { clock.mockRestore(); }
    const dialog = f.poll()!;
    f.record({ type: 'extension_ui_request', method: 'input', title: 'Question', id: 'human' });
    expect(await f.send(dialog, 'first')).toEqual({ written: false });
    await f.host.dialog('s', owner, f.observed.generation, 'human', { cancelled: true });
    expect((await f.send(f.poll()!, 'first')).written).toBe(true);
    expect(f.sent.filter(m => m.type === 'steer')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('does not release the private branch fence on settlement while Pi is still processing the steer', async () => {
    const f = await active();
    const poll = f.poll()!;
    f.manual(); const sending = f.send(poll, 'in flight');
    await new Promise(resolve => setImmediate(resolve));
    const request = f.sent.find(m => m.type === 'steer')!;
    f.automatic(); f.record({ type: 'agent_settled', aborted: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.sent.some(m => m.type === 'extension_ui_response')).toBe(false);
    f.record({ type: 'response', command: 'steer', id: request.id, success: true, data: { disposition: 'queued' } });
    expect((await sending).written).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.sent.filter(m => m.type === 'extension_ui_response')).toHaveLength(1);
    await f.host.stopAll();
  });
  it.each([true, false])('keeps Pi live and fenced past a slow input hook until its real reply (success: %s)', async success => {
    const f = await active();
    vi.useFakeTimers();
    f.manual();
    const token = f.poll()!;
    const sending = f.send(token, 'only once');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await sending).toMatchObject({ written: true, rejected: false, error: expect.stringContaining('deadline') });
    expect(f.host.attach('s', owner).phase).toBe('live');
    expect(f.sent.some(m => m.type === 'extension_ui_response' || m.type === 'abort')).toBe(false);
    const request = f.sent.find(m => m.type === 'steer')!;
    f.record({ type: 'response', command: 'prompt', id: request.id, success: true });
    expect((await f.send(token, 'duplicate')).written).toBe(false);
    f.poll();
    await vi.advanceTimersByTimeAsync(1);
    const responses = () => f.sent.filter(m => m.type === 'extension_ui_response').map(m => m.id);
    expect(responses()).toHaveLength(1);
    expect(f.sent.filter(m => m.type === 'steer')).toHaveLength(1);
    f.record({ type: 'response', command: 'steer', id: request.id, success, data: { disposition: 'queued' }, error: 'Declined' });
    await vi.advanceTimersByTimeAsync(1);
    expect(responses()).toHaveLength(2); expect(new Set(responses()).size).toBe(2);
    expect(f.state().steerBoundary).toBeUndefined();
    f.automatic(); vi.useRealTimers();
    expect((await f.send(f.poll()!, 'next')).written).toBe(true);
    await f.host.stopAll();
  });
  it('expires missing renderers and refuses stale contexts and late writes after Stop', async () => {
    const f = await active();
    vi.useFakeTimers();
    const expired = f.poll()!;
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.state().steerBoundary).toBeUndefined();
    expect((await f.send(expired, 'late')).written).toBe(false);
    const stale = f.poll()!;
    expect((await f.host.steerTurn('s', owner, { ...f.observed, turnId: 'old' }, stale, { text: 'old' }, () => {})).written).toBe(false);
    const stop = f.poll()!;
    const sending = f.send(stop, 'race');
    await f.host.abort('s', owner);
    expect((await sending).written).toBe(false);
    expect(f.sent.some(m => m.type === 'steer')).toBe(false);
    vi.useRealTimers(); await f.host.stopAll();
  });
});

describe('Native Pi recent conversations', () => {
  const item = { id: 'C:\\Users\\test\\.pi\\agent\\sessions\\--C--other--\\saved.jsonl', sessionId: 'original', title: 'Saved', cwd: 'C:\\other', updatedAt: 123 };
  const idle = { sessionId: 'new', isStreaming: false, isCompacting: false, pendingMessageCount: 0, messageCount: 0 };
  const authorize = async () => {};
  const originalFile = 'C:\\Users\\test\\.pi\\agent\\sessions\\--C-work--\\original.jsonl';
  async function emptyTab(occupied = false) {
    const terminalSessions = vi.fn((): string[] => []);
    const f = fixture(undefined, { terminalSessions });
    f.rpcData.set('get_state', occupied ? { ...idle, sessionId: 'original-source', sessionFile: originalFile, messageCount: 2 } : idle);
    if (occupied) f.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'Keep my work' }, { role: 'assistant', content: 'Saved reply' }] });
    const { generation } = await f.host.start('s', owner, target, authorize, occupied ? { sessionFile: originalFile } : undefined);
    const context = { generation, conversation: generation };
    vi.mocked(listPiHistory).mockResolvedValue([item]);
    vi.mocked(validatePiHistory).mockReset().mockResolvedValue(undefined);
    const load = () => f.host.recent('s', owner, context, true);
    const resume = (destination = 's') => f.host.resumeRecent('s', owner, context, item.id, authorize, destination);
    return { ...f, terminalSessions, context, load, resume };
  }
  it.each(['s', 'sibling'])('opens only the listed session and folder in %s without sending a message', async destination => {
    const f = await emptyTab(), next = fixture();
    await expect(f.resume()).rejects.toThrow(/selection/);
    expect(await f.load()).toMatchObject([{ id: item.id, cwd: item.cwd }]);
    next.rpcData.set('get_state', { sessionId: item.sessionId, sessionFile: item.id });
    next.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'first prompt' }] });
    f.spawn.mockReturnValue(next.child);
    await f.resume(destination);
    expect(f.invocation).toHaveBeenLastCalledWith({ host: 'windows', cwd: item.cwd }, item.id);
    expect(f.host.attach(destination, owner)).toMatchObject({ phase: 'live', sessionFile: item.id, target: { cwd: item.cwd } });
    expect(next.sent.some(request => request.type === 'prompt')).toBe(false);
    expect(f.sent.some(request => request.type === 'abort')).toBe(destination === 's');
    await expect(f.host.recent(destination, owner, f.context, false)).rejects.toThrow();
    if (destination !== 's') {
      expect(await f.load()).toMatchObject([{ openSurfaceId: destination }]);
      await expect(f.resume()).rejects.toThrow(/selection/);
    }
    await f.host.stopAll();
  });
  it('resumes in an occupied idle surface, retaining the old persisted conversation without a second writer', async () => {
    const f = await emptyTab(true), next = fixture();
    expect(await f.load()).toMatchObject([{ id: item.id, cwd: item.cwd }]);
    next.rpcData.set('get_state', { ...idle, sessionId: item.sessionId, sessionFile: item.id, messageCount: 1 });
    next.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'Resumed conversation' }] });
    f.spawn.mockReturnValue(next.child);
    await f.resume();
    expect(f.child.stdin.writableEnded).toBe(true);
    expect(f.host.attach('s', owner)).toMatchObject({ phase: 'live', sessionFile: item.id, target: { cwd: item.cwd } });
    expect(f.sessionExists).toHaveBeenCalledWith(target, originalFile);
    expect(next.sent.some(request => request.type === 'prompt' || request.type === 'new_session')).toBe(false);
    const old = fixture(); old.rpcData.set('get_state', { ...idle, sessionId: 'original-source', sessionFile: originalFile, messageCount: 2 });
    f.spawn.mockReturnValue(old.child);
    await expect(f.host.start('reopen-original', owner, target, authorize, { sessionFile: originalFile })).resolves.toMatchObject({ sessionFile: originalFile });
    await f.host.stopAll();
  });
  it('keeps an occupied source intact on failed authorization or missing source persistence', async () => {
    const f = await emptyTab(true); await f.load();
    await expect(f.host.resumeRecent('s', owner, f.context, item.id, async () => { throw Error('Locked'); })).rejects.toThrow('Locked');
    expect(f.child.stdin.writableEnded).toBe(false);
    f.sessionExists.mockResolvedValue(false);
    await expect(f.resume()).rejects.toThrow(/persisted/);
    expect(f.host.attach('s', owner)).toMatchObject({ phase: 'live', sessionFile: originalFile, generation: f.context.generation });
    expect(f.sent.some(request => request.type === 'abort')).toBe(false);
    await f.host.stopAll();
  });
  it('rejects late history changes and new dialogs before stopping an occupied source', async () => {
    const f = await emptyTab(true), gate = deferred(); await f.load();
    const pending = f.host.resumeRecent('s', owner, f.context, item.id, () => gate.promise);
    f.record({ type: 'message_end', message: { role: 'assistant', content: 'Late message' } });
    gate.resolve(); await expect(pending).rejects.toThrow(/Stale/);
    await f.load();
    f.record({ type: 'extension_ui_request', method: 'input', id: 'human', title: 'Keep answer here' });
    await expect(f.resume()).rejects.toThrow(/idle/);
    expect(f.child.stdin.writableEnded).toBe(false);
    expect(f.spawn).toHaveBeenCalledTimes(1);
    await f.host.stopAll();
  });
  it.skipIf(process.platform === 'win32')('excludes a macOS terminal writer by real path both during listing and after selection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-terminal-writer-'));
    const saved = join(dir, 'saved.jsonl'), alias = join(dir, 'alias.jsonl');
    const terminalSessions = vi.fn(() => [alias]);
    const f = fixture(undefined, { terminalSessions });
    try {
      writeFileSync(saved, '{}\n'); symlinkSync(saved, alias);
      f.rpcData.set('get_state', idle);
      const { generation } = await f.host.start('s', owner, { host: 'darwin', cwd: dir }, authorize);
      const context = { generation, conversation: generation };
      vi.mocked(listPiHistory).mockResolvedValue([{ ...item, id: saved, cwd: dir }]);
      expect(await f.host.recent('s', owner, context, false)).toEqual([]);
      terminalSessions.mockReturnValue([]);
      expect(await f.host.recent('s', owner, context, false)).toMatchObject([{ id: saved }]);
      terminalSessions.mockReturnValue([alias]);
      await expect(f.host.resumeRecent('s', owner, context, saved, authorize)).rejects.toThrow(/terminal/);
      expect(f.host.attach('s', owner).generation).toBe(generation);
    } finally { await f.host.stopAll(); rmSync(dir, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === 'win32')('offers a jump to a Native Pi writer launched through a macOS cwd alias', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-open-folder-')));
    const saved = join(dir, 'saved.jsonl'), alias = join(dir, 'link');
    const f = fixture(), writer = fixture();
    try {
      writeFileSync(saved, '{}\n'); symlinkSync(dir, alias);
      const mac = { host: 'darwin' as const, cwd: alias };
      f.rpcData.set('get_state', idle);
      const { generation } = await f.host.start('s', owner, mac, authorize);
      writer.rpcData.set('get_state', { sessionId: item.sessionId, sessionFile: saved });
      f.spawn.mockReturnValue(writer.child);
      await f.host.start('writer', owner, mac, authorize, { sessionFile: saved });
      vi.mocked(listPiHistory).mockResolvedValue([{ ...item, id: saved, cwd: dir }]);
      const context = { generation, conversation: generation };
      expect(await f.host.recent('s', owner, context, false)).toMatchObject([{ id: saved, openSurfaceId: 'writer' }]);
      await expect(f.host.resumeRecent('s', owner, context, saved, authorize)).rejects.toThrow(/selection/);
    } finally { await f.host.stopAll(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps the original runtime on stale files, terminal writers and unseen user activity', async () => {
    const f = await emptyTab(); await f.load();
    vi.mocked(validatePiHistory).mockRejectedValueOnce(Error('file changed'));
    await expect(f.resume()).rejects.toThrow(/changed/);
    f.terminalSessions.mockReturnValue([item.id.toUpperCase()]);
    await expect(f.resume()).rejects.toThrow(/terminal/);
    expect(await f.load()).toEqual([]);
    f.terminalSessions.mockReturnValue([]); await f.load();
    f.rpcData.set('get_state', { ...idle, messageCount: 1 });
    await expect(f.resume()).rejects.toThrow(/changed/);
    expect(f.host.attach('s', owner).generation).toBe(f.context.generation);
    expect(f.sent.some(request => request.type === 'abort')).toBe(false);
    await f.host.stopAll();
  });
  it('reserves the writer before authorization and cancels a sibling launch when the source closes', async () => {
    const f = await emptyTab(), gate = deferred(); await f.load();
    const pending = f.host.resumeRecent('s', owner, f.context, item.id, () => gate.promise, 'sibling');
    await expect(f.host.start('other', owner, target, authorize, { sessionFile: item.id })).rejects.toThrow(/writer/);
    await f.host.stop('s', owner); gate.resolve();
    await expect(pending).rejects.toThrow(); expect(f.spawn).toHaveBeenCalledTimes(1);
    await f.host.stopAll();
  });
  it('rejects a replaced session at the same path before requesting its messages', async () => {
    const f = await emptyTab(), next = fixture(); await f.load();
    next.rpcData.set('get_state', { sessionId: 'wrong', sessionFile: item.id }); f.spawn.mockReturnValue(next.child);
    await expect(f.resume()).rejects.toThrow(/identity/);
    expect(next.sent.some(request => request.type === 'get_messages')).toBe(false);
    await f.host.stopAll();
  });
});

describe('native Pi JSONL and projection', () => {
  it('exposes only the live normalized identity using the same conversation fence as actions', async () => {
    const f = fixture();
    f.rpcData.set('get_commands', { commands: [] });
    const { generation } = await f.host.start('s', owner, target, async () => {});
    expect(f.host.liveIdentity('s', owner)).toEqual({ generation, phase: 'live', target, conversation: generation });
    for (let i = 0; i < 2; i++) f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: crypto.randomUUID() });
    const conversation = f.host.attach('s', owner).projection.conversation!;
    expect(conversation).toBeTruthy();
    expect(f.host.liveIdentity('s', owner)).toEqual({ generation, phase: 'live', target, conversation });
    await expect(f.host.commands('s', owner, { generation, conversation: generation })).rejects.toThrow('Stale Pi conversation');
    await expect(f.host.commands('s', owner, { generation, conversation })).resolves.toBeDefined();
    expect(() => f.host.liveIdentity('s', { ...owner, webContentsId: 2 })).toThrow('Unauthorized');
    await f.host.stop('s', owner, false);
    expect(f.host.liveIdentity('s', owner)).toBeUndefined();
    await f.host.stopAll();
  });
  it('prioritizes an exact stop over a slow inspection only after Pi has re-armed', async () => {
    const f = fixture();
    const { generation } = await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:subagents:${invocation.env.WMUX_NATIVE_SUBAGENTS}`;
    const context = crypto.randomUUID(), token = crypto.randomUUID(), current = { generation, conversation: generation };
    const ui = (fields: object) => f.record({ type: 'extension_ui_request', id: crypto.randomUUID(), ...fields });
    const frame = (fields: object) => ui({ method: 'setStatus', statusKey: key, statusText: JSON.stringify({ context, ...fields }) });
    ui({ method: 'setStatus', statusKey: 'wmux:ask:context', statusText: context });
    ui({ method: 'input', title: key, placeholder: context });
    frame({ row: { token, provider: 'gotgenes', agentId: 'target', status: 'active', inspect: true, actions: ['stop'] } });
    const first = deferred();
    let readId: string;
    f.onRequest(r => {
      const op = JSON.parse(String(r.value));
      if (op.op === 'inspect') { readId = op.id; first.resolve(); }
      else { frame({ reply: readId, transcript: 'late' }); frame({ reply: op.id, accepted: true }); }
    });
    const read = expect(f.host.inspectChild('s', owner, current, token)).rejects.toThrow(/superseded/);
    await first.promise;
    const stop = () => f.host.childAction('s', owner, current, token, 'stop');
    await expect(stop()).rejects.toThrow(/unavailable/);
    ui({ method: 'input', title: key, placeholder: context });
    await expect(stop()).resolves.toBe(true); await read;
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toHaveLength(2);
    f.onRequest(() => {}); await f.host.stopAll();
  });
  it('sends only verified child actions and never retries a lost stop receipt', async () => {
    const f = fixture();
    const { generation } = await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:subagents:${invocation.env.WMUX_NATIVE_SUBAGENTS}`;
    const context = crypto.randomUUID(), token = crypto.randomUUID(), input = crypto.randomUUID();
    const ui = (fields: object) => f.record({ type: 'extension_ui_request', id: crypto.randomUUID(), ...fields });
    ui({ method: 'setStatus', statusKey: 'wmux:ask:context', statusText: context });
    ui({ method: 'input', title: key, placeholder: context, id: input });
    const row = (provider: string, status: string) => ui({ method: 'setStatus', statusKey: key, statusText: JSON.stringify({ context, row: { token, provider, agentId: 'target', status, actions: ['stop', 'resume'] } }) });
    const current = { generation, conversation: generation };
    const stop = () => f.host.childAction('s', owner, current, token, 'stop');
    row('strayge', 'active'); await expect(stop()).rejects.toThrow();
    row('gotgenes', 'accepted'); await expect(stop()).rejects.toThrow();
    row('gotgenes', 'active');
    await expect(f.host.childAction('s', owner, current, token, 'resume', 'again')).rejects.toThrow();
    await expect(f.host.childAction('s', owner, current, 'target', 'stop')).rejects.toThrow();
    vi.useFakeTimers();
    const result = expect(stop()).rejects.toThrow(/deadline/);
    await vi.advanceTimersByTimeAsync(5100); await result;
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toHaveLength(1);
    expect(JSON.parse(String(f.sent.at(-1)?.value))).toMatchObject({ token, op: 'stop', context });
    vi.useRealTimers(); await f.host.stopAll();
  });
  it('allows large child images only for a matching inspection and a byte-verified raster', async () => {
    const f = fixture();
    const { generation } = await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:subagents:${invocation.env.WMUX_NATIVE_SUBAGENTS}`;
    const context = crypto.randomUUID(), token = crypto.randomUUID(), imageId = crypto.randomUUID();
    const ui = (fields: object) => f.record({ type: 'extension_ui_request', id: crypto.randomUUID(), ...fields });
    const frame = (fields: object) => ui({ method: 'setStatus', statusKey: key, statusText: JSON.stringify({ context, ...fields }) });
    ui({ method: 'setStatus', statusKey: 'wmux:ask:context', statusText: context });
    ui({ method: 'input', title: key, placeholder: context });
    frame({ row: { provider: 'strayge', token, agentId: 'child', status: 'active', inspect: true } });
    const current = { generation, conversation: generation };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const data = Buffer.concat([png.subarray(0, -12), Buffer.alloc(300000), png.subarray(-12)]).toString('base64');
    const image = { id: imageId, mimeType: 'image/png', data };
    f.onRequest(r => {
      const op = JSON.parse(String(r.value));
      expect(op).toMatchObject({ op: 'inspect', imageId, token, context });
      ui({ method: 'input', title: key, placeholder: context });
      frame({ reply: op.id, image });
    });
    await expect(f.host.inspectChild('s', owner, current, token, 'file:///secret')).rejects.toThrow();
    await expect(f.host.inspectChild('s', owner, current, token, imageId)).resolves.toBe(`data:image/png;base64,${data}`);
    image.mimeType = 'image/gif';
    await expect(f.host.inspectChild('s', owner, current, token, imageId)).rejects.toThrow();
    image.id = crypto.randomUUID(); image.mimeType = 'image/png';
    await expect(f.host.inspectChild('s', owner, current, token, imageId)).rejects.toThrow();
    expect(JSON.stringify(f.host.attach('s', owner))).not.toContain('iVBOR');
    await f.host.stopAll();
  });
  it('isolates private inspection from real dialogs and fences owner, attempt and rebind', async () => {
    const f = fixture();
    const { generation } = await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:subagents:${invocation.env.WMUX_NATIVE_SUBAGENTS}`;
    const context = crypto.randomUUID(), token = crypto.randomUUID(), input = crypto.randomUUID();
    const ui = (fields: object) => f.record({ type: 'extension_ui_request', id: crypto.randomUUID(), ...fields });
    const frame = (fields: object) => ui({ method: 'setStatus', statusKey: key, statusText: JSON.stringify({ context, ...fields }) });
    const bind = (statusText: string) => ui({ method: 'setStatus', statusKey: 'wmux:ask:context', statusText });
    bind(context);
    ui({ method: 'input', title: 'Real question', id: 'real' });
    ui({ method: 'input', title: key, placeholder: context, id: input });
    const row = { provider: 'strayge', token, agentId: 'child', status: 'active', inspect: true, file: 'private' };
    frame({ row, context: 'wrong' });
    const projection = () => f.host.attach('s', owner).projection;
    expect(projection().subagents).toBeUndefined();
    frame({ row: { ...row, thinkingLevel: 'invalid' } });
    expect(projection().subagents?.[0].thinkingLevel).toBeUndefined();
    frame({ row: { ...row, thinkingLevel: 'xhigh' } });
    expect(projection().subagents?.[0].thinkingLevel).toBe('xhigh');
    expect(projection().dialogs.map(d => d.id)).toEqual(['real']);
    expect(JSON.stringify(projection())).not.toContain('private');
    expect(JSON.stringify(projection())).not.toContain(key);
    const current = { generation, conversation: generation };
    await expect(f.host.inspectChild('s', { ...owner, webContentsId: 2 }, current, token)).rejects.toThrow();
    await expect(f.host.inspectChild('s', owner, current, 'child')).rejects.toThrow();
    expect(f.sent.some(r => r.type === 'extension_ui_response')).toBe(false);
    f.onRequest(r => {
      if (r.id !== input) return;
      const op = JSON.parse(String(r.value));
      expect(op).toMatchObject({ op: 'inspect', token, context });
      ui({ method: 'input', title: key, placeholder: context });
      frame({ reply: op.id, transcript: [
        { offset: 100, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'pwd' } }], private: key } },
        { offset: 200, message: { role: 'toolResult', toolCallId: 'call', toolName: 'bash', content: '/test', args: { command: 'forged' }, details: { private: key } } },
      ] });
    });
    const transcript = await f.host.inspectChild('s', owner, current, token);
    expect(transcript).toMatchObject([
      { id: 'child:100', complete: true, message: { role: 'assistant' } },
      { id: 'child:200', complete: true, message: { role: 'toolResult', args: { command: 'pwd' } } },
    ]);
    expect(JSON.stringify(transcript)).not.toContain(key);
    expect(projection().entries).toEqual([]);
    const pending = f.host.inspectChild('s', owner, current, token);
    bind(crypto.randomUUID());
    await expect(pending).rejects.toThrow();
    frame({ row });
    expect(projection().subagents).toBeUndefined();
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('splits only LF, preserves split UTF-8 and Unicode separators, accepts CRLF', () => {
    const records: PiRecord[] = [];
    const parser = new PiJsonl(r => records.push(r));
    const bytes = Buffer.from('{"type":"x","text":"é\u2028\u2029"}\r\n');
    for (const byte of bytes) parser.push(Buffer.from([byte]));
    parser.push(Buffer.alloc(0), true);
    expect(records).toEqual([{ type: 'x', text: 'é\u2028\u2029' }]);
    expect(() => new PiJsonl(() => {}).push(Buffer.from([255]))).toThrow();
  });
  it('keeps distinct completed live message lifecycles even when timestamps collide', () => {
    let state = emptyPiProjection();
    for (const [index, content] of ['first', 'second'].entries()) {
      const message = { role: 'custom', timestamp: 1, content };
      state = reducePiEvent(state, { type: 'message_start', message }, `start:${index}`);
      state = reducePiEvent(state, { type: 'message_end', message }, `end:${index}`);
    }
    expect(state.entries.map(e => [e.id, e.message.content, e.complete])).toEqual([
      ['start:0', 'first', true], ['start:1', 'second', true],
    ]);
  });
  it('matches initial history one-to-one without treating colliding completed messages as identical', () => {
    let state = emptyPiProjection();
    const first = { role: 'assistant', timestamp: 1, content: 'first' };
    const second = { role: 'assistant', timestamp: 1, content: 'second' };
    for (const [index, message] of [first, second].entries()) {
      state = reducePiEvent(state, { type: 'message_start', message }, `start:${index}`);
      state = reducePiEvent(state, { type: 'message_end', message }, `end:${index}`);
    }
    const partial = { role: 'assistant', timestamp: 1, content: [] };
    state = reducePiEvent(state, { type: 'message_start', message: partial }, 'active');
    state = reducePiEvent(state, { type: 'initial_history', messages: [
      { ...first, content: 'older' }, first, second, second, partial,
    ] }, 'history');
    expect(state.entries.map(e => e.id)).toEqual(['history:history:0', 'start:0', 'start:1', 'history:history:3', 'active']);
    state = reducePiEvent(state, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'continued' } }, 'delta');
    expect(state.active).toBe('active');
    expect(state.entries.at(-1)?.message.content).toEqual([{ type: 'text', text: 'continued' }]);
    state = reducePiEvent(state, { type: 'message_end', message: { ...partial, content: 'authoritative' } }, 'end');
    expect(state.entries.at(-1)).toMatchObject({ id: 'active', complete: true, message: { content: 'authoritative' } });
    expect(state.entries).toHaveLength(5);
  });
  it('retains the execution name when subsequent events omit it', () => {
    let state = reducePiEvent(emptyPiProjection(), { type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'file.ts' } }, 'start');
    for (const type of ['tool_execution_update', 'tool_execution_end']) {
      state = reducePiEvent(state, { type, toolCallId: 'read-1', result: { content: [{ type: 'text', text: 'result' }] } }, type);
      expect(state.entries[0].message.toolName).toBe('read');
    }
  });
  it('reconstructs indexed text/thinking/tool calls and replaces with authoritative content', () => {
    let state = emptyPiProjection();
    const feed = (e: PiRecord) => { state = reducePiEvent(state, e, 'stable'); };
    feed({ type: 'message_start', message: { role: 'assistant', content: [] } });
    feed({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'partial' } });
    feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reason' } });
    feed({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 2, id: 'tool', toolName: 'read' } });
    expect(state.entries[0].message.content[1]).toEqual({ type: 'text', text: 'partial' });
    feed({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'final' }] } });
    expect(state.entries).toEqual([{ id: 'stable', complete: true, message: { role: 'assistant', content: [{ type: 'text', text: 'final' }] } }]);
    feed({ type: 'tool_execution_end', toolCallId: 'tool', result: { content: [{ type: 'image', data: 'base64', mimeType: 'image/png' }] } });
    feed({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'tool', content: [{ type: 'text', text: 'result' }] } });
    expect(state.entries.filter(e => e.id === 'tool:tool')).toHaveLength(1);
    feed({ type: 'agent_start' }); feed({ type: 'agent_end' }); feed({ type: 'auto_retry_start' });
    expect(state.busy).toBe(true);
    feed({ type: 'agent_settled' }); expect(state.busy).toBe(false);
    expect(reducePiEvent(state, { type: 'future_event' }, 'new')).toBe(state);
  });
});

describe('Native Pi parent image history', () => {
  it('flushes large display events separately instead of accumulating an image-heavy batch', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    await vi.advanceTimersByTimeAsync(16);
    f.publish.mockClear();
    const byteLength = Buffer.byteLength;
    const size = vi.spyOn(Buffer, 'byteLength').mockImplementation((value, encoding) =>
      typeof value === 'string' && value.startsWith('{"type":"message_end"') ? 20 * 1024 * 1024 : byteLength(value, encoding));
    try {
      for (let i = 0; i < 4; i++) f.record({ type: 'message_end', message: { role: 'user', content: String(i) } });
      await vi.advanceTimersByTimeAsync(16);
      expect(f.publish.mock.calls).toHaveLength(4);
      expect(f.publish.mock.calls.every(([, batch]) => batch.events.length === 1)).toBe(true);
    } finally { size.mockRestore(); await f.host.stopAll(); }
  });

  it('validates restored and live inline images before snapshots or event publication', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const image = { type: 'image', mimeType: 'image/png', data };
    const unavailable = { type: 'image', mimeType: 'image/png', data: 'PRIVATE', url: 'https://PRIVATE', path: '/PRIVATE' };
    f.rpcData.set('get_messages', { messages: [{ role: 'user', content: [image, unavailable] }] });
    await f.host.start('s', owner, target, async () => {});
    expect(f.host.attach('s', owner).projection.entries[0].message.content).toEqual([image, { type: 'image' }]);
    f.record({ type: 'tool_execution_update', toolCallId: 'tool', partialResult: { content: [image, unavailable] } });
    f.record({ type: 'tool_execution_end', toolCallId: 'tool', result: { content: [image, unavailable] } });
    expect(f.host.attach('s', owner).projection.entries.at(-1)?.message.content).toEqual([image, { type: 'image' }]);
    await vi.advanceTimersByTimeAsync(16);
    expect(JSON.stringify(f.publish.mock.calls)).not.toContain('PRIVATE');
    expect(JSON.stringify(f.publish.mock.calls)).toContain(data);
    await f.host.stopAll();
  });
});

describe('Native Pi notifications', () => {
  const context = '11111111-2222-4333-8444-555555555555';
  const bind = { type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: context };
  const begin = (f: ReturnType<typeof fixture>) => {
    f.record({ type: 'agent_start' });
    f.record({ type: 'message_start', message: { role: 'user', content: 'private user text' } });
  };
  const settle = (f: ReturnType<typeof fixture>, aborted = false) => f.record({ type: 'agent_settled', aborted });

  it('alerts only new visible dialogs, never private inputs, status, notify or reattachment', async () => {
    const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:subagents:${invocation.env.WMUX_NATIVE_SUBAGENTS}`;
    f.record(bind);
    for (const fields of [
      { method: 'input', title: key, placeholder: context, id: crypto.randomUUID() },
      { method: 'setStatus', statusKey: key, statusText: '{}' },
      { method: 'notify', message: 'not an input alert' },
      { method: 'setStatus', statusKey: 'other', statusText: 'private status' },
    ]) f.record({ type: 'extension_ui_request', ...fields });
    expect(f.notify).not.toHaveBeenCalled();
    f.record({ type: 'extension_ui_request', method: 'input', id: 'real', title: 'private title' });
    f.record({ type: 'extension_ui_request', method: 'input', id: 'real', title: 'updated title' });
    f.record({ type: 'extension_ui_request', method: 'confirm', id: 'another' });
    f.host.attach('s', owner);
    expect(f.notify.mock.calls).toEqual([
      [owner, { event: 'PiInput', surfaceId: 's' }], [owner, { event: 'PiInput', surfaceId: 's' }],
    ]);
    expect(f.host.attach('s', owner).projection.dialogs.map(d => d.id)).toEqual(['real', 'another']);
    await f.host.stopAll();
  });

  it('ignores startup and restored history, assistant-only runs and handled prompts', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const file = 'C:\\Users\\test\\.pi\\agent\\sessions\\--C-work--\\restored.jsonl';
    f.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'history' }] });
    f.onRequest(request => {
      if (request.type === 'get_state') {
        f.record({ type: 'extension_ui_request', method: 'input', id: 'startup' });
        begin(f); settle(f);
      }
    });
    await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    f.onRequest(() => {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    await f.host.dialog('s', owner, f.host.attach('s', owner).generation, 'startup', { cancelled: true });
    await f.host.prompt('s', owner, '/handled');
    f.record({ type: 'agent_start' });
    f.record({ type: 'message_start', message: { role: 'assistant', content: [] } });
    f.record({ type: 'agent_end' }); settle(f);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    begin(f); settle(f);
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(owner, { event: 'PiFinished', surfaceId: 's' });
    await f.host.stopAll();
  });

  it('requires a real user run and settled boundary, then 1500ms quiet, exactly once', async () => {
    vi.useFakeTimers(); const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    begin(f);
    await f.host.prompt('s', owner, '/handled-while-working');
    f.record({ type: 'agent_end' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    settle(f);
    await vi.advanceTimersByTimeAsync(1000);
    settle(f);
    await vi.advanceTimersByTimeAsync(1499);
    expect(f.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(owner, { event: 'PiFinished', surfaceId: 's' });
    settle(f); await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).toHaveBeenCalledTimes(1);
    begin(f); settle(f);
    await vi.advanceTimersByTimeAsync(1000);
    f.record({ type: 'auto_retry_start' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).toHaveBeenCalledTimes(1);
    settle(f); await vi.advanceTimersByTimeAsync(1500);
    expect(f.notify).toHaveBeenCalledTimes(2);
    await f.host.stopAll();
  });

  it('reattaches with Pi’s latest queue, preserving duplicates without carrying them into another conversation', async () => {
    const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    const projection = () => f.host.attach('s', owner).projection;
    f.record({ type: 'queue_update', steering: ['same', 'same'], followUp: ['later'] });
    expect(projection().queuedMessages).toEqual(['same', 'same', 'later']);
    f.record({ type: 'queue_update', steering: ['same'], followUp: [] });
    expect(projection().queuedMessages).toEqual(['same']);
    expect(reducePiEvent(projection(), { type: 'conversation_reset', keepQuestions: true }, 'confirmed').queuedMessages).toEqual(['same']);
    for (const type of ['questions_reset', 'conversation_reset', 'runtime_closed']) {
      expect(reducePiEvent(projection(), { type }, 'reset').queuedMessages).toBeUndefined();
    }
    await f.host.stopAll();
  });

  it('suppresses queued follow-ups and cancels a quiet-window finish before a new prompt is consumed', async () => {
    vi.useFakeTimers(); const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    begin(f); settle(f);
    f.record({ type: 'queue_update', steering: ['steer'], followUp: [] });
    await vi.advanceTimersByTimeAsync(2000);
    f.record({ type: 'queue_update', steering: [], followUp: ['follow up'] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    begin(f);
    f.record({ type: 'queue_update', steering: [], followUp: [] }); settle(f);
    await vi.advanceTimersByTimeAsync(1000);
    await f.host.prompt('s', owner, '/handled');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    begin(f); settle(f);
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.notify).toHaveBeenCalledTimes(1);
    await f.host.stopAll();
  });

  it('waits for live child completion without alerting on the private input channel', async () => {
    vi.useFakeTimers(); const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:subagents:${invocation.env.WMUX_NATIVE_SUBAGENTS}`, token = crypto.randomUUID();
    f.record(bind);
    f.record({ type: 'extension_ui_request', method: 'input', title: key, placeholder: context, id: crypto.randomUUID() });
    const row = (status: string) => f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: key,
      statusText: JSON.stringify({ context, row: { token, provider: 'gotgenes', agentId: 'child', status } }) });
    begin(f); row('accepted'); settle(f);
    await vi.advanceTimersByTimeAsync(2000);
    row('active'); await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    row('completed'); await vi.advanceTimersByTimeAsync(1499);
    expect(f.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(owner, { event: 'PiFinished', surfaceId: 's' });
    await f.host.stopAll();
  });

  it('suppresses finished while a visible dialog or posted question remains', async () => {
    vi.useFakeTimers(); const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    begin(f);
    f.record({ type: 'extension_ui_request', method: 'confirm', id: 'dialog' }); settle(f);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify.mock.calls.map(([, event]) => event.event)).toEqual(['PiInput']);
    await f.host.dialog('s', owner, f.host.attach('s', owner).generation, 'dialog', { confirmed: true });
    f.record(bind); begin(f);
    f.record({ type: 'tool_execution_update', toolName: 'wmux_ask', toolCallId: 'q',
      partialResult: { details: { wmuxAsk: 1, question: { label: 'Choice', prompt: 'Choose', options: [{ id: 'a', label: 'A' }] } } } });
    f.record({ type: 'tool_execution_end', toolName: 'wmux_ask', toolCallId: 'q', isError: false, result: { details: { wmuxAsk: 1 } } });
    settle(f); await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify.mock.calls.map(([, event]) => event.event)).toEqual(['PiInput', 'PiInput']);
    await f.host.stopAll();
  });

  it.each(['abort', 'settled-aborted', 'process-exit', 'close-owner', 'shutdown', 'replace', 'conversation'] as const)('cancels delayed finished on %s', async mode => {
    vi.useFakeTimers(); const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    f.record(bind); begin(f); settle(f);
    await vi.advanceTimersByTimeAsync(1000);
    if (mode === 'abort') await f.host.abort('s', owner);
    else if (mode === 'settled-aborted') settle(f, true);
    else if (mode === 'process-exit') f.close();
    else if (mode === 'close-owner') await f.host.closeOwner(owner);
    else if (mode === 'shutdown') await f.host.stopAll();
    else if (mode === 'replace') f.record({ ...bind, statusText: crypto.randomUUID() });
    else {
      f.rpcData.set('get_state', { sessionId: 'replacement' });
      settle(f); await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.notify).not.toHaveBeenCalled();
    await f.host.stopAll();
  });

  it.each([undefined, () => { throw new Error('window closed'); }])('keeps notification delivery optional and independent of RPC/state', async notify => {
    vi.useFakeTimers(); const f = fixture(undefined, { notify });
    await f.host.start('s', owner, target, async () => {});
    begin(f); settle(f); await vi.advanceTimersByTimeAsync(1500);
    f.record({ type: 'extension_ui_request', method: 'input', id: 'dialog' });
    expect(f.host.attach('s', owner)).toMatchObject({ phase: 'live', projection: { busy: false, dialogs: [{ id: 'dialog' }] } });
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: true }));
    await f.host.stopAll();
  });
});

describe('nonblocking Native Pi questions', () => {
  const context = '11111111-2222-4333-8444-555555555555';
  const bind = (statusText = context) => ({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText });
  const q = { label: 'Chart', prompt: 'Which **chart**?', options: [
    { id: 'a', label: 'Line', preview: { display: 'inline', html: '<button>Try</button>' } },
    { id: 'b', label: 'Bars', image: 'data:image/png;base64,AAAA' },
  ] };
  const update = (toolCallId: string, question: unknown = q) => ({ type: 'tool_execution_update', toolName: 'wmux_ask', toolCallId, partialResult: { content: [], details: { wmuxAsk: 1, question } } });
  const finish = (toolCallId: string, isError = false) => ({ type: 'tool_execution_end', toolName: 'wmux_ask', toolCallId, isError, result: { content: [], details: { wmuxAsk: 1 } } });
  const answer = { requestId: 'chart', selected: ['a'], optionNotes: [{ id: 'b', note: 'Borrow the colors' }] };
  async function live() {
    const f = fixture();
    f.rpcData.set('prompt', { disposition: 'queued' });
    const { generation } = await f.host.start('s', owner, target, async () => {});
    f.record(bind());
    const snapshot = () => f.host.attach('s', owner);
    const reply = (answers = [answer] as import('../../src/shared/pi-questions').PiQuestionAnswer[]) => f.host.answerQuestions('s', owner, generation, generation, answers);
    return { ...f, generation, snapshot, reply };
  }
  it('only admits validated, successful, live tool calls and preserves work status', async () => {
    const f = await live();
    f.record({ type: 'agent_start' });
    f.record(update('bad', { ...q, image: 'https://example.com/image' })); f.record(finish('bad'));
    f.record(update('bad2', { ...q, options: [q.options[0], q.options[0]] })); f.record(finish('bad2'));
    f.record(update('failed')); f.record(finish('failed', true));
    f.record(update('chart'));
    expect(f.snapshot().projection.questions).toBeUndefined();
    expect(JSON.stringify(f.snapshot())).not.toContain('<button>');
    expect(f.notify).not.toHaveBeenCalled();
    f.record(finish('chart')); f.record(finish('chart'));
    expect(f.notify.mock.calls).toEqual([[owner, { event: 'PiInput', surfaceId: 's' }]]);
    const current = f.snapshot().projection;
    expect(current).toMatchObject({ busy: true, questions: [{ ...q, id: 'chart' }], dialogs: [] });
    expect(current.statuses).toBeUndefined();
    expect(f.report).toHaveBeenLastCalledWith('s', expect.objectContaining({ awaitingHuman: false, runDepth: 1 }));
    f.record({ type: 'agent_settled' });
    expect(f.snapshot().projection.questions).toHaveLength(1);
    expect(reducePiEvent(emptyPiProjection(), { type: 'initial_history', messages: current.entries.map(e => e.message) }, 'old').questions).toBeUndefined();
    await f.host.stopAll();
  });
  it('admits a turn steer without answering or discarding an open wmux_ask batch', async () => {
    const f = await live();
    const invocation = await f.invocation.mock.results[0].value;
    const key = `wmux:steer:${invocation.env.WMUX_NATIVE_STEER}`;
    f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: key, statusText: context });
    f.record({ type: 'agent_start' });
    f.record(update('chart')); f.record(finish('chart'));
    f.record({ type: 'extension_ui_request', method: 'input', title: key, placeholder: context, id: crypto.randomUUID() });
    const { steerBoundary, steerRun } = f.snapshot().projection;
    f.rpcData.set('steer', { disposition: 'queued' });
    const observed = { generation: f.generation, conversation: f.generation, turnId: steerRun };
    expect(await f.host.steerTurn('s', owner, observed, steerBoundary!, { text: 'change direction' }, () => {})).toEqual({ written: true });
    expect(f.snapshot().projection.questions?.map(q => q.id)).toEqual(['chart']);
    await f.host.stopAll();
  });
  it('discards only the exact current question batch without prompting Pi or clearing later questions', async () => {
    const f = await live();
    const observed = { generation: f.generation, conversation: f.generation };
    f.record(update('chart')); f.record(finish('chart'));
    f.record(update('metrics')); f.record(finish('metrics'));
    expect(() => f.host.discardQuestions('s', owner, observed, ['chart'])).toThrow(/Stale/);
    expect(() => f.host.discardQuestions('s', owner, { ...observed, conversation: 'old' }, ['chart', 'metrics'])).toThrow(/Stale/);
    expect(f.snapshot().projection.questions).toHaveLength(2);
    f.host.discardQuestions('s', owner, observed, ['chart', 'metrics']);
    expect(f.snapshot().projection.questions).toEqual([]);
    f.record(update('new')); f.record(finish('new'));
    expect(() => f.host.discardQuestions('s', owner, observed, ['chart', 'metrics'])).toThrow(/Stale/);
    expect(f.snapshot().projection.questions?.map(q => q.id)).toEqual(['new']);
    expect(f.sent.some(m => m.type === 'prompt' || m.type === 'steer')).toBe(false);
    await f.host.stopAll();
  });
  it('binds image-only answers and illustrated notes to validated prompt images in field order', async () => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const image = { file: gif, offset: 0 };
    const custom = { requestId: 'chart', selected: [], images: [image] };
    await expect(f.reply([{ ...custom, images: [{ file: new Uint8Array([0]), offset: 0 }] }])).rejects.toThrow(/screenshot/i);
    await expect(f.reply([{ ...custom, images: [{ file: png, offset: 1 }] }])).rejects.toThrow(/offset/i);
    await expect(f.reply([{ ...custom, optionNotes: [{ id: 'a', note: '', images: [image, image, image, image] }] }])).rejects.toThrow(/screenshots/i);
    await expect(f.reply([{ ...answer, images: [image] }])).rejects.toThrow(/Invalid Pi answer/);
    expect(f.sent.filter(m => m.type === 'prompt')).toHaveLength(0);
    await f.reply([{ ...custom, optionNotes: [{ id: 'b', note: 'Compare here', images: [{ file: png, offset: 7 }] }, { id: 'a', note: '', images: [image] }] }]);
    const prompt = f.sent.find(m => m.type === 'prompt')!;
    expect(JSON.parse(String(prompt.message).split('\n')[1]).answers[0]).toEqual({ requestId: 'chart', question: q.prompt,
      selected: [], customText: '[Image #1]', optionNotes: [
        { id: 'b', label: 'Bars', note: 'Compare [Image #2] here' }, { id: 'a', label: 'Line', note: '[Image #3]' },
      ] });
    expect(prompt.images).toEqual([gif, png, gif].map(bytes => ({ type: 'image', data: bytes.toString('base64'), mimeType: bytes === gif ? 'image/gif' : 'image/png' })));
    await f.host.stopAll();
  });
  it('alerts only the first posted question in each batch, including arrivals during an answer write', async () => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    f.record(update('metrics')); f.record(finish('metrics'));
    expect(f.notify).toHaveBeenCalledTimes(1);
    f.holdNextWrite('prompt');
    const sending = f.reply([answer, { requestId: 'metrics', selected: ['b'] }]);
    await f.held;
    f.record(update('later')); f.record(finish('later'));
    f.record(update('last')); f.record(finish('last'));
    expect(f.notify).toHaveBeenCalledTimes(2);
    f.releaseWrite(); await sending;
    expect(f.snapshot().projection.questions?.map(q => q.id)).toEqual(['later', 'last']);
    await f.host.stopAll();
  });
  it('keeps unsent answers when stdin was already disconnected before the attempted write', async () => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    f.child.stdin.destroy();
    await expect(f.reply()).rejects.toThrow(/not connected/);
    expect(f.snapshot().projection.questions).toHaveLength(1);
    f.close(); await f.host.stopAll();
  });
  it('requires the full observed batch, declared choices, matching owner, generation and conversation', async () => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    await expect(f.host.answerQuestions('s', { ...owner, webContentsId: 99 }, f.generation, f.generation, [answer])).rejects.toThrow(/Unauthorized/);
    await expect(f.host.answerQuestions('s', owner, 'old', f.generation, [answer])).rejects.toThrow(/Stale/);
    await expect(f.host.answerQuestions('s', owner, f.generation, 'old', [answer])).rejects.toThrow(/Stale/);
    for (const invalid of [{ selected: ['z'] }, { selected: [] }, { selected: ['a', 'b'] }, { selected: ['a', 'a'] }, { customText: 'both' }, { optionNotes: [{ id: 'z', note: 'x' }] }]) {
      await expect(f.reply([{ ...answer, ...invalid }])).rejects.toThrow(/Invalid/);
    }
    f.record(update('metrics', { ...q, multi: true })); f.record(finish('metrics'));
    await expect(f.reply()).rejects.toThrow(/changed/);
    await expect(f.reply([answer, answer])).rejects.toThrow(/Stale/);
    expect(f.sent.filter(m => m.type === 'prompt')).toHaveLength(0);
    const send = f.reply([answer, { requestId: 'metrics', selected: ['b', 'a'], customText: '/also this' }]);
    await expect(f.reply([answer, answer])).rejects.toThrow(/Stale/);
    f.record(update('later')); f.record(finish('later'));
    await expect(send).resolves.toBe('queued');
    const prompts = f.sent.filter(m => m.type === 'prompt');
    expect(prompts).toHaveLength(1);
    const message = String(prompts[0].message);
    expect(prompts[0].streamingBehavior).toBe('steer');
    expect(message.split('\n')[0]).toBe(`WMUX answers ${context}`);
    expect(message).not.toMatch(/<button>|data:image/);
    expect(JSON.parse(message.split('\n')[1]).answers).toMatchObject([
      { requestId: 'chart', question: q.prompt, selected: [{ id: 'a', label: 'Line' }], optionNotes: [{ id: 'b', label: 'Bars', note: 'Borrow the colors' }] },
      { requestId: 'metrics', selected: [{ id: 'b' }, { id: 'a' }], customText: '/also this' },
    ]);
    f.record(update('chart')); f.record(finish('chart'));
    expect(f.snapshot().projection.questions?.map(x => x.id)).toEqual(['later']);
    await expect(f.reply()).rejects.toThrow(/Stale/);
    await f.host.stopAll();
  });
  it('keeps a new question posted before the metadata probe confirms the session change', async () => {
    const f = await live();
    f.record(update('old')); f.record(finish('old'));
    f.rpcData.set('get_state', { sessionId: 'replacement' });
    f.record(bind('22222222-3333-4444-8555-666666666666'));
    const conversation = f.snapshot().projection.conversation;
    f.record(update('new')); f.record(finish('new'));
    await vi.waitFor(() => expect(f.sent.filter(m => m.type === 'get_messages')).toHaveLength(2));
    expect(f.snapshot().projection.conversation).toBe(conversation);
    expect(f.snapshot().projection.questions?.map(q => q.id)).toEqual(['new']);
    await f.host.stopAll();
  });
  it('keeps the draft available if input was intercepted instead of queued', async () => {
    const f = await live(); f.rpcData.set('prompt', { disposition: 'handled' });
    f.record(update('chart')); f.record(finish('chart'));
    await expect(f.reply()).resolves.toBe('handled');
    expect(f.snapshot().projection.questions).toHaveLength(1);
    expect(f.sent.filter(m => m.type === 'prompt')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('refuses a queued write after branch replacement, even with reused tool call IDs', async () => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    f.rpcData.set('get_available_models', { models: [] });
    f.holdNextWrite('get_available_models');
    const blocker = f.host.models('s', owner);
    await f.held;
    const pending = f.reply();
    f.record(bind('22222222-3333-4444-8555-666666666666'));
    f.record(update('chart')); f.record(finish('chart'));
    f.releaseWrite(); await blocker;
    await expect(pending).rejects.toThrow(/Stale/);
    await expect(f.reply()).rejects.toThrow(/Stale/);
    expect(f.sent.some(m => m.type === 'prompt')).toBe(false);
    expect(f.snapshot().projection.questions).toHaveLength(1);
    await f.host.stopAll();
  });
  it.each([{ command: 'prompt' }, { command: 'get_state', success: false }])('does not allow replay after a malformed or mismatched reply: %j', async reply => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    f.manual();
    const pending = f.reply();
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('prompt'));
    f.record({ type: 'response', id: f.sent.at(-1)?.id, ...reply });
    await expect(pending).rejects.toThrow(/delivery unknown/);
    expect(f.snapshot().projection.questions).toEqual([]);
    f.automatic(); await f.host.stopAll();
  });
  it('allows correction after explicit preflight rejection but never replays an uncertain delivery', async () => {
    const f = await live();
    f.record(update('chart')); f.record(finish('chart'));
    f.manual();
    const rejected = f.reply();
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('prompt'));
    f.record({ type: 'response', command: 'prompt', id: f.sent.at(-1)?.id, success: false, error: 'compacting' });
    await expect(rejected).rejects.toThrow('compacting');
    expect(f.snapshot().projection.questions).toHaveLength(1);
    await expect(f.reply()).rejects.toThrow(/delivery unknown/);
    expect(f.snapshot().projection.questions).toEqual([]);
    await expect(f.reply()).rejects.toThrow(/changed/);
    f.automatic(); await f.host.stopAll();
  });
});

describe('native Pi subagent RPC ingestion', () => {
  const saved = (id: string, agentId: string) => ({ type: 'custom', id, parentId: null, customType: 'subagents:record', data: { id: agentId, type: 'Explore', status: 'completed', result: 'Final result' } });
  it('forwards only recognized live completion fields', async () => {
    const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    f.record({ type: 'entry_appended', entry: saved('current', 'agent-a') });
    expect(f.host.attach('s', owner).projection.subagents).toMatchObject([{ agentId: 'agent-a', status: 'completed' }]);
    const seq = f.host.attach('s', owner).seq;
    f.record({ type: 'entry_appended', entry: { ...saved('unrelated', 'agent-c'), customType: 'other-extension' } });
    expect(f.host.attach('s', owner).seq).toBe(seq);
    f.record({ type: 'entry_appended', entry: { ...saved('next', 'agent-d'), data: { ...saved('next', 'agent-d').data, modelProgressWatchdog: 'do-not-forward' } } });
    expect(f.host.attach('s', owner).projection.subagents).toHaveLength(2);
    await f.host.stopAll();
    expect(JSON.stringify(f.publish.mock.calls)).not.toContain('do-not-forward');
  });
  it('reuses parent history without a child reader or unbounded session dump', async () => {
    const f = fixture();
    f.rpcData.set('get_messages', { messages: [{ role: 'toolResult', toolCallId: 'old-launch', toolName: 'Agent', content: [], details: { agentId: 'old-agent', status: 'background' } }] });
    const snapshot = await f.host.start('s', owner, target, async () => {});
    expect(snapshot.phase).toBe('live'); expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.sent.some(r => r.type === 'get_entries')).toBe(false);
    expect(snapshot.projection.subagents).toMatchObject([{ agentId: 'old-agent', status: 'unknown' }]);
    await f.host.stopAll();
  });
});

describe('native Pi session controls and footer', () => {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  it('publishes authoritative initial levels and finite stats without inventing unknown usage', async () => {
    const f = fixture();
    f.rpcData.set('get_state', { thinkingLevel: 'max', model: { id: 'm', provider: 'p' } });
    f.rpcData.set('get_available_thinking_levels', { levels: ['off', 'high', 'max'] });
    f.rpcData.set('get_session_stats', { cost: 0.125, contextUsage: { tokens: null, contextWindow: 200000, percent: null } });
    const initial = await f.host.start('s', owner, target, async () => {});
    expect(initial.projection).toMatchObject({ thinkingLevel: 'max', thinkingLevels: ['off', 'high', 'max'], stats: { cost: 0.125, contextUsage: { tokens: null, contextWindow: 200000, percent: null } } });
    f.rpcData.set('get_session_stats', { cost: Infinity, contextUsage: { contextWindow: 200000 } });
    f.record({ type: 'compaction_end', reason: 'manual' }); await tick();
    expect(f.host.attach('s', owner).projection.stats).toBeUndefined();
    expect(f.sent.filter(r => r.type === 'get_state')).toHaveLength(2);
    await tick(); expect(f.sent.filter(r => r.type === 'get_session_stats')).toHaveLength(2);
    await f.host.stopAll();
  });
  it('rereads controls changed during history load and tolerates unsupported detail RPCs at launch', async () => {
    const f = fixture(); f.manual(); f.manualDetails();
    const launch = f.host.start('s', owner, target, async () => {}); await tick();
    const state = f.sent[0];
    f.record({ type: 'response', command: state.type, id: state.id, success: true, data: { thinkingLevel: 'high', isStreaming: false } }); await tick();
    f.record({ type: 'thinking_level_changed', level: 'low' });
    const history = f.sent[1];
    f.record({ type: 'response', command: history.type, id: history.id, success: true, data: { messages: [] } }); await tick();
    expect(f.sent.slice(-3).map(r => r.type)).toEqual(['get_state', 'get_available_thinking_levels', 'get_session_stats']);
    f.record({ type: 'agent_start' });
    for (const request of f.sent.slice(-3)) f.record({ type: 'response', command: request.type, id: request.id, success: request.type === 'get_state', data: { thinkingLevel: 'low', isStreaming: false }, error: 'unsupported' });
    const launched = await launch;
    expect(launched.phase).toBe('live');
    expect(launched.projection).toMatchObject({ thinkingLevel: 'low', busy: true });
    expect(launched.projection.stats).toBeUndefined();
    expect(launched.projection.thinkingLevels).toBeUndefined();
    f.automatic(); await f.host.stopAll();
  });
  it('rejects unauthorized and malformed thinking without writes, then publishes the RPC clamp without changing busy', async () => {
    const f = fixture(); await f.host.start('s', owner, target, async () => {});
    const count = f.sent.length;
    await expect(f.host.setThinking('s', { ...owner, webContentsId: 99 }, 'max')).rejects.toThrow('Unauthorized');
    await expect(f.host.setThinking('s', owner, 'bogus' as any)).rejects.toThrow('Invalid');
    expect(f.sent).toHaveLength(count);
    f.rpcData.set('get_state', { thinkingLevel: 'medium', isStreaming: false, model: { id: 'm', provider: 'p' } });
    f.rpcData.set('get_available_thinking_levels', { levels: ['off', 'medium'] });
    f.rpcData.set('get_session_stats', { cost: 0, contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 } });
    f.record({ type: 'agent_start' });
    await f.host.setThinking('s', owner, 'max');
    expect(f.sent.find(r => r.type === 'set_thinking_level')).toEqual({ type: 'set_thinking_level', id: expect.any(String), level: 'max' });
    expect(f.host.attach('s', owner).projection).toMatchObject({ busy: true, thinkingLevel: 'medium', thinkingLevels: ['off', 'medium'], stats: { cost: 0, contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 } } });
    await f.host.stopAll();
  });
  it.each(['set_model', 'set_thinking_level'])('recovers actual controls and stats after failed %s without swallowing the error', async command => {
    const f = fixture();
    f.rpcData.set('get_state', { model: { id: 'old', provider: 'p' }, thinkingLevel: 'high' });
    f.rpcData.set('get_available_thinking_levels', { levels: ['off', 'high'] });
    f.rpcData.set('get_session_stats', { cost: 1 });
    const initial = await f.host.start('s', owner, target, async () => {});
    expect(initial.projection).toMatchObject({ thinkingLevel: 'high', thinkingLevels: ['off', 'high'], stats: { cost: 1 }, busy: false });
    f.manual(); f.manualDetails();
    const operation = command === 'set_model' ? f.host.setModel('s', owner, 'p', 'new') : f.host.setThinking('s', owner, 'max');
    const rejected = expect(operation).rejects.toThrow('selection failed after mutation');
    await tick();
    expect(f.host.attach('s', owner).projection.thinkingLevels).toBeUndefined();
    expect(f.host.attach('s', owner).projection.stats).toBeUndefined();
    const mutation = f.sent.at(-1)!; expect(mutation.type).toBe(command);
    f.record({ type: 'response', command, id: mutation.id, success: false, error: 'selection failed after mutation' });
    await tick();
    const recovery = f.sent.slice(-3);
    expect(recovery.map(r => r.type)).toEqual(['get_state', 'get_available_thinking_levels', 'get_session_stats']);
    const data: Record<string, unknown> = {
      get_state: { model: { id: 'actual', provider: 'p' }, thinkingLevel: 'medium', isStreaming: false },
      get_available_thinking_levels: { levels: ['off', 'medium'] },
      get_session_stats: { cost: 2, contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 } },
    };
    for (const request of recovery) f.record({ type: 'response', command: request.type, id: request.id, success: true, data: data[request.type] });
    await rejected;
    expect(f.host.attach('s', owner).projection).toMatchObject({ model: { id: 'actual' }, thinkingLevel: 'medium', thinkingLevels: ['off', 'medium'], stats: data.get_session_stats, busy: false });
    expect(f.host.attach('s', owner).phase).toBe('live');
    expect(f.sent.filter(r => r.type === 'get_state')).toHaveLength(2);
    expect(f.sent.filter(r => r.type === 'get_session_stats')).toHaveLength(2);
    f.automatic(); await f.host.stopAll();
  });
  it('fences old reads, coalesces event refreshes and clears unsupported capabilities for the next model', async () => {
    const f = fixture();
    f.rpcData.set('get_available_thinking_levels', { levels: ['high', 'max'] });
    await f.host.start('s', owner, target, async () => {});
    f.manual(); f.manualDetails();
    f.record({ type: 'thinking_level_changed', level: 'high' }); await tick();
    const old = f.sent.slice(-3);
    const changing = f.host.setModel('s', owner, 'p', 'new'); await tick();
    const mutation = f.sent.find(r => r.type === 'set_model')!;
    f.record({ type: 'response', command: 'set_model', id: mutation.id, success: true, data: { id: 'new', provider: 'p' } });
    f.record({ type: 'thinking_level_changed', level: 'low' });
    f.record({ type: 'thinking_level_changed', level: 'medium' });
    for (const request of old) f.record({ type: 'response', command: request.type, id: request.id, success: true, data: request.type === 'get_state' ? { model: { id: 'old', provider: 'p' }, thinkingLevel: 'max' } : request.type === 'get_available_thinking_levels' ? { levels: ['max'] } : { cost: 999 } });
    await tick();
    const next = f.sent.slice(-3);
    expect(next.map(r => r.type)).toEqual(['get_state', 'get_available_thinking_levels', 'get_session_stats']);
    expect(f.host.attach('s', owner).projection.thinkingLevel).toBe('medium');
    expect(f.host.attach('s', owner).projection.model?.id).not.toBe('old');
    expect(f.host.attach('s', owner).projection.thinkingLevels).toBeUndefined();
    for (const request of next) f.record({ type: 'response', command: request.type, id: request.id, success: request.type === 'get_state', data: { model: { id: 'new', provider: 'p' }, thinkingLevel: 'low', isStreaming: false }, error: 'unsupported' });
    await changing;
    expect(f.host.attach('s', owner).projection).toMatchObject({ model: { id: 'new' }, thinkingLevel: 'low' });
    expect(f.host.attach('s', owner).projection.stats).toBeUndefined();
    expect(f.host.attach('s', owner).projection.thinkingLevels).toBeUndefined();
    expect(f.sent.filter(r => r.type === 'get_session_stats')).toHaveLength(3);
    const count = f.sent.length; await tick(); expect(f.sent).toHaveLength(count);
    f.automatic(); await f.host.stopAll();
  });
  it('never publishes closed-generation detail responses or keeps old-session stats after prompt acceptance', async () => {
    const f = fixture(); f.rpcData.set('get_session_stats', { cost: 3 });
    await f.host.start('s', owner, target, async () => {});
    f.manual(); f.manualDetails();
    const prompt = f.host.prompt('s', owner, '/new'); await tick();
    const request = f.sent.find(r => r.type === 'prompt')!;
    f.record({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'handled' } });
    await prompt; expect(f.host.attach('s', owner).projection.stats).toBeUndefined();
    await tick();
    const state = f.sent.at(-1)!;
    f.record({ type: 'response', command: state.type, id: state.id, success: true, data: { thinkingLevel: 'low' } }); await tick();
    const pending = f.sent.slice(-2);
    f.close(); await f.host.stopAll();
    const closed = f.host.attach('s', owner);
    for (const request of pending) f.child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'response', command: request.type, id: request.id, success: true, data: { cost: 999, levels: ['max'] } }) + '\n'));
    await tick(); expect(f.host.attach('s', owner)).toEqual(closed);
  });
});

describe('native Pi model preferences', () => {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const original = { provider: 'provider', id: 'default' };
  const selected = { provider: 'other/provider', id: 'preferred/id' };
  const originalKey = nativeModelKey(original.provider, original.id);
  const selectedKey = nativeModelKey(selected.provider, selected.id);
  function preferred(overrides: Partial<NativeModelPreferences> = {}) {
    const preferences: NativeModelPreferences = { favorites: [], hidden: [], recent: [], remember: true, levels: {}, ...overrides };
    const recordModel = vi.fn(), modelPreferences = vi.fn(() => preferences);
    const f = fixture(undefined, { modelPreferences, recordModel });
    const state = { sessionId: 'conversation-1', model: original, thinkingLevel: 'low' };
    f.rpcData.set('get_state', state);
    f.rpcData.set('get_available_models', { models: [original, { provider: 'different', id: selected.id }, selected] });
    f.rpcData.set('get_available_thinking_levels', { levels: ['off', 'low', 'high'] });
    f.onRequest(request => {
      if (request.type === 'set_model') {
        state.model = { provider: request.provider as string, id: request.modelId as string };
        state.thinkingLevel = 'low';
        f.rpcData.set('set_model', state.model);
      }
      if (request.type === 'set_thinking_level') {
        state.thinkingLevel = request.level as string;
        f.record({ type: 'thinking_level_changed', level: state.thinkingLevel });
      }
    });
    return { ...f, preferences, state, modelPreferences, recordModel };
  }
  it('adds no startup RPCs without preferences and never writes on reattachment', async () => {
    const f = fixture();
    await f.host.start('s', owner, target, async () => {});
    expect(f.sent.map(request => request.type)).toEqual(['get_state', 'get_messages', 'get_available_thinking_levels', 'get_session_stats']);
    const count = f.sent.length;
    f.host.attach('s', owner); await f.host.start('s', owner, target, async () => {});
    expect(f.sent).toHaveLength(count);
    await f.host.stopAll();
  });
  it('applies the exact opaque default and supported remembered level before live without recording startup', async () => {
    const f = preferred({ defaultModel: selectedKey, levels: { [selectedKey]: 'high' } });
    const phases: string[] = [];
    f.onRequest(request => {
      if (request.type === 'set_model') {
        phases.push(f.host.attach('s', owner).phase);
        f.state.model = selected; f.rpcData.set('set_model', selected);
      }
      if (request.type === 'set_thinking_level') {
        phases.push(f.host.attach('s', owner).phase);
        f.state.thinkingLevel = request.level as string;
      }
    });
    const snapshot = await f.host.start('s', owner, target, async () => {});
    expect(snapshot.projection).toMatchObject({ model: selected, thinkingLevel: 'high' });
    expect(phases).toEqual(['starting', 'starting']);
    expect(f.sent.filter(request => request.type.startsWith('set_'))).toEqual([
      { type: 'set_model', id: expect.any(String), provider: selected.provider, modelId: selected.id },
      { type: 'set_thinking_level', id: expect.any(String), level: 'high' },
    ]);
    expect(f.recordModel).not.toHaveBeenCalled();
    const count = f.sent.length;
    f.host.attach('s', owner); await f.host.start('s', owner, target, async () => {});
    expect(f.sent).toHaveLength(count);
    await f.host.stopAll();
  });
  it('silently keeps the provider default when unavailable and restores its own supported remembered level', async () => {
    const f = preferred({ defaultModel: nativeModelKey('missing', selected.id), levels: { [originalKey]: 'high', [selectedKey]: 'off' } });
    const snapshot = await f.host.start('s', owner, target, async () => {});
    expect(snapshot.projection).toMatchObject({ model: original, thinkingLevel: 'high' });
    expect(snapshot.error).toBeUndefined();
    expect(f.sent.filter(request => request.type === 'set_model')).toHaveLength(0);
    expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it.each([false, true])('leaves unsupported or disabled remembered thinking alone (remember=%s)', async remember => {
    const f = preferred({ remember, levels: { [originalKey]: remember ? 'max' : 'high' } });
    const snapshot = await f.host.start('s', owner, target, async () => {});
    expect(snapshot.projection.thinkingLevel).toBe('low');
    expect(f.sent.filter(request => request.type.startsWith('set_'))).toHaveLength(0);
    expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it('does not trust an initial detail seed invalidated while optional preferences are inspected', async () => {
    const f = preferred();
    f.modelPreferences.mockImplementation(() => {
      f.state.thinkingLevel = 'high';
      f.record({ type: 'thinking_level_changed', level: 'high' });
      return f.preferences;
    });
    const snapshot = await f.host.start('s', owner, target, async () => {});
    expect(snapshot.projection.thinkingLevel).toBe('high');
    expect(f.sent.filter(request => request.type === 'get_state')).toHaveLength(2);
    await f.host.stopAll();
  });
  it('allows exact startup dialog answers while model_select awaits confirmation, but no ordinary operations', async () => {
    const f = preferred({ defaultModel: selectedKey });
    let selection: PiRecord | undefined;
    f.onRequest(request => {
      if (request.type === 'set_model') {
        selection = request; f.manual(); f.state.model = selected;
        f.record({ type: 'extension_ui_request', method: 'confirm', id: 'startup-confirm', title: 'Switch model?' });
      }
    });
    const starting = f.host.start('s', owner, target, async () => {}); await tick();
    const snapshot = f.host.attach('s', owner);
    expect(snapshot.phase).toBe('starting');
    expect(snapshot.projection.dialogs.map(dialog => dialog.id)).toEqual(['startup-confirm']);
    await expect(f.host.prompt('s', owner, 'not yet')).rejects.toThrow('not live');
    await expect(f.host.setThinking('s', owner, 'high')).rejects.toThrow('not live');
    await expect(f.host.dialog('s', { ...owner, webContentsId: 99 }, snapshot.generation, 'startup-confirm', { confirmed: true })).rejects.toThrow('Unauthorized');
    await expect(f.host.dialog('s', owner, 'stale', 'startup-confirm', { confirmed: true })).rejects.toThrow('Stale');
    await expect(f.host.dialog('s', owner, snapshot.generation, 'missing', { confirmed: true })).rejects.toThrow('Stale');
    await f.host.dialog('s', owner, snapshot.generation, 'startup-confirm', { confirmed: true });
    expect(f.sent.find(request => request.type === 'extension_ui_response')).toEqual({ type: 'extension_ui_response', id: 'startup-confirm', confirmed: true });
    f.automatic(); f.record({ type: 'response', command: 'set_model', id: selection!.id, success: true, data: selected });
    expect((await starting).projection.model).toEqual(selected);
    await expect(f.host.dialog('s', owner, snapshot.generation, 'startup-confirm', { confirmed: true })).rejects.toThrow('Stale');
    expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it.each(['model', 'thinking'])('rejects stale %s context at receipt without writing or recording', async operation => {
    const f = preferred(); const snapshot = await f.host.start('s', owner, target, async () => {});
    const count = f.sent.length;
    const context = { generation: snapshot.generation, conversation: 'stale-conversation' };
    await expect(operation === 'model'
      ? f.host.setModel('s', owner, selected.provider, selected.id, context)
      : f.host.setThinking('s', owner, 'high', context)).rejects.toThrow('Stale');
    expect(f.sent).toHaveLength(count); expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it('does not even inspect preferences on resume', async () => {
    const f = preferred({ defaultModel: selectedKey, levels: { [originalKey]: 'high' } });
    const sessionFile = piSessionsDir() + '\\project\\saved.jsonl';
    f.rpcData.set('get_state', { ...f.state, sessionFile });
    const snapshot = await f.host.start('s', owner, target, async () => {}, { sessionFile });
    expect(snapshot.projection).toMatchObject({ model: original, thinkingLevel: 'low' });
    expect(f.modelPreferences).not.toHaveBeenCalled();
    expect(f.sent.some(request => request.type === 'get_available_models' || request.type.startsWith('set_'))).toBe(false);
    await f.host.stopAll();
  });
  it('restores a supported remembered level on explicit selection and records the confirmed result once', async () => {
    const f = preferred({ levels: { [selectedKey]: 'high' } });
    await f.host.start('s', owner, target, async () => {});
    expect(await f.host.setModel('s', owner, selected.provider, selected.id)).toEqual(selected);
    expect(f.host.attach('s', owner).projection).toMatchObject({ model: selected, thinkingLevel: 'high' });
    expect(f.sent.filter(request => request.type === 'set_thinking_level')).toHaveLength(1);
    expect(f.recordModel.mock.calls).toEqual([[selectedKey]]);
    await f.host.stopAll();
  });
  it.each([false, true])('records selection without restoring unsupported or disabled levels (remember=%s)', async remember => {
    const f = preferred({ remember, levels: { [selectedKey]: remember ? 'max' : 'high' } });
    await f.host.start('s', owner, target, async () => {});
    await f.host.setModel('s', owner, selected.provider, selected.id);
    expect(f.sent.filter(request => request.type === 'set_thinking_level')).toHaveLength(0);
    expect(f.recordModel).toHaveBeenCalledExactlyOnceWith(selectedKey);
    await f.host.stopAll();
  });
  it('records the supported actual clamp from explicit thinking, not the requested level', async () => {
    const f = preferred(); await f.host.start('s', owner, target, async () => {});
    f.onRequest(request => { if (request.type === 'set_thinking_level') f.state.thinkingLevel = 'high'; });
    await f.host.setThinking('s', owner, 'max');
    expect(f.recordModel).toHaveBeenCalledExactlyOnceWith(originalKey, 'high');
    expect(f.sent.filter(request => request.type === 'set_thinking_level')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('records no invented level when the provider cannot report capabilities', async () => {
    const f = preferred(); await f.host.start('s', owner, target, async () => {});
    f.rpcData.set('get_available_thinking_levels', {});
    await f.host.setThinking('s', owner, 'high');
    expect(f.recordModel).toHaveBeenCalledExactlyOnceWith(originalKey, undefined);
    await f.host.stopAll();
  });
  it.each(['set_model', 'set_thinking_level'])('never records or replays rejected explicit %s', async command => {
    const f = preferred(); await f.host.start('s', owner, target, async () => {}); f.manual();
    const operation = command === 'set_model'
      ? f.host.setModel('s', owner, selected.provider, selected.id) : f.host.setThinking('s', owner, 'high');
    const rejected = expect(operation).rejects.toThrow('selection failed');
    await tick();
    const request = f.sent.findLast(request => request.type === command)!;
    f.automatic(); f.record({ type: 'response', command, id: request.id, success: false, error: 'selection failed' });
    for (const pending of f.sent.filter(request => request.type === 'get_state').slice(1)) {
      f.record({ type: 'response', command: pending.type, id: pending.id, success: true, data: f.state });
    }
    await rejected;
    expect(f.recordModel).not.toHaveBeenCalled();
    expect(f.sent.filter(request => request.type === command)).toHaveLength(1);
    await f.host.stopAll();
  });
  it.each(['set_model', 'set_thinking_level'])('refuses queued %s after conversation replacement', async command => {
    const f = preferred(); await f.host.start('s', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: '11111111-2222-4333-8444-555555555555' });
    f.holdNextWrite('get_available_models'); const blocker = f.host.models('s', owner); await f.held;
    const operation = command === 'set_model'
      ? f.host.setModel('s', owner, selected.provider, selected.id) : f.host.setThinking('s', owner, 'high');
    const rejected = expect(operation).rejects.toThrow('Stale');
    f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: '22222222-2222-4333-8444-555555555555' });
    f.releaseWrite(); await blocker; await rejected;
    expect(f.sent.some(request => request.type === command)).toBe(false);
    expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it('never restores or records an older model selection after a newer confirmed selection', async () => {
    const f = preferred({ levels: { [selectedKey]: 'high' } });
    await f.host.start('s', owner, target, async () => {}); f.manual();
    const older = f.host.setModel('s', owner, selected.provider, selected.id);
    const rejected = expect(older).rejects.toThrow('Stale');
    await tick(); const request = f.sent.at(-1)!;
    f.automatic(); await f.host.setModel('s', owner, original.provider, original.id);
    f.record({ type: 'response', command: 'set_model', id: request.id, success: true, data: selected });
    await rejected;
    expect(f.sent.filter(request => request.type === 'set_thinking_level')).toHaveLength(0);
    expect(f.recordModel.mock.calls).toEqual([[originalKey]]);
    await f.host.stopAll();
  });
  it('does not restore or record a confirmed model response after shutdown', async () => {
    const f = preferred({ levels: { [selectedKey]: 'high' } });
    await f.host.start('s', owner, target, async () => {}); f.manual();
    const operation = f.host.setModel('s', owner, selected.provider, selected.id);
    const rejected = expect(operation).rejects.toThrow();
    await tick(); f.close(); await rejected;
    expect(f.sent.filter(request => request.type === 'set_thinking_level')).toHaveLength(0);
    expect(f.recordModel).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
});

describe('native Pi restore backend', () => {
  const file = piSessionsDir() + '\\project\\saved.jsonl';
  it.each([null, '', 3, undefined])('rejects explicitly malformed session handles (%s)', async sessionFile => {
    const f = fixture();
    await expect(f.host.start('s', owner, target, async () => {}, { sessionFile } as any)).rejects.toThrow('options');
    expect(f.spawn).not.toHaveBeenCalled();
  });
  it.each([undefined, null, 'different'] as const)('rejects mismatched restore state before history or live (%s)', async reported => {
    const f = fixture();
    f.rpcData.set('get_state', { sessionId: 'other', sessionFile: reported === 'different' ? file.replace('saved', 'other') : reported });
    f.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'wrong conversation' }] });
    await expect(f.host.start('s', owner, target, async () => {}, { sessionFile: file })).rejects.toThrow('different or missing session');
    const snapshot = f.host.attach('s', owner);
    expect(snapshot.phase).toBe('failed'); expect(snapshot.sessionFile).toBeUndefined();
    expect(snapshot.projection.entries).toEqual([]);
    expect(f.sent.some(r => r.type === 'get_messages')).toBe(false);
    await f.host.stopAll();
  });
  it.skipIf(process.platform === 'win32')('coalesces macOS symlink aliases without lowercasing distinct paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-host-sessions-'));
    const mac = { host: 'darwin' as const, cwd: dir };
    const saved = join(dir, 'saved.jsonl'); const alias = join(dir, 'alias.jsonl');
    writeFileSync(saved, '{}\n'); symlinkSync(saved, alias);
    const f = fixture(); f.rpcData.set('get_state', { sessionId: 'A', sessionFile: saved });
    try {
      await f.host.start('a', owner, mac, async () => {}, { sessionFile: alias });
      await expect(f.host.start('b', owner, mac, async () => {}, { sessionFile: saved })).rejects.toThrow('writer');
      const next = fixture(); const different = join(dir, 'SAVED.jsonl');
      expect((f.host as any).sessionKey(mac, different) === (f.host as any).sessionKey(mac, saved)).toBe(existsSync(different));
      expect((f.host as any).sessionKey(mac, join(dir, 'missing.jsonl'))).not.toBe((f.host as any).sessionKey(mac, join(dir, 'MISSING.jsonl')));
      next.rpcData.set('get_state', { sessionId: 'C', sessionFile: join(dir, 'other.jsonl') });
      f.spawn.mockReturnValue(next.child);
      await f.host.start('c', owner, mac, async () => {}, { sessionFile: join(dir, 'other.jsonl') });
    } finally { await f.host.stopAll(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('stops a conversation switch that conflicts with another live writer', async () => {
    const f = fixture(); f.rpcData.set('get_state', { sessionId: 'A', sessionFile: file });
    await f.host.start('a', owner, target, async () => {}, { sessionFile: file });
    const next = fixture(); const other = file.replace('saved', 'other');
    next.rpcData.set('get_state', { sessionId: 'B', sessionFile: other }); f.spawn.mockReturnValue(next.child);
    await f.host.start('b', owner, target, async () => {}, { sessionFile: other });
    f.force.mockImplementation(async child => { if (child === next.child) next.close(); else f.close(); });
    next.rpcData.set('get_state', { sessionId: 'A', sessionFile: file }); next.record({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('a', owner).phase).toBe('live');
    expect(f.host.attach('b', owner).phase).toBe('failed');
    expect(f.host.attach('b', owner).sessionFile).toBe(other);
    expect(next.sent.filter(r => r.type === 'get_messages')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('reserves normalized paths before validation across owners and releases failed no-child attempts', async () => {
    const f = fixture(); const gate = deferred();
    f.sessionExists.mockImplementation(async () => { await gate.promise; return false; });
    const a = f.host.start('a', owner, target, async () => {}, { sessionFile: file });
    const rejected = expect(a).rejects.toThrow('missing');
    await expect(f.host.start('b', { windowId: 'other', webContentsId: 2 }, target, async () => {}, { sessionFile: file.toUpperCase().replaceAll('\\', '/') })).rejects.toThrow('writer');
    gate.resolve(); await rejected; expect(f.spawn).not.toHaveBeenCalled();
    f.sessionExists.mockResolvedValue(true);
    const retry = await f.host.start('a', owner, target, async () => {}, { sessionFile: file, restart: true });
    expect(retry.sessionFile).toBe(file); expect(f.invocation).toHaveBeenLastCalledWith(target, file);
    await f.host.stopAll();
  });
  it('keeps a Windows reservation until confirmed cleanup, then allows a different window', async () => {
    const f = fixture(); await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    const gate = deferred(); f.force.mockImplementation(async () => { await gate.promise; });
    const stopping = f.host.stop('s', owner);
    await new Promise(resolve => setImmediate(resolve));
    await expect(f.host.start('other', { windowId: 'w2', webContentsId: 2 }, target, async () => {}, { sessionFile: file })).rejects.toThrow('writer');
    gate.resolve(); await stopping;
    const next = fixture(); next.rpcData.set('get_state', { sessionFile: file }); f.spawn.mockReturnValue(next.child);
    expect((await f.host.start('other', { windowId: 'w2', webContentsId: 2 }, target, async () => {}, { sessionFile: file, restart: true })).sessionFile).toBe(file);
    await f.host.stopAll();
  });
  it('holds a WSL writer across stopping and uncertain wrapper cleanup, ignoring cwd and user', async () => {
    const f = fixture(); const linux = { host: 'wsl' as const, distro: 'Ubuntu', cwd: '/work', user: 'one' };
    await f.host.start('s', owner, linux, async () => {}, { sessionFile: '/tmp/s.jsonl' });
    f.force.mockRejectedValue(new Error('identity unavailable'));
    await expect(f.host.stop('s', owner)).rejects.toThrow('identity unavailable');
    await expect(f.host.start('other', { windowId: 'w2', webContentsId: 2 }, { ...linux, distro: 'UBUNTU', cwd: '/', user: 'two' }, async () => {}, { sessionFile: '/tmp/./s.jsonl' })).rejects.toThrow('writer');
    await expect(f.host.start('s', owner, linux, async () => {}, { sessionFile: '/tmp/s.jsonl', restart: true })).rejects.toThrow('safely');
    expect(() => f.host.start('s', { windowId: 'w2', webContentsId: 2 }, linux, async () => {})).toThrow('Unauthorized');
    f.force.mockResolvedValue();
    f.child.stderr.emit('data', Buffer.from('wmux-pi-native-root:{"pid":432,"startTime":"789"}\n'));
    await f.host.forceAll(); expect(f.host.pendingCount).toBe(0);
  });
  it.each([
    { diagnostic: 'Native Pi session missing, empty or not a regular file', sessionFile: '/tmp/s.jsonl' },
    { diagnostic: 'cd: missing directory', sessionFile: undefined },
    { diagnostic: 'Linux Node unavailable', sessionFile: undefined },
    { diagnostic: 'Linux Pi unavailable', sessionFile: undefined },
  ])('makes tagged WSL startup failure retryable only after verified cleanup: $diagnostic', async ({ diagnostic, sessionFile }) => {
    const f = fixture(); f.manual(); const linux = { host: 'wsl' as const, distro: 'Ubuntu', cwd: '/work' };
    const options = sessionFile ? { sessionFile } : {};
    const launch = f.host.start('s', owner, linux, async () => {}, options);
    const rejected = expect(launch).rejects.toThrow('exited');
    await new Promise(resolve => setImmediate(resolve));
    expect(f.invocation).toHaveBeenLastCalledWith(linux, sessionFile);
    f.child.stderr.write('wmux-pi-native-root:{"pid":432,"startTime":"789"}\n' + diagnostic + '\n');
    f.force.mockRejectedValue(Error('cleanup unproved'));
    f.close(); await rejected;
    await expect(f.host.stop('s', owner, false)).rejects.toThrow('cleanup unproved');
    await expect(f.host.start('s', owner, linux, async () => {}, { ...options, restart: true })).rejects.toThrow('safely');
    expect(f.spawn).toHaveBeenCalledOnce();
    f.force.mockImplementation(async () => {});
    await f.host.stop('s', owner, false);
    expect(f.force.mock.calls[0][2]).toEqual({ pid: 432, startTime: '789' });
    const next = fixture(); next.rpcData.set('get_state', { sessionFile }); f.spawn.mockReturnValue(next.child);
    const restarted = await f.host.start('s', owner, linux, async () => {}, { ...options, restart: true });
    expect(restarted.sessionFile).toBe(sessionFile ?? null);
    await f.host.stopAll();
  });
  it('requires captured resume targets, keeps failures idempotent and reauthorizes explicit retries', async () => {
    const f = fixture(); const auth = vi.fn(async () => {});
    await expect(f.host.start('s', owner, { host: 'context' }, auth, { sessionFile: file })).rejects.toThrow('captured');
    const failed = f.host.attach('s', owner);
    expect(failed.sessionFile).toBeUndefined();
    expect((await f.host.start('s', owner, target, auth)).generation).toBe(failed.generation);
    await expect(f.host.start('s', owner, target, async () => { throw Error('revoked'); }, { restart: true })).rejects.toThrow('revoked');
    expect(f.spawn).not.toHaveBeenCalled();
    const live = await f.host.start('s', owner, target, auth, { restart: true });
    expect(live.generation).not.toBe(failed.generation); expect(live.sessionFile).toBeNull();
    await expect(f.host.start('s', owner, target, auth, { restart: true })).rejects.toThrow('safely');
    await f.host.stopAll();
  });
  it('restarts owned tombstones once with fresh authorization and ignores late old close callbacks', async () => {
    const f = fixture(); const first = await f.host.start('s', owner, target, async () => {});
    const oldClose = f.child.listeners('close')[0] as () => void;
    const oldData = f.child.stdout.listeners('data')[0] as (bytes: Buffer) => void;
    await f.host.stop('s', owner);
    const second = fixture(); f.spawn.mockReturnValue(second.child);
    const auth = vi.fn(async () => {});
    const a = f.host.start('s', owner, target, auth, { restart: true });
    const b = f.host.start('s', owner, target, auth, { restart: true });
    expect(a).toBe(b); const live = await a;
    expect(live.generation).not.toBe(first.generation); expect(auth).toHaveBeenCalledOnce();
    oldClose(); oldData(Buffer.from('invalid late JSON\n'));
    expect(f.host.attach('s', owner).phase).toBe('live');
    await f.host.stopAll();
  });
  it('reauthorizes a cleaned foreign lifetime for normal saved restore exactly once', async () => {
    const f = fixture(); const other = { windowId: 'win-2', webContentsId: 2 };
    const first = await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    const oldClose = f.child.listeners('close')[0] as () => void;
    await f.host.closeOwner(owner);
    expect((await f.host.start('s', owner, target, async () => { throw Error('unused'); })).generation).toBe(first.generation);
    expect(() => f.host.attach('s', other)).toThrow('Unauthorized');
    await expect(f.host.prompt('s', other, 'private')).rejects.toThrow('Unauthorized');
    await expect(f.host.models('s', other)).rejects.toThrow('Unauthorized');
    await expect(f.host.dialog('s', other, first.generation, 'question', { value: 'answer' })).rejects.toThrow('Unauthorized');
    expect(() => f.host.stop('s', other)).toThrow('Unauthorized');
    const next = fixture(); next.manual(); f.spawn.mockReturnValue(next.child);
    const gate = deferred(); const auth = vi.fn(() => gate.promise);
    const a = f.host.start('s', other, target, auth, { sessionFile: file });
    const b = f.host.start('s', other, target, auth, { sessionFile: file });
    expect(a).toBe(b); expect(auth).toHaveBeenCalledOnce();
    expect(f.host.attach('s', other).sessionFile).toBeUndefined();
    expect(f.host.attach('s', other).projection).toEqual(emptyPiProjection());
    gate.resolve(); await new Promise(resolve => setImmediate(resolve));
    next.record({ type: 'response', command: 'get_state', id: next.sent[0].id, success: true, data: { sessionFile: file } });
    await new Promise(resolve => setImmediate(resolve));
    const message = { role: 'assistant', content: 'saved history' };
    next.record({ type: 'response', command: 'get_messages', id: next.sent[1].id, success: true, data: { messages: [message] } });
    const restored = await a;
    expect(restored.generation).not.toBe(first.generation);
    expect(restored.sessionFile).toBe(file);
    expect(restored.projection.entries.map(e => e.message)).toEqual([message]);
    expect(f.invocation).toHaveBeenLastCalledWith(target, file);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    oldClose(); expect(f.host.attach('s', other).phase).toBe('live');
    expect(() => f.host.attach('s', owner)).toThrow('Unauthorized');
    await expect(f.host.prompt('s', owner, 'private')).rejects.toThrow('Unauthorized');
    await expect(f.host.setModel('s', owner, 'provider', 'model')).rejects.toThrow('Unauthorized');
    expect(() => f.host.stop('s', owner)).toThrow('Unauthorized');
    next.automatic(); await f.host.closeOwner(other);
  });
  it('keeps an authorized foreign resume failure explicit without starting a fresh conversation', async () => {
    const f = fixture(); const other = { windowId: 'win-2', webContentsId: 2 };
    await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    await f.host.closeOwner(owner);
    f.sessionExists.mockResolvedValue(false);
    const auth = vi.fn(async () => {});
    await expect(f.host.start('s', other, target, auth, { sessionFile: file })).rejects.toThrow('missing');
    expect(auth).toHaveBeenCalledOnce(); expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.host.attach('s', other).phase).toBe('failed');
    expect(() => f.host.attach('s', owner)).toThrow('Unauthorized');
    expect((await f.host.start('s', other, target, auth, { sessionFile: file })).phase).toBe('failed');
    expect(auth).toHaveBeenCalledOnce();
    await f.host.closeOwner(other);
  });
  it.each(['denied', 'timeout', 'close', 'quit'] as const)('restores the displaced tombstone after a foreign claim is %s', async mode => {
    vi.useFakeTimers();
    const f = fixture(); const other = { windowId: 'win-2', webContentsId: 2 };
    await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    await f.host.closeOwner(owner);
    const previous = f.host.attach('s', owner); const gate = deferred();
    const attempt = f.host.start('s', other, target, mode === 'denied' ? async () => { throw Error('denied'); } : () => gate.promise, { sessionFile: file });
    const rejected = expect(attempt).rejects.toThrow(mode === 'denied' ? 'denied' : mode === 'timeout' ? 'deadline' : 'cancelled');
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(201);
    if (mode === 'close') await f.host.closeOwner(other);
    if (mode === 'quit') await f.host.stopAll();
    if (mode !== 'timeout') gate.resolve();
    await rejected;
    expect(f.host.attach('s', owner)).toEqual(previous);
    expect(() => f.host.attach('s', other)).toThrow('Unauthorized');
    expect(f.spawn).toHaveBeenCalledOnce(); expect(f.host.pendingCount).toBe(0);
    if (mode !== 'quit') {
      const next = fixture(); next.rpcData.set('get_state', { sessionFile: file }); f.spawn.mockReturnValue(next.child);
      const restarted = await f.host.start('s', owner, target, async () => {}, { restart: true, sessionFile: file });
      expect(restarted.generation).not.toBe(previous.generation);
      expect(restarted.sessionFile).toBe(file);
      gate.resolve(); await vi.advanceTimersByTimeAsync(0);
      expect(f.host.attach('s', owner).generation).toBe(restarted.generation);
      await f.host.closeOwner(owner);
    }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('publishes only persisted handles and metadata refresh never overrides retry busy state', async () => {
    const f = fixture(); f.manual();
    const launch = f.host.start('s', owner, target, async () => {});
    await new Promise(resolve => setImmediate(resolve));
    f.record({ type: 'response', command: 'get_state', id: f.sent[0].id, success: true, data: { sessionFile: file } });
    await new Promise(resolve => setImmediate(resolve));
    f.sessionExists.mockResolvedValue(false);
    f.record({ type: 'response', command: 'get_messages', id: f.sent[1].id, success: true, data: { messages: [] } });
    expect((await launch).sessionFile).toBeNull();
    f.sessionExists.mockResolvedValue(true);
    f.record({ type: 'auto_retry_start' });
    f.record({ type: 'message_end', message: { role: 'assistant', timestamp: 2, content: 'done' } });
    await new Promise(resolve => setImmediate(resolve));
    const refresh = f.sent.at(-1)!;
    f.record({ type: 'response', command: 'get_state', id: refresh.id, success: true, data: { sessionFile: file, isStreaming: false } });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('s', owner).sessionFile).toBe(file);
    expect(f.host.attach('s', owner).projection.busy).toBe(true);
    f.automatic(); await f.host.stopAll();
  });
  it('keeps an unchanged proven handle through unavailable probes, but checks new session files', async () => {
    const f = fixture(); const linux = { host: 'wsl' as const, distro: 'Ubuntu', cwd: '/work' };
    const saved = '/tmp/saved.jsonl';
    await f.host.start('s', owner, linux, async () => {}, { sessionFile: saved });
    expect(f.sessionExists).toHaveBeenCalledTimes(1);
    f.sessionExists.mockResolvedValue(false); f.manual();
    const refresh = async (sessionFile: string) => {
      f.record({ type: 'agent_settled' });
      await new Promise(resolve => setImmediate(resolve));
      f.record({ type: 'response', command: 'get_state', id: f.sent.at(-1)!.id, success: true, data: { sessionFile } });
      await new Promise(resolve => setImmediate(resolve));
    };
    await refresh(saved);
    expect(f.host.attach('s', owner).sessionFile).toBe(saved);
    expect(f.sessionExists).toHaveBeenCalledTimes(1);
    await refresh('/tmp/new-unpersisted.jsonl');
    expect(f.host.attach('s', owner).sessionFile).toBeNull();
    expect(f.sessionExists).toHaveBeenCalledTimes(2);
    f.automatic(); await f.host.stopAll();
  });
  it('refreshes session metadata after a late handled prompt response without a run or attention acknowledgment', async () => {
    vi.useFakeTimers(); const f = fixture();
    await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    f.manual(); const prompt = expect(f.host.prompt('s', owner, '/switch-after-dialog')).rejects.toThrow('prompt deadline');
    await vi.advanceTimersByTimeAsync(0);
    const request = f.sent.find(r => r.type === 'prompt')!;
    f.record({ type: 'extension_ui_request', method: 'input', id: 'question' });
    await vi.advanceTimersByTimeAsync(201); await prompt;
    expect(f.sent.filter(r => r.type === 'get_state')).toHaveLength(1);
    const count = f.report.mock.calls.length;
    f.record({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'handled' } });
    await vi.advanceTimersByTimeAsync(0);
    const refresh = f.sent.at(-1)!; expect(refresh.type).toBe('get_state');
    const changed = file.replace('saved', 'changed');
    f.record({ type: 'response', command: 'get_state', id: refresh.id, success: true, data: { sessionFile: changed } });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.host.attach('s', owner).sessionFile).toBe(changed);
    expect(f.host.attach('s', owner).projection.dialogs).toEqual([]);
    expect(f.report.mock.calls.length).toBeGreaterThan(count);
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false });
    expect(f.sent.filter(r => r.type === 'get_state')).toHaveLength(2);
    f.automatic(); await f.host.stopAll();
  });
  it('does not let a delayed metadata probe publish over a restarted generation', async () => {
    const f = fixture(); await f.host.start('s', owner, target, async () => {});
    const gate = deferred(); f.sessionExists.mockImplementation(async () => { await gate.promise; return true; });
    f.manual(); f.record({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    f.record({ type: 'response', command: 'get_state', id: f.sent.at(-1)!.id, success: true, data: { sessionFile: file } });
    await new Promise(resolve => setImmediate(resolve));
    f.automatic(); await f.host.stop('s', owner);
    const next = fixture(); f.spawn.mockReturnValue(next.child);
    const restarted = await f.host.start('s', owner, target, async () => {}, { restart: true });
    gate.resolve(); await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('s', owner)).toEqual(restarted); expect(restarted.sessionFile).toBeNull();
    await f.host.stopAll();
  });
  it('refreshes changed session metadata in order and replays it identically to attachment', async () => {
    vi.useFakeTimers(); const f = fixture(); const initial = await f.host.start('s', owner, target, async () => {});
    f.manual(); f.record({ type: 'agent_settled' });
    await vi.advanceTimersByTimeAsync(0);
    const first = f.sent.at(-1)!;
    f.record({ type: 'agent_settled' }); f.record({ type: 'agent_settled' });
    expect(f.sent.filter(r => r.type === 'get_state')).toHaveLength(2);
    f.record({ type: 'response', command: 'get_state', id: first.id, success: true, data: { sessionFile: file } });
    await vi.advanceTimersByTimeAsync(0);
    const second = f.sent.at(-1)!; expect(second.id).not.toBe(first.id);
    f.record({ type: 'response', command: 'get_state', id: second.id, success: true, data: { sessionFile: file.replace('saved', 'changed') } });
    await vi.advanceTimersByTimeAsync(20);
    expect(f.host.attach('s', owner).sessionFile).toBe(file.replace('saved', 'changed'));
    expect(f.publish.mock.calls.reduce((s, call) => applyPiNativeBatch(s, call[1]), initial)).toEqual(f.host.attach('s', owner));
    f.automatic(); await f.host.stopAll();
  });
  it('reloads authoritative history on extension switches and rejects obsolete history responses', async () => {
    const f = fixture();
    f.rpcData.set('get_state', { sessionId: 'A', sessionFile: file });
    f.rpcData.set('get_messages', { messages: [{ role: 'user', content: 'only A' }] });
    const initial = await f.host.start('s', owner, target, async () => {}, { sessionFile: file });
    f.record({ type: 'entry_appended', entry: { type: 'custom', id: 'a', customType: 'subagents:record', data: { id: 'agent-a', status: 'completed' } } });
    f.record({ type: 'extension_ui_request', method: 'input', id: 'stale-dialog' });
    f.manual();
    const switchTo = async (id: string) => {
      f.record({ type: 'agent_settled' });
      await new Promise(resolve => setImmediate(resolve));
      const request = f.sent.filter(r => r.type === 'get_state').at(-1)!;
      f.record({ type: 'response', command: 'get_state', id: request.id, success: true, data: { sessionId: id, sessionFile: file } });
      await new Promise(resolve => setImmediate(resolve));
      return f.sent.filter(r => r.type === 'get_messages').at(-1)!;
    };
    const b = await switchTo('B');
    const reset = f.host.attach('s', owner);
    expect(reset.generation).toBe(initial.generation); expect(reset.projection.entries).toEqual([]);
    expect(reset.projection.subagents ?? []).toEqual([]); expect(reset.projection.dialogs).toEqual([]);
    const c = await switchTo('C');
    f.record({ type: 'response', command: 'get_messages', id: b.id, success: true, data: { messages: [{ role: 'user', content: 'obsolete B' }] } });
    f.record({ type: 'message_start', message: { role: 'assistant', timestamp: 3, content: [] } });
    f.record({ type: 'response', command: 'get_messages', id: c.id, success: true, data: { messages: [{ role: 'user', content: 'only C' }] } });
    await new Promise(resolve => setImmediate(resolve));
    f.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'stream C' } });
    expect(f.host.attach('s', owner).projection.entries.map(e => e.message.content)).toEqual(['only C', [{ type: 'text', text: 'stream C' }]]);
    f.automatic(); await f.host.stopAll();
  });
  it('keeps the first conversation when its initially unwritten session file becomes persistent', async () => {
    const f = fixture();
    f.rpcData.set('get_state', { sessionId: 'A', sessionFile: file });
    f.sessionExists.mockResolvedValue(false);
    f.rpcData.set('get_messages', { messages: [{ role: 'user', timestamp: 1, content: 'first' }] });
    expect((await f.host.start('s', owner, target, async () => {})).sessionFile).toBeNull();
    f.sessionExists.mockResolvedValue(true); f.record({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('s', owner).sessionFile).toBe(file);
    expect(f.sent.filter(r => r.type === 'get_messages')).toHaveLength(1);
    expect(f.host.attach('s', owner).projection.entries).toHaveLength(1);
    await f.host.stopAll();
  });
  it('prepends resumed history without losing a newer active message or reloading on attach', async () => {
    const f = fixture(); f.manual();
    const launch = f.host.start('s', owner, target, async () => {});
    await new Promise(resolve => setImmediate(resolve));
    f.record({ type: 'response', command: 'get_state', id: f.sent[0].id, success: true, data: {} });
    await new Promise(resolve => setImmediate(resolve));
    f.record({ type: 'message_start', message: { role: 'assistant', timestamp: 3, content: [] } });
    const active = f.host.attach('s', owner).projection.active;
    f.record({ type: 'response', command: 'get_messages', id: f.sent[1].id, success: true, data: { messages: [{ role: 'user', timestamp: 1, content: 'old' }, { role: 'assistant', timestamp: 2, content: 'answer' }] } });
    await launch;
    f.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'new' } });
    const s = f.host.attach('s', owner);
    expect(s.projection.entries.map(e => e.message.timestamp)).toEqual([1, 2, 3]);
    expect(s.projection.active).toBe(active); expect(s.projection.entries[2].message.content).toEqual([{ type: 'text', text: 'new' }]);
    f.host.attach('s', owner); expect(f.sent.filter(r => r.type === 'get_messages')).toHaveLength(1);
    f.automatic(); await f.host.stopAll();
  });
});

describe('native Pi host lifetime', () => {
  it.each(['open', 'answered', 'notification'] as const)('diagnoses only blocking dialogs on the first get_state timeout (%s)', async mode => {
    vi.useFakeTimers();
    const f = fixture(); f.manual();
    const message = mode === 'notification' ? 'Native Pi get_state deadline' : 'Native Pi startup timed out after an extension dialog';
    const failed = expect(f.host.start('s', owner, target, async () => {})).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(0);
    f.record({ type: 'extension_ui_request', id: 'early', method: mode === 'notification' ? 'notify' : 'confirm', message: 'Private extension text' });
    if (mode === 'answered') await f.host.dialog('s', owner, f.host.attach('s', owner).generation, 'early', { confirmed: true });
    expect(f.sent.map(request => request.type)).toEqual(mode === 'answered' ? ['get_state', 'extension_ui_response'] : ['get_state']);
    f.automatic();
    await vi.advanceTimersByTimeAsync(201);
    await failed;
    expect(f.host.attach('s', owner).error).toBe(`Error: ${message}`);
  });
  it.each(['select', 'confirm', 'input', 'editor'])('writes the exact %s response once and rejects stale generation/request', async method => {
    const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', id: 'q', method, options: ['selected'] });
    const answer = method === 'confirm' ? { confirmed: false } : { value: 'selected' };
    await expect(f.host.dialog('surf-1', owner, 'old', 'q', answer)).rejects.toThrow('Stale');
    await f.host.dialog('surf-1', owner, initial.generation, 'q', answer);
    await expect(f.host.dialog('surf-1', owner, initial.generation, 'q', answer)).rejects.toThrow('Stale');
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toEqual([{ type: 'extension_ui_response', id: 'q', ...answer }]);
    f.record({ type: 'extension_ui_request', id: 'cancel', method });
    await f.host.dialog('surf-1', owner, initial.generation, 'cancel', { cancelled: true });
    expect(f.sent.at(-1)).toEqual({ type: 'extension_ui_response', id: 'cancel', cancelled: true });
    f.record({ type: 'extension_ui_request', id: 'exit', method }); f.close();
    expect(f.host.attach('surf-1', owner).projection.dialogs).toEqual([]);
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toHaveLength(2); await f.host.stopAll();
  });
  it('declares attention without text or keys; transmission is not completion and lifecycle supersedes stale forms', async () => {
    const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    expect(f.report).toHaveBeenLastCalledWith('surf-1', { awaitingHuman: false, runDepth: 0, reason: undefined, choices: [] });
    f.record({ type: 'agent_start' });
    f.record({ type: 'extension_ui_request', method: 'input', id: 'q', title: 'secret' });
    expect(f.report).toHaveBeenLastCalledWith('surf-1', { awaitingHuman: true, runDepth: 1, reason: 'Answer in the native Pi pane', choices: [] });
    await f.host.dialog('surf-1', owner, initial.generation, 'q', { value: 'answer' });
    const count = f.report.mock.calls.length;
    f.record({ type: 'agent_end' }); expect(f.report).toHaveBeenCalledTimes(count);
    f.record({ type: 'auto_retry_start' });
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false, runDepth: 1 });
    expect(f.host.attach('surf-1', owner).projection.busy).toBe(true);
    f.record({ type: 'extension_ui_request', method: 'confirm', id: 'stale' });
    f.record({ type: 'agent_settled' });
    expect(f.host.attach('surf-1', owner).projection.dialogs).toHaveLength(1);
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false, runDepth: 0 });
    f.close(); expect(f.report).toHaveBeenLastCalledWith('surf-1'); await f.host.stopAll();
  });
  it('abort cancels live extension-command questions before abort without stopping the process', async () => {
    const f = fixture(); await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', method: 'editor', id: 'outside' });
    expect(f.host.attach('surf-1', owner).projection.busy).toBe(false);
    await f.host.abort('surf-1', owner);
    expect(f.sent.slice(-2).map(r => r.type)).toEqual(['extension_ui_response', 'abort']);
    expect(f.sent.at(-2)).toEqual({ type: 'extension_ui_response', id: 'outside', cancelled: true });
    expect(f.host.attach('surf-1', owner).phase).toBe('live'); await f.host.stopAll();
  });
  it('zero timeout has no expiry; positive expiry is main-owned across attach', async () => {
    vi.useFakeTimers(); const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', method: 'input', id: 'zero', timeout: 0 });
    f.record({ type: 'extension_ui_request', method: 'input', id: 'expires', timeout: 100 });
    await vi.advanceTimersByTimeAsync(60); f.host.attach('surf-1', owner);
    await vi.advanceTimersByTimeAsync(41);
    expect(f.host.attach('surf-1', owner).projection.dialogs.map(d => d.id)).toEqual(['zero']);
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true, runDepth: 0 });
    await expect(f.host.dialog('surf-1', owner, initial.generation, 'expires', { value: 'late' })).rejects.toThrow('Stale');
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toEqual([]);
    await f.host.abort('surf-1', owner); await f.host.stopAll();
  });
  it('answers a later question without terminal replies after a client deadline, expiry and async gap', async () => {
    vi.useFakeTimers(); const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.manual(); const prompt = expect(f.host.prompt('surf-1', owner, '/ask')).rejects.toThrow('prompt deadline');
    f.record({ type: 'extension_ui_request', method: 'input', id: 'first', timeout: 300 });
    await vi.advanceTimersByTimeAsync(201); await prompt;
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false });
    await vi.advanceTimersByTimeAsync(100);
    f.record({ type: 'extension_ui_request', method: 'input', id: 'second' });
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true });
    await f.host.dialog('surf-1', owner, initial.generation, 'second', { value: 'answer' });
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false, runDepth: 0 });
    expect(f.host.attach('surf-1', owner).projection.dialogs).toEqual([]);
    f.automatic(); await f.host.stopAll();
  });
  it('keeps queued and writing answers blocked through unrelated terminal replies, output and settlement', async () => {
    vi.useFakeTimers(); const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.manual(); f.holdNextWrite('prompt');
    const prompt = f.host.prompt('surf-1', owner, '/unrelated'); await f.held;
    f.record({ type: 'agent_start' });
    f.record({ type: 'extension_ui_request', method: 'confirm', id: 'q', timeout: 100 });
    const answer = f.host.dialog('surf-1', owner, initial.generation, 'q', { confirmed: true });
    await expect(f.host.dialog('surf-1', owner, initial.generation, 'q', { confirmed: false })).rejects.toThrow('Stale');
    const request = f.sent.find(r => r.type === 'prompt')!;
    f.record({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'handled' } });
    expect(await prompt).toBe('handled');
    for (const event of [
      { type: 'message_update' }, { type: 'tool_execution_update' }, { type: 'agent_settled' },
      { type: 'compaction_end', reason: 'manual' },
    ]) { f.record(event); expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true }); }
    expect(f.sent.some(r => r.type === 'extension_ui_response')).toBe(false);
    const entered = deferred(); let finish!: () => void;
    const originalWrite = f.child.stdin.write.bind(f.child.stdin);
    const write = vi.spyOn(f.child.stdin, 'write').mockImplementation((bytes, callback) => {
      if (JSON.parse(bytes.toString()).type !== 'extension_ui_response') return originalWrite(bytes, callback as () => void);
      finish = () => (callback as () => void)(); entered.resolve(); return true;
    });
    f.releaseWrite(); await entered.promise;
    await vi.advanceTimersByTimeAsync(101);
    for (const disposition of ['started', 'queued', 'handled']) {
      f.record({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition } });
    }
    f.record({ type: 'response', command: 'prompt', id: request.id, success: false, error: 'unrelated rejection' });
    f.record({ type: 'agent_settled' }); f.record({ type: 'compaction_end', reason: 'manual' });
    expect(f.host.attach('surf-1', owner).projection.dialogs).toEqual([]);
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true, runDepth: 0 });
    const seq = f.host.attach('surf-1', owner).seq;
    finish(); await answer; write.mockRestore();
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false, runDepth: 0 });
    expect(f.host.attach('surf-1', owner).seq).toBe(seq);
    f.automatic(); await f.host.stopAll();
  });
  it('preserves a different question emitted before an answer callback', async () => {
    const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', method: 'input', id: 'first' });
    f.holdNextResponse(); const answer = f.host.dialog('surf-1', owner, initial.generation, 'first', { value: 'answer' });
    await f.held;
    f.record({ type: 'extension_ui_request', method: 'input', id: 'second' });
    f.releaseWrite(); await answer;
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true });
    expect(f.host.attach('surf-1', owner).projection.dialogs.map(d => d.id)).toEqual(['second']);
    await f.host.dialog('surf-1', owner, initial.generation, 'second', { cancelled: true });
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false });
    await f.host.stopAll();
  });
  it.each(['error', 'close', 'deadline'] as const)('does not acknowledge or revive attention after write %s', async failure => {
    vi.useFakeTimers(); const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', method: 'input', id: 'q' });
    f.holdNextResponse(); const answer = f.host.dialog('surf-1', owner, initial.generation, 'q', { value: 'answer' });
    const result = failure === 'close' ? answer : expect(answer).rejects.toThrow(failure === 'error' ? 'write failed' : 'stdin deadline');
    await f.held;
    if (failure === 'error') f.releaseWrite(new Error('write failed'));
    else {
      if (failure === 'close') f.close(); else await vi.advanceTimersByTimeAsync(5001);
      expect(f.report).toHaveBeenLastCalledWith('surf-1');
      const count = f.report.mock.calls.length;
      f.releaseWrite(); await result;
      expect(f.report).toHaveBeenCalledTimes(count);
    }
    await result;
    expect(f.report.mock.calls.some(([, params], index) => index > 1 && params?.awaitingHuman === false)).toBe(false);
    await vi.advanceTimersByTimeAsync(2200); await f.host.stopAll();
  });
  it('settles unanswered run attention, but a subsequent claim blocks until its own write succeeds', async () => {
    const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'agent_start' }); f.record({ type: 'extension_ui_request', method: 'input', id: 'q' });
    for (const type of ['message_start', 'message_update', 'message_end', 'tool_execution_update', 'auto_retry_start']) {
      f.record({ type }); expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true });
    }
    f.record({ type: 'agent_settled' });
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false, runDepth: 0 });
    expect(f.host.attach('surf-1', owner).projection.dialogs).toHaveLength(1);
    f.holdNextResponse(); const answer = f.host.dialog('surf-1', owner, initial.generation, 'q', { value: 'late answer' });
    await f.held;
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true, runDepth: 0 });
    f.record({ type: 'agent_settled' });
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: true });
    f.releaseWrite(); await answer;
    expect(f.report.mock.lastCall?.[1]).toMatchObject({ awaitingHuman: false, runDepth: 0 });
    await f.host.stopAll();
  });
  it.each([false, true])('claims all cancellation targets before yielding to a concurrent answer (exit=%s)', async exit => {
    const f = fixture(); const initial = await f.host.start('surf-1', owner, target, async () => {});
    for (const id of ['a', 'b']) f.record({ type: 'extension_ui_request', method: 'input', id });
    f.holdNextResponse(); const abort = f.host.abort('surf-1', owner);
    const result = exit ? expect(abort).rejects.toThrow('not connected') : abort;
    expect(f.host.attach('surf-1', owner).projection.dialogs).toEqual([]);
    await f.held;
    await expect(f.host.dialog('surf-1', owner, initial.generation, 'b', { value: 'race' })).rejects.toThrow('Stale');
    if (exit) f.close();
    f.releaseWrite(); await result;
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toEqual(exit
      ? [{ type: 'extension_ui_response', id: 'a', cancelled: true }]
      : ['a', 'b'].map(id => ({ type: 'extension_ui_response', id, cancelled: true })));
    if (!exit) {
      expect(f.sent.at(-1)?.type).toBe('abort'); expect(f.host.attach('surf-1', owner).phase).toBe('live');
    }
    await f.host.stopAll();
  });
  it('bounds local notifications and keyed status without responses or declared activity', async () => {
    const f = fixture(); await f.host.start('surf-1', owner, target, async () => {}); const count = f.report.mock.calls.length;
    for (let i = 0; i < 30; i++) {
      f.record({ type: 'extension_ui_request', method: 'notify', message: '<script>private</script>', id: String(i) });
      f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: String(i), statusText: 'private' });
    }
    f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: '29', statusText: 'updated' });
    f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: '28' });
    const p = f.host.attach('surf-1', owner).projection;
    expect(p.notifications).toHaveLength(20); expect(p.statuses).toHaveLength(19);
    expect(p.statuses?.find(s => s.key === '29')?.text).toBe('updated');
    expect(f.sent.filter(r => r.type === 'extension_ui_response')).toEqual([]); expect(f.report).toHaveBeenCalledTimes(count);
    await f.host.stopAll();
  });
  it('resolves context only after authorization, publishes the canonical target and starts once', async () => {
    const gate = deferred(); const resolver = vi.fn(async () => target); const f = fixture(resolver);
    const starting = f.host.start('surf-1', owner, { host: 'context', shell: 'pwsh' }, () => gate.promise);
    expect(f.host.attach('surf-1', owner).target).toBeUndefined(); expect(resolver).not.toHaveBeenCalled();
    const duplicate = f.host.start('surf-1', owner, target, async () => {});
    expect(duplicate).toBe(starting);
    gate.resolve(); expect((await starting).target).toEqual(target);
    expect(resolver).toHaveBeenCalledOnce(); expect(f.spawn).toHaveBeenCalledOnce();
    await f.host.stopAll();
  });
  it.each(['close', 'quit'] as const)('cancels reserved discovery on %s and never spawns after late success', async action => {
    const entered = deferred(); let finish!: (target: typeof target) => void; let signal!: AbortSignal;
    const f = fixture((_context, cancellation) => { signal = cancellation; entered.resolve(); return new Promise(resolve => { finish = resolve; }); });
    const starting = f.host.start('surf-1', owner, { host: 'context', shell: 'wsl' }, async () => {});
    const rejected = expect(starting).rejects.toThrow('cancelled');
    await entered.promise;
    if (action === 'close') await f.host.stop('surf-1', owner); else await f.host.stopAll();
    expect(signal.aborted).toBe(true); finish(target); await rejected;
    expect(f.spawn).not.toHaveBeenCalled(); expect(f.invocation).not.toHaveBeenCalled();
    expect(f.host.attach('surf-1', owner).phase).toBe('stopped');
  });
  it('keeps resolution failure visible and never resolves unauthorized context', async () => {
    const resolver = vi.fn(async () => { throw new Error('Unsupported shell'); }); const f = fixture(resolver);
    await expect(f.host.start('surf-1', owner, { host: 'context' }, async () => { throw new Error('Unauthorized'); })).rejects.toThrow('Unauthorized');
    expect(resolver).not.toHaveBeenCalled();
    await expect(f.host.start('surf-2', owner, { host: 'context' }, async () => {})).rejects.toThrow('Unsupported shell');
    expect(f.host.attach('surf-2', owner).error).toContain('Unsupported shell'); expect(f.spawn).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
  it.each([false, true])('finishes manual compaction (failure=%s), but waits for automatic work to settle', failed => {
    let state = reducePiEvent(emptyPiProjection(), { type: 'compaction_start', reason: 'manual' }, '1');
    expect(state.busy).toBe(true);
    state = reducePiEvent(state, { type: 'compaction_end', reason: 'manual', willRetry: false, errorMessage: failed ? 'failed' : undefined }, '2');
    expect(state.busy).toBe(false);
    for (const event of [
      { type: 'agent_start' }, { type: 'compaction_start', reason: 'overflow' },
      { type: 'compaction_end', reason: 'overflow', willRetry: true },
      { type: 'auto_retry_start' }, { type: 'auto_retry_end' }, { type: 'agent_end' },
      { type: 'compaction_start', reason: 'threshold' }, { type: 'compaction_end', reason: 'threshold', willRetry: false },
    ]) {
      state = reducePiEvent(state, event, '3'); expect(state.busy).toBe(true);
    }
    expect(reducePiEvent(state, { type: 'agent_settled' }, '4').busy).toBe(false);
  });

  it('keeps unexpected exit failure/history equivalent between replay and attachment', async () => {
    vi.useFakeTimers(); const f = fixture();
    const initial = await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'message_end', message: { role: 'assistant', content: 'retained' } });
    f.close();
    await vi.advanceTimersByTimeAsync(20);
    const attached = f.host.attach('surf-1', owner);
    const replay = f.publish.mock.calls.reduce((s, call) => applyPiNativeBatch(s, call[1]), initial);
    expect(attached.phase).toBe('failed'); expect(attached.error).toContain('exited');
    expect(attached.projection.entries).toHaveLength(1);
    expect(replay).toEqual(attached); expect(f.host.pendingCount).toBe(0);
    await f.host.closeOwner(owner);
    expect(f.host.attach('surf-1', owner).projection.entries).toEqual([]);
  });

  it('releases closed owner process/history data into an ownership-checked tombstone', async () => {
    vi.useFakeTimers(); const f = fixture(); await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'image', data: 'heavy' }] } });
    f.record({ type: 'extension_ui_request', method: 'input', id: 'question', timeout: 10000 });
    await f.host.closeOwner(owner);
    expect(vi.getTimerCount()).toBe(0);
    expect((f.host as any).records.size).toBe(0);
    const tombstone = (f.host as any).tombstones.get('surf-1');
    expect(Object.keys(tombstone).sort()).toEqual(['owner', 'snapshot']);
    expect(tombstone.snapshot.projection).toEqual(emptyPiProjection());
    expect(f.child.listenerCount('close')).toBe(0); expect(f.child.stderr.listenerCount('data')).toBe(0);
    await f.host.stop('surf-1', owner);
    expect(() => f.host.stop('surf-1', { ...owner, webContentsId: 99 })).toThrow('Unauthorized');
  });

  it('does not force a newly captured Linux identity ahead of abort acknowledgement', async () => {
    const f = fixture(); const linux = { pid: 432, startTime: '789' };
    await f.host.start('surf-1', owner, { host: 'wsl', distro: 'Ubuntu', cwd: '/work' }, async () => {});
    f.manual(); const stopped = f.host.stop('surf-1', owner);
    await new Promise(resolve => setImmediate(resolve));
    f.child.stderr.write('wmux-pi-native-root:' + JSON.stringify(linux) + '\n');
    expect(f.force).not.toHaveBeenCalled(); expect(f.child.stdin.writableEnded).toBe(false);
    const abort = f.sent.find(r => r.type === 'abort')!;
    f.record({ type: 'response', command: 'abort', id: abort.id, success: true });
    await stopped;
    expect(f.force).toHaveBeenCalledTimes(1); expect(f.force.mock.calls[0][2]).toEqual(linux);
  });

  it('cleans the identity captured during wrapper forcing while startup is being closed', async () => {
    const f = fixture(); f.manual(); const gate = deferred();
    const linux = { pid: 432, startTime: '789' };
    f.force.mockImplementation(async (_child, _target, root) => {
      if (!root) { await gate.promise; throw new Error('identity unavailable'); }
    });
    const launch = f.host.start('surf-1', owner, { host: 'wsl', distro: 'Ubuntu', cwd: '/work' }, async () => {});
    const rejected = expect(launch).rejects.toThrow();
    await new Promise(resolve => setImmediate(resolve));
    const stopped = f.host.stop('surf-1', owner);
    await new Promise(resolve => setImmediate(resolve));
    const abort = f.sent.find(r => r.type === 'abort')!;
    f.record({ type: 'response', command: 'abort', id: abort.id, success: false, error: 'force instead' });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.force).toHaveBeenCalledTimes(1);
    f.child.stderr.write('wmux-pi-native-root:' + JSON.stringify(linux) + '\n');
    f.close(); gate.resolve(); await stopped; await rejected;
    expect(f.force).toHaveBeenCalledTimes(2); expect(f.force.mock.calls[1][2]).toEqual(linux);
    expect(f.host.pendingCount).toBe(0); expect((f.host as any).records.size).toBe(0);
  });

  it('releases closed runtime when sequential cleanup finishes after the stop deadline', async () => {
    vi.useFakeTimers(); const f = fixture(); const linux = { pid: 432, startTime: '789' };
    await f.host.start('surf-1', owner, { host: 'wsl', distro: 'Ubuntu', cwd: '/work' }, async () => {});
    f.record({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'image', data: 'heavy' }] } });
    f.force.mockImplementation(async (_child, _target, root) => {
      if (!root) {
        await new Promise(resolve => setTimeout(resolve, 400));
        f.child.stderr.write('wmux-pi-native-root:' + JSON.stringify(linux) + '\n');
        f.close();
        throw new Error('identity unavailable at wrapper cleanup start');
      }
      await new Promise(resolve => setTimeout(resolve, 1400));
    });
    f.manual(); const stopped = f.host.stop('surf-1', owner);
    const rejected = expect(stopped).rejects.toThrow('shutdown deadline');
    await vi.advanceTimersByTimeAsync(0);
    const abort = f.sent.find(r => r.type === 'abort')!;
    f.record({ type: 'response', command: 'abort', id: abort.id, success: false, error: 'force instead' });
    await vi.advanceTimersByTimeAsync(1700);
    await rejected;
    const runtime = (f.host as any).records.get('surf-1');
    expect(runtime.closed).toBe(true); expect(runtime.cleanupDone).not.toBe(true);
    expect(runtime.stopping).toBe(false); expect(runtime.snapshot.projection.entries).toHaveLength(1);
    expect((f.host as any).tombstones.size).toBe(0); expect(f.host.pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.force).toHaveBeenCalledTimes(2); expect(f.force.mock.calls[1][2]).toEqual(linux);
    expect((f.host as any).records.size).toBe(0);
    expect((f.host as any).tombstones.get('surf-1').snapshot.phase).toBe('stopped');
    expect(f.host.attach('surf-1', owner).projection).toEqual(emptyPiProjection());
    expect(runtime.child).toBeUndefined(); expect(runtime.snapshot.projection).toEqual(emptyPiProjection());
    expect(f.child.stderr.listenerCount('data')).toBe(0);
    expect(f.host.pendingCount).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('retains unresolved Linux cleanup and retries late identity single-flight (wrapper rejects=%s)', async rejects => {
    const f = fixture(); const linux = { pid: 432, startTime: '789' }; const gate = deferred();
    await f.host.start('surf-1', owner, { host: 'wsl', distro: 'Ubuntu', cwd: '/work' }, async () => {});
    f.force.mockImplementation(async (_child, _target, root) => {
      if (!root) { if (rejects) throw new Error('identity unavailable'); return; }
      await gate.promise;
    });
    await expect(f.host.stop('surf-1', owner)).rejects.toThrow('identity unavailable');
    expect(f.host.pendingCount).toBe(1); expect((f.host as any).records.size).toBe(1);
    expect(planQuit({ ptysAtQuit: 0, agentBrowserPending: false, alreadyDeferred: false, nativePending: f.host.pendingCount > 0 }).defer).toBe(true);
    await f.host.forceAll(); expect(f.force).toHaveBeenCalledTimes(2);
    expect(f.host.pendingCount).toBe(1);
    // Deliver the tagged stderr callback late, independently of physical wrapper closure.
    f.child.stderr.emit('data', Buffer.from('wmux-pi-native-root:' + JSON.stringify(linux) + '\n'));
    const quit = f.host.forceAll();
    expect(f.force).toHaveBeenCalledTimes(3);
    expect(f.force.mock.calls[2][2]).toEqual(linux);
    gate.resolve(); await quit;
    expect(f.host.pendingCount).toBe(0); expect((f.host as any).records.size).toBe(0);
  });

  it('reserves before authorization and cancels before late spawn on close', async () => {
    const f = fixture(); const gate = deferred();
    const launch = f.host.start('surf-1', owner, target, () => gate.promise);
    const rejected = expect(launch).rejects.toThrow('cancelled');
    expect(f.host.pendingCount).toBe(1);
    await f.host.stop('surf-1', owner); gate.resolve(); await rejected;
    expect(f.invocation).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
    expect((f.host as any).records.size).toBe(0);
    expect(f.host.attach('surf-1', owner).phase).toBe('stopped');
  });
  it('quit cancels discovery and refuses subsequent starts', async () => {
    const f = fixture(); const gate = deferred();
    f.invocation.mockImplementation(async () => { await gate.promise; return { file: 'node.exe', args: [], cwd: target.cwd, env: {} }; });
    const launch = f.host.start('surf-1', owner, target, async () => {});
    const rejected = expect(launch).rejects.toThrow('cancelled');
    await Promise.resolve(); await f.host.stopAll(); gate.resolve(); await rejected;
    expect(f.spawn).not.toHaveBeenCalled();
    await expect(f.host.start('surf-2', owner, target, async () => {})).rejects.toThrow('shutting down');
  });
  it('attaches idempotently and rejects a different owner without launching twice', async () => {
    const f = fixture(); const authorize = vi.fn(async () => {});
    expect(f.host.attachIfPresent('surf-1', owner)).toBeUndefined();
    expect(f.spawn).not.toHaveBeenCalled();
    const a = f.host.start('surf-1', owner, target, authorize);
    const b = f.host.start('surf-1', owner, target, authorize);
    expect(a).toBe(b);
    const foreignAuth = vi.fn(async () => {});
    expect(() => f.host.start('surf-1', { ...owner, webContentsId: 2 }, target, foreignAuth)).toThrow('Unauthorized');
    await a;
    expect(() => f.host.start('surf-1', { ...owner, webContentsId: 2 }, target, foreignAuth, { restart: true })).toThrow('Unauthorized');
    expect(foreignAuth).not.toHaveBeenCalled();
    expect(f.host.attach('surf-1', owner).phase).toBe('live');
    expect(() => f.host.attachIfPresent('surf-1', { ...owner, webContentsId: 2 })).toThrow('Unauthorized');
    expect(f.spawn).toHaveBeenCalledTimes(1); expect(authorize).toHaveBeenCalledTimes(1);
    await f.host.stopAll(); expect(f.force).toHaveBeenCalledTimes(1);
    expect(f.ledger.remove).toHaveBeenCalledWith(123);
  });
  it('sends PNGs through the observed conversation, including image-only prompts and queued steering', async () => {
    const f = fixture(); const { generation } = await f.host.start('s', owner, target, async () => {});
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const screenshots = { generation, conversation: generation, images: [Buffer.from(data, 'base64')] };
    await expect(f.host.prompt('s', owner, '', { ...screenshots, generation: 'old' })).rejects.toThrow(/Stale/);
    await expect(f.host.prompt('s', owner, 'caption', { ...screenshots, conversation: 'old' })).rejects.toThrow(/Stale/);
    f.rpcData.set('prompt', { disposition: 'queued' });
    expect(await f.host.prompt('s', owner, '', screenshots)).toBe('queued');
    expect(f.sent.filter(m => m.type === 'prompt')).toEqual([expect.objectContaining({
      message: '', streamingBehavior: 'steer', images: [{ type: 'image', data, mimeType: 'image/png' }],
    })]);
    await f.host.stopAll();
  });

  it('preserves original JPEG, GIF and WebP bytes and rejects a mixed invalid batch without sending', async () => {
    const f = fixture(); const { generation } = await f.host.start('s', owner, target, async () => {});
    // Real tiny files encoded offline; no renderer-provided type or path reaches the provider.
    const originals = [
      { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z' },
      { mimeType: 'image/gif', data: 'R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==' },
      { mimeType: 'image/webp', data: 'UklGRlwAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAA/wAAAABWUDggMAAAANABAJ0BKgIAAgACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAA==' },
    ];
    const images = originals.map(image => Buffer.from(image.data, 'base64'));
    await expect(f.host.prompt('s', owner, 'caption', { generation, conversation: generation,
      images: [images[0], images[1].subarray(0, 10)] })).rejects.toThrow(/screenshot/i);
    expect(f.sent.some(message => message.type === 'prompt')).toBe(false);
    await f.host.prompt('s', owner, '', { generation, conversation: generation, images });
    expect(f.sent.find(message => message.type === 'prompt')).toMatchObject({
      message: '', streamingBehavior: 'steer', images: originals.map(image => ({ type: 'image', ...image })),
    });
    await f.host.stopAll();
  });

  it('rechecks the Pi branch before writing queued screenshots', async () => {
    const f = fixture(); const { generation } = await f.host.start('s', owner, target, async () => {});
    const bind = (statusText: string) => f.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText });
    bind('11111111-2222-4333-8444-555555555555');
    f.holdNextWrite('get_available_models');
    f.rpcData.set('get_available_models', { models: [] });
    const models = f.host.models('s', owner); await f.held;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const pending = f.host.prompt('s', owner, 'caption', { generation, conversation: generation, images: [png] });
    bind('11111111-2222-4333-8444-666666666666');
    f.releaseWrite(); await models;
    await expect(pending).rejects.toThrow(/Stale Pi conversation/);
    expect(f.sent.some(m => m.type === 'prompt')).toBe(false);
    await f.host.stopAll();
  });

  it('correlates out-of-order replies and sends every prompt through atomic steer semantics', async () => {
    const f = fixture(); await f.host.start('surf-1', owner, target, async () => {});
    f.manual();
    const a = f.host.prompt('surf-1', owner, 'first');
    const b = f.host.prompt('surf-1', owner, 'second');
    await new Promise(resolve => setImmediate(resolve));
    const requests = f.sent.filter(r => r.type === 'prompt');
    expect(requests.map(r => r.streamingBehavior)).toEqual(['steer', 'steer']);
    f.record({ type: 'response', command: 'prompt', id: requests[1].id, success: true, data: { disposition: 'queued' } });
    f.record({ type: 'response', command: 'prompt', id: requests[0].id, success: true, data: { disposition: 'started' } });
    expect(await a).toBe('started'); expect(await b).toBe('queued');
    const pending = f.host.models('surf-1', owner);
    const rejected = expect(pending).rejects.toThrow('exited'); f.close(); await rejected;
    await f.host.stopAll();
  });
  it('returns handled without inventing busy and provides ordered batches after a snapshot', async () => {
    vi.useFakeTimers(); const f = fixture(); await f.host.start('surf-1', owner, target, async () => {});
    expect(await f.host.prompt('surf-1', owner, '/command')).toBe('handled');
    const snapshot = f.host.attach('surf-1', owner);
    expect(snapshot.projection.busy).toBe(false);
    f.record({ type: 'agent_start' }); f.record({ type: 'agent_end' });
    await vi.advanceTimersByTimeAsync(16);
    const events = f.publish.mock.calls.flatMap(call => call[1].events).filter(e => e.seq > snapshot.seq);
    expect(events.map(e => e.seq)).toEqual(events.map((_, index) => snapshot.seq + index + 1));
    expect(events.filter(e => e.event.type !== 'session_details').map(e => e.event.type)).toEqual(['agent_start', 'agent_end']);
    expect(events.filter(e => e.event.type === 'session_details')).toHaveLength(2);
    expect(snapshot.projection.busy).toBe(false); expect(f.host.attach('surf-1', owner).projection.busy).toBe(true);
    await f.host.stopAll();
  });
  it('retains the ledger and stdin until abort acknowledgement, then verifies owned cleanup', async () => {
    const f = fixture(); await f.host.start('surf-1', owner, target, async () => {}); f.manual();
    const stopped = f.host.stop('surf-1', owner);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.child.stdin.writableEnded).toBe(false);
    expect(f.ledger.remove).not.toHaveBeenCalled(); expect(f.host.pendingCount).toBe(1);
    const abort = f.sent.find(r => r.type === 'abort')!;
    f.record({ type: 'response', command: 'abort', id: abort.id, success: true });
    await stopped;
    expect(f.child.stdin.writableEnded).toBe(true);
    expect(f.force).toHaveBeenCalledTimes(1); expect(f.ledger.remove).toHaveBeenCalledWith(123);
  });

  it('window closure cancels only its own reserved starts', async () => {
    const f = fixture(); const gate = deferred(); const second = { windowId: 'win-2', webContentsId: 2 };
    const a = f.host.start('surf-a', owner, target, () => gate.promise);
    const b = f.host.start('surf-b', second, target, () => gate.promise);
    const aRejected = expect(a).rejects.toThrow('cancelled');
    const bRejected = expect(b).rejects.toThrow('cancelled');
    await f.host.closeOwner(owner);
    expect(f.host.attach('surf-a', owner).phase).toBe('stopped');
    expect(f.host.attach('surf-b', second).phase).toBe('starting');
    await f.host.stopAll(); gate.resolve(); await Promise.all([aRejected, bRejected]);
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it('reconciles initialization messages with events in the same stdout chunk', async () => {
    const f = fixture(); f.manual();
    const launch = f.host.start('surf-1', owner, target, async () => {});
    await new Promise(resolve => setImmediate(resolve));
    f.record({ type: 'response', command: 'get_state', id: f.sent[0].id, success: true, data: {} });
    await new Promise(resolve => setImmediate(resolve));
    const user = { role: 'user', timestamp: 1, content: 'hello' };
    const assistant = { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'final' }] };
    const events = [
      { type: 'message_start', message: user }, { type: 'message_end', message: user },
      { type: 'message_start', message: { ...assistant, content: [] } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'partial' } },
      { type: 'response', command: 'get_messages', id: f.sent[1].id, success: true, data: { messages: [user, assistant] } },
      { type: 'message_end', message: assistant },
    ];
    f.child.stdout.write(events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const snapshot = await launch;
    expect(snapshot.projection.entries).toHaveLength(2);
    expect(snapshot.projection.entries[1].message.content).toEqual(assistant.content);
    expect((await f.host.start('surf-1', owner, target, async () => {})).seq).toBe(snapshot.seq);
    f.close(); await f.host.stopAll();
  });

  it('honors writable backpressure and rejects request deadlines', async () => {
    const f = fixture(); await f.host.start('surf-1', owner, target, async () => {});
    f.manual();
    const requests: PiRecord[] = []; let release!: () => void;
    f.child.stdin = new Writable({ write(bytes, _encoding, done) { requests.push(JSON.parse(bytes.toString())); release = done; } });
    const a = f.host.models('surf-1', owner); const b = f.host.models('surf-1', owner);
    const rejectedA = expect(a).rejects.toThrow('deadline'); const rejectedB = expect(b).rejects.toThrow('deadline');
    await new Promise(resolve => setImmediate(resolve));
    expect(requests).toHaveLength(1);
    release(); await new Promise(resolve => setImmediate(resolve));
    expect(requests).toHaveLength(2); release();
    await Promise.all([rejectedA, rejectedB]);
    f.close(); await f.host.stopAll();
  });

  it('fails unsupported targets without falling back to another host', async () => {
    const f = fixture();
    await expect(f.host.start('surf-1', owner, { host: 'ssh', cwd: '/work' } as any, async () => {})).rejects.toThrow('explicit');
    expect(f.spawn).not.toHaveBeenCalled(); expect(f.invocation).not.toHaveBeenCalled();
  });

  it('ignores stale generations and duplicate batches, detects gaps for reattachment', async () => {
    const f = fixture(); const snapshot = await f.host.start('surf-1', owner, target, async () => {});
    const batch = { surfaceId: 'surf-1', generation: snapshot.generation, events: [{ seq: snapshot.seq + 1, event: { type: 'agent_start' } }] };
    const next = applyPiNativeBatch(snapshot, batch);
    expect(next.projection.busy).toBe(true);
    expect(applyPiNativeBatch(next, batch)).toBe(next);
    expect(applyPiNativeBatch(snapshot, { ...batch, generation: 'previous-process' })).toBe(snapshot);
    expect(() => applyPiNativeBatch(snapshot, { ...batch, events: [{ seq: snapshot.seq + 2, event: { type: 'agent_start' } }] })).toThrow('gap');
    await f.host.stopAll();
  });

  it('preserves pending dialogs across attach and cancels before abort/EOF', async () => {
    const f = fixture(); await f.host.start('surf-1', owner, target, async () => {});
    f.record({ type: 'extension_ui_request', method: 'confirm', id: 'question' });
    expect(f.host.attach('surf-1', owner).projection.dialogs).toHaveLength(1);
    await f.host.stop('surf-1', owner);
    const types = f.sent.map(r => r.type);
    expect(types.indexOf('extension_ui_response')).toBeLessThan(types.indexOf('abort'));
    expect(f.sent.find(r => r.type === 'extension_ui_response')).toEqual({ type: 'extension_ui_response', id: 'question', cancelled: true });
  });
});
