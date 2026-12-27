import { EventEmitter } from 'events';
import { PassThrough, Writable } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiNativeHost } from '../../src/main/pi-native-host';
import { piSessionsDir } from '../../src/main/pi-resume';
import { piActiveChain, piBranchBoundary } from '../../src/main/pi-native-branches';
import type { PiSessionEntry } from '../../src/main/pi-native-branches';
import type { PiRecord } from '../../src/shared/pi-native-state';
import type { NativeBranchRequest, NativeContext, NativeMessage } from '../../src/shared/native-agent';

vi.mock('../../src/main/pi-context', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/pi-context')>(), getPiAgentDir: () => 'C:\\Users\\test\\.pi\\agent',
}));
const owner = { windowId: 'w', webContentsId: 1 };
const target = { host: 'windows' as const, cwd: 'C:\\work' };
const user = (text: string, timestamp: number): NativeMessage => ({ role: 'user', content: [{ type: 'text', text }], timestamp });
const assistant = (text: string, timestamp: number): NativeMessage => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp, stopReason: 'stop' });
const entries = (...messages: NativeMessage[]): PiSessionEntry[] => messages.map((message, index) => ({ type: 'message', id: 'real-' + index, parentId: index ? 'real-' + (index - 1) : null, timestamp: String(index), message }));
const history = () => entries(user('one', 1), assistant('first reply', 2), user('two', 3), assistant('last reply', 4));

function fixture(initial = history()) {
  const runtimes: { child: ChildProcessWithoutNullStreams; chain: PiSessionEntry[]; state: Record<string, unknown>; sent: PiRecord[]; record(record: unknown): void }[] = [];
  let serial = 0;
  let intercept: ((runtime: typeof runtimes[number], request: PiRecord) => boolean) | undefined;
  let heldType: string | undefined, releaseWrite: (() => void) | undefined;
  const file = (id: number) => piSessionsDir(undefined, 'win32') + '\\project\\session-' + id + '.jsonl';
  const invocation = vi.fn(async (_target, sessionFile?: string, fork?: boolean) => ({ file: 'node.exe', args: sessionFile ? [fork ? '--fork' : '--session', sessionFile] : [], cwd: target.cwd, env: {} }));
  const spawn = vi.fn((inv: { args: string[] }) => {
    const child = Object.assign(new EventEmitter(), { pid: 100 + ++serial, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough() }) as unknown as ChildProcessWithoutNullStreams;
    const source = inv.args[0] === '--fork' ? runtimes.find(r => r.state.sessionFile === inv.args[1]) : undefined;
    const runtime = { child, chain: structuredClone(source?.chain ?? initial), state: { sessionId: 'conversation-' + serial, sessionFile: file(serial), isStreaming: false, isCompacting: false, pendingMessageCount: 0 } as Record<string, unknown>, sent: [] as PiRecord[], record: (value: unknown) => { child.stdout.write(JSON.stringify(value) + '\n'); } };
    runtimes.push(runtime);
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      const request = JSON.parse(bytes.toString()) as PiRecord; runtime.sent.push(request);
      if (!intercept?.(runtime, request) && request.type !== 'extension_ui_response') {
        let data: unknown = {};
        if (request.type === 'get_state') data = runtime.state;
        if (request.type === 'get_messages') data = { messages: runtime.chain.filter(e => e.type === 'message').map(e => e.message) };
        if (request.type === 'get_entries') data = { entries: runtime.chain, leafId: runtime.chain.at(-1)?.id ?? null };
        if (request.type === 'get_commands') data = { commands: [{ name: 'wmux-native-reload', source: 'extension' }, { name: 'hello', description: 'Hello', source: 'extension' }, { name: 'skill:review', description: 'Review', source: 'skill' }, { name: 'outline', description: 'Outline', source: 'prompt' }] };
        if (request.type === 'get_available_models') data = { models: [] };
        if (request.type === 'prompt') data = { disposition: 'handled' };
        if (request.type === 'fork' || request.type === 'clone') {
          if (request.type === 'fork') runtime.chain = runtime.chain.slice(0, runtime.chain.findIndex(e => e.id === request.entryId));
          runtime.state = { ...runtime.state, sessionId: 'conversation-' + ++serial, sessionFile: file(serial) };
          data = { cancelled: false };
        }
        runtime.record({ type: 'response', command: request.type, id: request.id, success: true, data });
      }
      if (request.type === heldType) { heldType = undefined; releaseWrite = done; } else done();
    } });
    child.stdin.on('finish', () => { Object.assign(child, { exitCode: 0 }); child.emit('close', 0); });
    return child;
  });
  const publish = vi.fn(), sessionExists = vi.fn(async () => true);
  const host = new PiNativeHost({ invocation, spawn, sessionExists, force: async child => { Object.assign(child, { exitCode: 0 }); child.emit('close', 0); }, ledger: { add() {}, remove() {} }, publish, requestMs: 200 });
  const context = (id = 's'): NativeContext => { const s = host.attach(id, owner); return { generation: s.generation, conversation: s.projection.conversation ?? s.generation }; };
  const request = (index: number, destination = 's'): NativeBranchRequest => ({ ...context(), entryId: host.attach('s', owner).projection.entries[index].id, destination });
  return { host, runtimes, invocation, spawn, publish, sessionExists, context, request, intercept: (fn: typeof intercept) => { intercept = fn; }, holdWrite: (type: string) => { heldType = type; }, releaseWrite: () => releaseWrite?.(), start: () => host.start('s', owner, target, async () => {}) };
}
async function childChannel(f: ReturnType<typeof fixture>) {
  const r = f.runtimes[0], context = crypto.randomUUID(), token = crypto.randomUUID();
  const invocation = await f.invocation.mock.results[0].value;
  const key = `wmux:subagents:${(invocation.env as NodeJS.ProcessEnv).WMUX_NATIVE_SUBAGENTS}`;
  const ui = (fields: object) => r.record({ type: 'extension_ui_request', id: crypto.randomUUID(), ...fields });
  const frame = (fields: object) => ui({ method: 'setStatus', statusKey: key, statusText: JSON.stringify({ context, ...fields }) });
  ui({ method: 'setStatus', statusKey: 'wmux:ask:context', statusText: context });
  ui({ method: 'input', title: key, placeholder: context });
  frame({ row: { token, provider: 'gotgenes', agentId: 'child', status: 'completed', inspect: true, actions: ['resume'] } });
  return { r, token, frame };
}
afterEach(() => vi.useRealTimers());

describe('Pi native explicit commands', () => {
  it('advertises builtins once and omits internal, malformed and ambiguous names', async () => {
    const f = fixture(); await f.start();
    f.intercept((r, q) => {
      if (q.type !== 'get_commands') return false;
      r.record({ type: 'response', command: q.type, id: q.id, success: true, data: { commands: [
        { name: 'good', source: 'extension' }, { name: '/bad', source: 'extension' }, { name: 'unknown', source: 'future' },
        { name: 'duplicate', source: 'skill' }, { name: 'duplicate', source: 'prompt' }, null,
        { name: 'session', source: 'extension' }, { name: 'wmux-native-reload', source: 'extension' },
      ] } }); return true;
    });
    const commands = await f.host.commands('s', owner, f.context());
    expect(commands.map(c => c.name)).toEqual(['compact', 'session', 'new', 'reload', 'good']);
    expect(commands.find(c => c.name === 'session')?.source).toBe('builtin');
    await expect(f.host.command('s', owner, f.context(), '/wmux-native-reload')).rejects.toThrow('Unsupported');
    await expect(f.host.command('s', owner, f.context(), '/unknown')).rejects.toThrow('Unsupported');
    await expect(f.host.command('s', owner, f.context(), '/duplicate')).rejects.toThrow('Unsupported');
    expect(f.runtimes[0].sent.some(q => q.type === 'prompt')).toBe(false);
    await f.host.stopAll();
  });
  it('publishes extension command output before returning, without treating startup notices as commands', async () => {
    const f = fixture([]); await f.start();
    const projection = () => f.host.attach('s', owner).projection;
    const notify = { type: 'extension_ui_request', method: 'notify', notifyType: 'info' };
    f.runtimes[0].record({ ...notify, message: 'Updates available' });
    expect(projection().hasCommandOutput).toBeFalsy();
    f.intercept((r, q) => {
      if (q.type === 'prompt') r.record({ ...notify, message: 'Intercom contact target: test' });
      return false;
    });
    await f.host.command('s', owner, f.context(), '/hello');
    expect(f.publish.mock.calls.flatMap(([, batch]) => batch.events)).toContainEqual(expect.objectContaining({
      event: expect.objectContaining({ message: 'Intercom contact target: test', commandOutput: true }),
    }));
    expect(projection()).toMatchObject({ entries: [], hasCommandOutput: true });
    await f.host.stopAll();
  });
  it('shows only the current session ID and absolute path without changing Pi history', async () => {
    const f = fixture(); await f.start();
    const r = f.runtimes[0];
    await f.host.command('s', owner, f.context(), '/session');
    const p = f.host.attach('s', owner).projection;
    expect(p.notifications).toMatchObject([{ kind: 'info', after: p.entries.at(-1)!.id, message: `conversation-1\n${r.state.sessionFile}` }]);
    expect(p.entries).toHaveLength(4);
    expect(p.hasCommandOutput).toBe(true);
    expect(r.sent.some(q => q.type === 'prompt')).toBe(false);
    await f.host.stopAll();
  });
  it('moves to an empty session in place and releases the previous saved handle even when the extension rebinds first', async () => {
    const f = fixture(); await f.start();
    const r = f.runtimes[0], context = f.context();
    const announce = (digit: string) => r.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: digit.repeat(36) });
    announce('1');
    f.intercept((r, q) => {
      if (q.type !== 'new_session') return false;
      r.chain = [];
      r.state = { ...r.state, sessionId: 'fresh', sessionFile: String(r.state.sessionFile).replace('session-1', 'fresh'), messageCount: 0 };
      announce('2');
      r.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'fixture', statusText: 'ready' });
      r.record({ type: 'extension_ui_request', method: 'notify', message: 'new notice' });
      r.record({ type: 'extension_ui_request', method: 'confirm', id: 'welcome', title: 'Continue?' });
      r.record({ type: 'response', id: q.id, command: q.type, success: true, data: { cancelled: false } });
      return true;
    });
    await f.host.command('s', owner, context, '/new');
    expect(f.host.attach('s', owner)).toMatchObject({ phase: 'live', generation: context.generation, sessionFile: null, projection: {
      entries: [], busy: false, dialogs: [{ id: 'welcome' }], statuses: [{ key: 'fixture', text: 'ready' }], notifications: [{ message: 'new notice' }],
    } });
    await f.host.dialog('s', owner, context.generation, 'welcome', { confirmed: true });
    expect(f.context().conversation).not.toBe(context.conversation);
    expect(f.spawn).toHaveBeenCalledOnce();
    await f.host.stopAll();
  });
  it('keeps the original conversation if an extension cancels /new', async () => {
    const f = fixture(); await f.start();
    const before = f.host.attach('s', owner);
    f.intercept((r, q) => {
      if (q.type !== 'new_session') return false;
      r.record({ type: 'response', id: q.id, command: q.type, success: true, data: { cancelled: true } }); return true;
    });
    await expect(f.host.command('s', owner, f.context(), '/new')).rejects.toThrow('cancelled');
    expect(f.host.attach('s', owner)).toEqual(before);
    await f.host.stopAll();
  });
  it.each(['/new', '/reload'])('rejects %s without interrupting pending work', async command => {
    const f = fixture(); await f.start();
    const r = f.runtimes[0]; r.state.pendingMessageCount = 1;
    await expect(f.host.command('s', owner, f.context(), command)).rejects.toThrow('idle');
    expect(r.sent.every(q => String(q.type).startsWith('get_'))).toBe(true);
    await f.host.stopAll();
  });
  it.each(['/new', '/reload'])('blocks child mutations during %s preflight without blocking inspection', async command => {
    const f = fixture(); await f.start();
    const { r, token, frame } = await childChannel(f);
    let state: PiRecord | undefined;
    f.intercept((_r, q) => {
      if (q.type === 'get_state') { state = q; return true; }
      if (q.type === 'extension_ui_response') frame({ reply: JSON.parse(String(q.value)).id, transcript: 'Child transcript' });
      return false;
    });
    const transition = expect(f.host.command('s', owner, f.context(), command)).rejects.toThrow('idle');
    await vi.waitFor(() => expect(state).toBeDefined());
    await expect(f.host.childAction('s', owner, f.context(), token, 'resume', 'again')).rejects.toThrow('action already');
    await expect(f.host.inspectChild('s', owner, f.context(), token)).resolves.toBe('Child transcript');
    r.record({ type: 'response', command: 'get_state', id: state!.id, success: true, data: { ...r.state, isStreaming: true } });
    await transition;
    expect(r.sent.filter(q => q.type === 'extension_ui_response').map(q => JSON.parse(String(q.value)).op)).toEqual(['inspect']);
    await f.host.stopAll();
  });
  it.each(['/new', '/reload'])('refuses %s while an already-written child resume awaits its receipt', async command => {
    const f = fixture(); await f.start();
    const { r, token, frame } = await childChannel(f);
    const resume = f.host.childAction('s', owner, f.context(), token, 'resume', 'again');
    await vi.waitFor(() => expect(r.sent.some(q => q.type === 'extension_ui_response')).toBe(true));
    await expect(f.host.command('s', owner, f.context(), command)).rejects.toThrow('idle');
    expect(r.sent.some(q => q.type === 'new_session' || q.type === 'prompt')).toBe(false);
    const request = r.sent.find(q => q.type === 'extension_ui_response')!;
    frame({ reply: JSON.parse(String(request.value)).id, accepted: true });
    await expect(resume).resolves.toBe(true);
    await f.host.stopAll();
  });
  it('rechecks a queued child mutation before writing when a native action acquired ownership', async () => {
    const f = fixture(); await f.start();
    const { r, token } = await childChannel(f);
    f.holdWrite('get_available_models'); await f.host.models('s', owner);
    const resume = expect(f.host.childAction('s', owner, f.context(), token, 'resume', 'again')).rejects.toThrow('action already');
    const session = f.host.command('s', owner, f.context(), '/session');
    f.releaseWrite();
    await resume; await session;
    expect(r.sent.some(q => q.type === 'extension_ui_response')).toBe(false);
    await f.host.stopAll();
  });
  it('accepts a written child mutation receipt while a later native action owns preflight', async () => {
    const f = fixture(); await f.start();
    const { r, token, frame } = await childChannel(f);
    const resume = f.host.childAction('s', owner, f.context(), token, 'resume', 'again');
    await vi.waitFor(() => expect(r.sent.some(q => q.type === 'extension_ui_response')).toBe(true));
    let state: PiRecord | undefined;
    f.intercept((_r, q) => { if (q.type !== 'get_state') return false; state = q; return true; });
    const session = f.host.command('s', owner, f.context(), '/session');
    await vi.waitFor(() => expect(state).toBeDefined());
    const request = r.sent.find(q => q.type === 'extension_ui_response')!;
    frame({ reply: JSON.parse(String(request.value)).id, accepted: true });
    await expect(resume).resolves.toBe(true);
    r.record({ type: 'response', command: 'get_state', id: state!.id, success: true, data: r.state });
    await session;
    await f.host.stopAll();
  });
  it('does not treat pending child inspection as a mutation during reload', async () => {
    const f = fixture(); await f.start();
    const { r, token, frame } = await childChannel(f);
    const inspect = f.host.inspectChild('s', owner, f.context(), token);
    await vi.waitFor(() => expect(r.sent.some(q => q.type === 'extension_ui_response')).toBe(true));
    await f.host.command('s', owner, f.context(), '/reload');
    const request = r.sent.find(q => q.type === 'extension_ui_response')!;
    frame({ reply: JSON.parse(String(request.value)).id, transcript: 'Child transcript' });
    await expect(inspect).resolves.toBe('Child transcript');
    await f.host.stopAll();
  });
  it('does not replace a different session file even if its ID matches', async () => {
    const f = fixture(); await f.start();
    const r = f.runtimes[0];
    r.state.sessionFile = String(r.state.sessionFile).replace('session-1', 'other');
    await expect(f.host.command('s', owner, f.context(), '/new')).rejects.toThrow('Stale Pi session');
    expect(r.sent.some(q => q.type === 'new_session')).toBe(false);
    await f.host.stopAll();
  });
  it('reloads in place and never sends an unavailable helper to the model', async () => {
    const f = fixture(); await f.start();
    const before = f.host.attach('s', owner);
    f.intercept((r, q) => {
      if (q.type === 'prompt') r.record({ type: 'extension_ui_request', method: 'notify', message: 'Updates available' });
      return false;
    });
    await f.host.command('s', owner, f.context(), '/reload');
    expect(f.host.attach('s', owner).projection.hasCommandOutput).toBeFalsy();
    expect(f.host.attach('s', owner)).toMatchObject({ generation: before.generation, sessionFile: before.sessionFile, projection: { entries: before.projection.entries } });
    f.intercept((r, q) => {
      if (q.type !== 'get_commands') return false;
      r.record({ type: 'response', id: q.id, command: q.type, success: true, data: { commands: [] } }); return true;
    });
    await expect(f.host.command('s', owner, f.context(), '/reload')).rejects.toThrow('unavailable');
    expect(f.runtimes[0].sent.filter(q => q.type === 'prompt')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('stops an unconfirmed reload instead of admitting another prompt after its deadline', async () => {
    const f = fixture(); await f.start(); vi.useFakeTimers();
    f.intercept((_r, q) => q.type === 'prompt');
    const failed = expect(f.host.command('s', owner, f.context(), '/reload')).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(500);
    await failed;
    expect(f.host.attach('s', owner).phase).toBe('failed');
    await expect(f.host.prompt('s', owner, 'next')).rejects.toThrow('not live');
    await f.host.stopAll();
  });
  it('holds prompts until the launch-local reload finishes and propagates command errors', async () => {
    const f = fixture(); await f.start();
    let pending: PiRecord | undefined;
    f.intercept((_r, q) => { if (q.type !== 'prompt') return false; pending = q; return true; });
    const reload = f.host.command('s', owner, f.context(), '/reload');
    await vi.waitFor(() => expect(pending?.message).toBe('/wmux-native-reload'));
    await expect(f.host.prompt('s', owner, 'concurrent')).rejects.toThrow('already in progress');
    const r = f.runtimes[0];
    r.record({ type: 'extension_error', event: 'command', extensionPath: 'command:wmux-native-reload', error: 'reload failed' });
    r.record({ type: 'response', id: pending!.id, command: 'prompt', success: true, data: { disposition: 'handled' } });
    await expect(reload).rejects.toThrow('reload failed');
    expect(f.host.attach('s', owner).projection.entries).toHaveLength(4);
    await f.host.stopAll();
  });
  it('dispatches compact via RPC and extension, skill and template via prompt with normalized separator', async () => {
    const f = fixture(); await f.start();
    for (const text of ['/hello  argument', '/skill:review\nfile', '/outline']) await f.host.command('s', owner, f.context(), text);
    await f.host.command('s', owner, f.context(), '/compact preserve decisions');
    expect(f.runtimes[0].sent.filter(q => q.type === 'prompt').map(q => q.message)).toEqual(['/hello argument', '/skill:review file', '/outline']);
    expect(f.runtimes[0].sent.find(q => q.type === 'compact')).toMatchObject({ customInstructions: 'preserve decisions' });
    await f.host.stopAll();
  });
  it('compacts without catalog support and refuses active or pending runs before the compact write', async () => {
    const f = fixture(); await f.start();
    f.intercept((r, q) => {
      if (q.type === 'get_commands') throw new Error('Compact must not load a command catalog');
      if (q.type === 'get_state') { r.state.isStreaming = true; }
      return false;
    });
    await expect(f.host.command('s', owner, f.context(), '/compact')).rejects.toThrow('idle conversation');
    expect(f.runtimes[0].sent.some(q => q.type === 'compact')).toBe(false);
    f.runtimes[0].state.isStreaming = false; f.intercept(undefined);
    await f.host.command('s', owner, f.context(), '/compact');
    expect(f.runtimes[0].sent.some(q => q.type === 'compact')).toBe(true);
    await f.host.stopAll();
  });
  it('rejects a command whose observed run changed while its catalog was in flight', async () => {
    const f = fixture(); await f.start();
    f.intercept((r, q) => {
      if (q.type !== 'get_commands') return false;
      r.record({ type: 'agent_start' });
      r.record({ type: 'response', command: q.type, id: q.id, success: true, data: { commands: [{ name: 'hello', source: 'extension' }] } }); return true;
    });
    await expect(f.host.command('s', owner, f.context(), '/hello')).rejects.toThrow('Stale Pi command');
    expect(f.runtimes[0].sent.some(q => q.type === 'prompt')).toBe(false);
    await f.host.stopAll();
  });
  it('does not expire command preflight while an extension dialog waits, but propagates extension failures', async () => {
    const f = fixture(); await f.start(); vi.useFakeTimers();
    let pending: PiRecord | undefined;
    f.intercept((r, q) => { if (q.type !== 'prompt' || q.message !== '/hello') return false; pending = q; r.record({ type: 'extension_ui_request', id: 'dialog', method: 'confirm', title: 'Continue?' }); return true; });
    const command = f.host.command('s', owner, f.context(), '/hello');
    await vi.advanceTimersByTimeAsync(5000);
    expect(pending).toBeDefined();
    expect(await f.host.prompt('s', owner, 'concurrent')).toBe('handled');
    await expect(f.host.command('s', owner, f.context(), '/hello')).rejects.toThrow('action already');
    await f.host.dialog('s', owner, f.context().generation, 'dialog', { confirmed: true });
    const r = f.runtimes[0];
    r.record({ type: 'extension_error', extensionPath: 'command:hello', event: 'command', error: 'failed explicitly' });
    r.record({ type: 'response', command: 'prompt', id: pending!.id, success: true, data: { disposition: 'handled' } });
    await expect(command).rejects.toThrow('failed explicitly');
    vi.useRealTimers(); await f.host.stopAll();
  });
  it('revalidates text-only queued prompt run context immediately before stdin handoff', async () => {
    const f = fixture(); await f.start();
    f.holdWrite('get_available_models'); await f.host.models('s', owner);
    const onWrite = vi.fn();
    const prompt = f.host.prompt('s', owner, 'delayed', undefined, f.context(), onWrite);
    const rejected = expect(prompt).rejects.toThrow('Stale Pi run');
    f.runtimes[0].record({ type: 'agent_start' }); f.releaseWrite();
    await rejected;
    expect(f.runtimes[0].sent.some(q => q.type === 'prompt')).toBe(false);
    expect(onWrite).not.toHaveBeenCalled();
    await f.host.stopAll();
  });
});

describe('Pi native immutable branches', () => {
  it.each([['s', 0], ['other', 3]] as const)('inherits the source model and level in a verified branch in %s', async (destination, index) => {
    const f = fixture(); await f.start();
    const model = { provider: 'local', id: 'chosen' };
    Object.assign(f.runtimes[0].state, { model, thinkingLevel: 'high' });
    f.intercept((r, q) => {
      if (q.type === 'fork') Object.assign(r.state, { model: undefined, thinkingLevel: 'low' });
      if (q.type === 'set_model') { expect(q).toMatchObject({ provider: 'local', modelId: 'chosen' }); r.state.model = model; }
      if (q.type === 'set_thinking_level') r.state.thinkingLevel = q.level;
      if (q.type !== 'get_available_models' && q.type !== 'get_available_thinking_levels') return false;
      const data = q.type === 'get_available_models' ? { models: [model] } : { levels: ['low', 'high'] };
      r.record({ type: 'response', command: q.type, id: q.id, success: true, data }); return true;
    });
    await f.host.branch('s', owner, f.request(index, destination), async () => {});
    expect(f.host.attach(destination, owner).projection).toMatchObject({ model, thinkingLevel: 'high' });
    const commands = f.runtimes.at(-1)!.sent.map(q => q.type);
    expect(commands.indexOf('set_model')).toBeGreaterThan(commands.lastIndexOf('get_entries'));
    expect(commands.filter(type => type === 'set_thinking_level')).toHaveLength(1);
    await f.host.stopAll();
  });
  it('does not publish an adjacent branch if the provider acknowledges but ignores the inherited model', async () => {
    const f = fixture(); await f.start();
    const model = { provider: 'local', id: 'chosen' };
    f.runtimes[0].state.model = model;
    f.intercept((r, q) => {
      if (q.type !== 'get_available_models') return false;
      r.record({ type: 'response', command: q.type, id: q.id, success: true, data: { models: [model] } }); return true;
    });
    await expect(f.host.branch('s', owner, f.request(3, 'other'), async () => {})).rejects.toThrow('preserve the source model');
    expect(f.host.attach('s', owner).phase).toBe('live');
    expect(f.host.attachIfPresent('other', owner)?.sessionFile).toBeFalsy();
    await f.host.stopAll();
  });
  it('rewinds before a specific user, restores its exact draft and leaves the original in-memory copy unchanged', async () => {
    const f = fixture(); await f.start(); const before = structuredClone(f.runtimes[0].chain);
    const result = await f.host.branch('s', owner, f.request(2), async () => {});
    expect(result.draft).toEqual({ text: 'two' });
    expect(result.conversation).not.toBe(f.context().generation);
    expect(f.runtimes[0].chain).toEqual(before.slice(0, 2));
    expect(f.runtimes[0].sent.find(q => q.type === 'fork')).toMatchObject({ entryId: 'real-2' });
    expect(f.host.attach('s', owner).projection.entries.map(e => e.message)).toEqual(before.slice(0, 2).map(e => e.message));
    await f.host.stopAll();
  });
  it('supports an empty first-prompt branch including image draft bytes', async () => {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=', 'base64');
    const initial = entries({ role: 'user', timestamp: 1, content: [{ type: 'text', text: 'look' }, { type: 'image', data: image.toString('base64'), mimeType: 'image/png' }] }, assistant('done', 2));
    const f = fixture(initial); await f.start();
    const result = await f.host.branch('s', owner, f.request(0), async () => {});
    expect(result.draft?.text).toBe('look'); expect(Buffer.from(result.draft!.images![0])).toEqual(image);
    expect(f.host.attach('s', owner).projection.entries).toEqual([]);
    await f.host.stopAll();
  });
  it('forks an adjacent child via --fork, preserving source and entry IDs before selecting its boundary', async () => {
    const f = fixture(); await f.start(); const before = f.host.attach('s', owner), original = structuredClone(f.runtimes[0].chain);
    const result = await f.host.branch('s', owner, f.request(2, 'adjacent'), async () => {});
    expect(f.invocation).toHaveBeenLastCalledWith(target, before.sessionFile, true);
    expect(f.runtimes).toHaveLength(2); expect(f.runtimes[0].chain).toEqual(original);
    expect(f.runtimes[0].sent.some(q => ['fork', 'clone'].includes(q.type))).toBe(false);
    expect(f.runtimes[1].sent.find(q => q.type === 'fork')).toMatchObject({ entryId: 'real-2' });
    expect(result.generation).toBe(f.host.attach('adjacent', owner).generation); expect(result.draft?.text).toBe('two');
    await f.host.stopAll();
  });
  it('publishes a genuine source persistence update after an adjacent fork without exposing the intermediate destination', async () => {
    const f = fixture(); f.sessionExists.mockResolvedValue(false); await f.start();
    expect(f.host.attach('s', owner).sessionFile).toBeNull();
    f.sessionExists.mockResolvedValue(true);
    let release!: () => void;
    const authorized = new Promise<void>(resolve => { release = resolve; });
    const branch = f.host.branch('s', owner, f.request(2, 'adjacent'), () => authorized);
    f.runtimes[0].record({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('s', owner).sessionFile).toBeNull();
    release(); await branch;
    expect(f.host.attach('s', owner).sessionFile).toBe(f.runtimes[0].state.sessionFile);
    expect(f.host.attach('adjacent', owner).sessionFile).toBe(f.runtimes[1].state.sessionFile);
    await f.host.stopAll();
  });
  it('publishes a genuine source persistence update when rewind authorization fails before any write', async () => {
    const f = fixture(); f.sessionExists.mockResolvedValue(false); await f.start();
    f.sessionExists.mockResolvedValue(true);
    let reject!: (error: Error) => void;
    const branch = f.host.branch('s', owner, f.request(2), () => new Promise<void>((_resolve, fail) => { reject = fail; }));
    const rejected = expect(branch).rejects.toThrow('authorization cancelled');
    f.runtimes[0].record({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('s', owner).sessionFile).toBeNull();
    reject(new Error('authorization cancelled')); await rejected;
    expect(f.host.attach('s', owner).sessionFile).toBe(f.runtimes[0].state.sessionFile);
    expect(f.runtimes[0].sent.some(q => q.type === 'fork')).toBe(false);
    await f.host.stopAll();
  });
  it('never exposes a restore handle for an unverified adjacent copy, including background metadata refreshes', async () => {
    const f = fixture(); await f.start(); const original = f.host.attach('s', owner).sessionFile;
    let release!: () => void;
    const observed = new Promise<void>(resolve => { release = resolve; });
    let held: PiRecord | undefined;
    f.intercept((r, q) => {
      if (r !== f.runtimes[1] || q.type !== 'get_entries') return false;
      held = q; release(); return true;
    });
    const branch = f.host.branch('s', owner, f.request(2, 'adjacent'), async () => {});
    const rejected = expect(branch).rejects.toThrow('unsafe copy');
    await observed;
    expect(f.host.attach('adjacent', owner).sessionFile).toBeUndefined();
    const copy = f.runtimes[1];
    for (const context of ['11111111-2222-4333-8444-555555555555', '11111111-2222-4333-8444-666666666666']) copy.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: context });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.host.attach('adjacent', owner).sessionFile).toBeUndefined();
    copy.record({ type: 'response', command: 'get_entries', id: held!.id, success: false, error: 'unsafe copy' });
    await rejected;
    expect(f.host.attach('adjacent', owner).sessionFile).toBeUndefined();
    expect(f.host.attach('s', owner).sessionFile).toBe(original);
    const events = f.publish.mock.calls.flatMap(([, batch]) => batch.surfaceId === 'adjacent' ? batch.events : []);
    expect(events.some(({ event }) => event.type === 'session_metadata' && typeof event.sessionFile === 'string')).toBe(false);
    await f.host.stopAll();
  });
  it('returns the independently copied adjacent tip without a redundant clone', async () => {
    const f = fixture(); await f.start();
    await f.host.branch('s', owner, f.request(3, 'adjacent'), async () => {});
    expect(f.runtimes[1].chain).toEqual(history());
    expect(f.runtimes[1].sent.some(q => ['fork', 'clone'].includes(q.type))).toBe(false);
    await f.host.stopAll();
  });
  it('retains a verified branch when session_start opens an extension dialog', async () => {
    const f = fixture(); await f.start();
    f.intercept((r, q) => {
      if (q.type !== 'fork') return false;
      r.chain = r.chain.slice(0, r.chain.findIndex(e => e.id === q.entryId));
      r.state = { ...r.state, sessionId: 'new-session', sessionFile: piSessionsDir(undefined, 'win32') + '\\project\\new.jsonl' };
      r.record({ type: 'extension_ui_request', id: 'startup', method: 'confirm', title: 'Choose?' });
      r.record({ type: 'response', command: q.type, id: q.id, success: true, data: { cancelled: false } }); return true;
    });
    await f.host.branch('s', owner, f.request(2), async () => {});
    expect(f.host.attach('s', owner).phase).toBe('live');
    expect(f.host.attach('s', owner).projection.dialogs).toHaveLength(1);
    await f.host.stopAll();
  });
  it('refuses branching with a pending wmux_ask batch', async () => {
    const f = fixture(); await f.start(); const r = f.runtimes[0];
    r.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'wmux:ask:context', statusText: '11111111-2222-4333-8444-555555555555' });
    r.record({ type: 'tool_execution_update', toolName: 'wmux_ask', toolCallId: 'question', partialResult: { details: { wmuxAsk: 1, question: { label: 'Choose', prompt: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] } } } });
    r.record({ type: 'tool_execution_end', toolName: 'wmux_ask', toolCallId: 'question', isError: false, result: { details: { wmuxAsk: 1 } } });
    expect(f.host.attach('s', owner).projection.questions).toHaveLength(1);
    await expect(f.host.branch('s', owner, f.request(2), async () => {})).rejects.toThrow('idle conversation');
    expect(r.sent.some(q => q.type === 'fork')).toBe(false);
    await f.host.stopAll();
  });
  it.each([1, 3])('retains a finished reply at index %s using the next user or clone tip', async index => {
    const f = fixture(); await f.start();
    const result = await f.host.branch('s', owner, f.request(index), async () => {});
    expect(result.draft).toBeUndefined();
    expect(f.runtimes[0].chain).toEqual(history().slice(0, index + 1));
    expect(f.runtimes[0].sent.find(q => ['fork', 'clone'].includes(q.type))?.type).toBe(index === 1 ? 'fork' : 'clone');
    await f.host.stopAll();
  });
  it('rejects concurrent branches and prompts while authorization waits, then rejects stale source context', async () => {
    const f = fixture(); await f.start();
    let release!: () => void;
    const branch = f.host.branch('s', owner, f.request(2), () => new Promise<void>(resolve => { release = resolve; }));
    const rejected = expect(branch).rejects.toThrow('idle conversation');
    await expect(f.host.branch('s', owner, f.request(2), async () => {})).rejects.toThrow('action already');
    await expect(f.host.prompt('s', owner, 'racing')).rejects.toThrow('action already');
    f.runtimes[0].record({ type: 'agent_start' }); release(); await rejected;
    expect(f.runtimes[0].sent.some(q => q.type === 'fork')).toBe(false);
    f.runtimes[0].record({ type: 'agent_settled' }); await f.host.stopAll();
  });
  it('rejects a failed get_entries capability without sending any branch mutation', async () => {
    const f = fixture(); await f.start();
    f.intercept((r, q) => { if (q.type !== 'get_entries') return false; r.record({ type: 'response', command: q.type, id: q.id, success: false, error: 'Unknown command' }); return true; });
    await expect(f.host.branch('s', owner, f.request(2), async () => {})).rejects.toThrow('Unknown command');
    expect(f.runtimes[0].sent.some(q => ['fork', 'clone'].includes(q.type))).toBe(false);
    await f.host.stopAll();
  });
  it('fails closed and shuts down a branch whose returned boundary is not the selected one', async () => {
    const f = fixture(); await f.start(); const original = f.host.attach('s', owner).sessionFile;
    f.intercept((r, q) => {
      if (q.type !== 'fork') return false;
      r.state = { ...r.state, sessionId: 'wrong', sessionFile: piSessionsDir(undefined, 'win32') + '\\project\\wrong.jsonl' };
      r.record({ type: 'response', command: q.type, id: q.id, success: true, data: { cancelled: false } }); return true;
    });
    await expect(f.host.branch('s', owner, f.request(2), async () => {})).rejects.toThrow('different boundary');
    expect(f.host.attach('s', owner).phase).toBe('failed');
    expect(f.host.attach('s', owner).sessionFile).toBe(original);
  });
});

describe('Pi active-leaf identity validation', () => {
  it('ignores inactive duplicate text and rejects cycles, missing parents and ambiguous projection segments', () => {
    const active = history(), inactive = { ...active[0], id: 'inactive' };
    expect(piActiveChain({ entries: [inactive, ...active], leafId: active.at(-1)!.id })).toEqual(active);
    expect(() => piActiveChain({ entries: [{ ...active[0], parentId: 'missing' }], leafId: 'real-0' })).toThrow('active branch');
    expect(() => piActiveChain({ entries: [{ ...active[0], parentId: 'real-0' }], leafId: 'real-0' })).toThrow('active branch');
    const duplicate = entries(user('same', 1), user('same', 1));
    expect(() => piBranchBoundary(duplicate, [{ id: 'synthetic', message: user('same', 1), complete: true }], 'synthetic')).toThrow('mapped safely');
  });
  it('requires an exact finished reply boundary, never just an assistant message with a matching index', () => {
    const messages = [user('one', 1), assistant('partial', 2), { ...assistant('tool', 3), stopReason: 'toolUse' }];
    const projection = messages.map((message, index) => ({ id: 'synthetic-' + index, message, complete: true }));
    expect(() => piBranchBoundary(entries(...messages), projection, 'synthetic-1')).toThrow('exactly this reply');
    expect(() => piBranchBoundary(entries(...messages), projection, 'synthetic-2')).toThrow('not a finished reply');
  });
});
