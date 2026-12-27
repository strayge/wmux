/**
 * Opt-in: WMUX_TEST_PI_SUBAGENTS=<fork or upstream directory> npx vitest run tests/unit/pi-native-subagent-bridge.test.ts
 * WMUX_TEST_PI_CHILDREN=<Gotgenes, Edxeth or Nicobailon directory> runs the lowercase tool fixtures.
 * WMUX_TEST_PI_CLI overrides Pi on PATH. The other tests use only disposable files and a local event bus.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { emptyPiProjection, reducePiEvent } from '../../src/shared/pi-native-state';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const PACKAGE = process.env.WMUX_TEST_PI_SUBAGENTS;
const CHILDREN = process.env.WMUX_TEST_PI_CHILDREN;
const GATE = path.resolve(__dirname, '../helpers/pi-subagent-gate.mjs');
const ASK = path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js');
const NONCE = randomUUID(), KEY = `wmux:subagents:${NONCE}`;
type Json = Record<string, any>;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const manifest = (dir: string) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
const call = (name: string, args: Json) => 'CALL ' + JSON.stringify({ name, arguments: args });

function piCli(): string {
  if (process.env.WMUX_TEST_PI_CLI) return process.env.WMUX_TEST_PI_CLI;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const windows = path.join(dir, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
    if (existsSync(windows)) return windows;
    if (process.platform !== 'win32' && dir && existsSync(path.join(dir, 'pi'))) return realpathSync(path.join(dir, 'pi'));
  }
  throw new Error('Pi not found; set WMUX_TEST_PI_CLI');
}

/** Raw RPC client, deliberately independent of the wmux host. */
class Pi {
  readonly records: Json[] = [];
  stderr = '';
  readonly closed: Promise<number | null>;
  private readonly child: ChildProcessWithoutNullStreams;
  private next = 0;
  constructor(root: string, dir = PACKAGE!, allowRead = false) {
    const agentDir = path.join(root, 'agent'), cwd = path.join(root, 'project'), temp = path.join(root, 'temp');
    for (const dir of [path.join(agentDir, 'agents'), cwd, temp]) mkdirSync(dir, { recursive: true });
    const nico = manifest(dir).author === 'Nico Bailon';
    const childTool = manifest(dir).name === 'pi-subagents' || allowRead;
    const entry = path.join(dir, nico ? 'index.ts' : 'src/index.ts');
    writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ extensions: nico ? [GATE] : [entry] }));
    writeFileSync(path.join(agentDir, 'agents', 'offline.md'), `---\nname: offline\ndescription: Offline fixture\ntools: ${childTool ? 'read' : 'none'}\nmodel: offline/gate\n---\nFixture`);
    const system = Object.fromEntries(['SystemRoot', 'windir', 'ComSpec', 'PATHEXT'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
    this.child = spawn(process.execPath, [piCli(), '--mode', 'rpc', '--offline', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
      '--no-context-files', '--no-approve', '--session-dir', path.join(root, 'sessions'), '--model', 'offline/gate', '--extension', nico ? entry : GATE, '--extension', ASK], {
      cwd, env: { ...system, PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        TEMP: temp, TMP: temp, TMPDIR: temp, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', JITI_FS_CACHE: 'false',
        PI_SUBAGENT_PI_COMMAND: `'${process.execPath}' '${piCli()}' --offline --no-mcp -e '${GATE}'`,
        WMUX: '1', WMUX_NATIVE_PI: 'surf-test', WMUX_SURFACE_ID: 'surf-test', WMUX_NATIVE_SUBAGENTS: NONCE },
    });
    this.closed = new Promise(resolve => this.child.once('close', resolve));
    this.child.stderr.on('data', data => { this.stderr += data; });
    let pending = '';
    this.child.stdout.setEncoding('utf8').on('data', data => {
      const lines = (pending + data).split('\n'); pending = lines.pop()!;
      for (const line of lines) if (line.trim()) this.records.push(JSON.parse(line));
    });
  }
  async wait(match: (record: Json) => unknown, what: string, from = 0): Promise<Json> {
    const deadline = Date.now() + 15000;
    for (;;) {
      const found = this.records.slice(from).find(match);
      if (found) return found;
      if (Date.now() > deadline || this.child.exitCode !== null) throw new Error(`No ${what}; exit ${this.child.exitCode}\n${this.stderr}\n${JSON.stringify(this.records.slice(-6)).slice(0, 4000)}`);
      await pause(20);
    }
  }
  write(record: Json) { this.child.stdin.write(JSON.stringify(record) + '\n'); }
  async call(type: string, fields: Json = {}): Promise<Json> {
    const id = `call-${this.next++}`; this.write({ id, type, ...fields });
    const reply = await this.wait(r => r.type === 'response' && r.id === id, `${type} response`);
    if (!reply.success) throw new Error(reply.error);
    return reply.data;
  }
  async prompt(message: string) {
    const from = this.records.length;
    await this.call('prompt', { message });
    await this.wait(r => r.type === 'agent_settled', 'parent settlement', from);
  }
  async row(match: (row: Json) => unknown, from = 0) {
    const record = await this.wait(r => r.statusKey === KEY && match(JSON.parse(r.statusText).row ?? {}), 'child row', from);
    return JSON.parse(record.statusText).row;
  }
  async armed(from = 0) {
    const request = await this.wait(r => r.method === 'input' && r.title === KEY, 'armed request', from);
    expect(request.placeholder).toBe(this.records.filter(r => r.statusKey === 'wmux:ask:context').at(-1)?.statusText);
    return request;
  }
  async inspect(token: string, op = 'inspect', message?: string, imageId?: string) {
    const request = this.records.filter(r => r.method === 'input' && r.title === KEY).at(-1)!;
    const from = this.records.length, id = randomUUID();
    this.write({ type: 'extension_ui_response', id: request.id, value: JSON.stringify({ id, context: request.placeholder, op, message, token, imageId }) });
    await this.armed(from);
    const response = await this.wait(r => r.statusKey === KEY && JSON.parse(r.statusText).reply === id, 'inspection', from);
    return JSON.parse(response.statusText);
  }
  end() { this.child.stdin.end(); }
  kill() { this.child.kill('SIGKILL'); }
}

let root: string, pi: Pi | undefined;
beforeEach(() => { root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'wmux-pi-gate-'))); });
afterEach(async () => {
  if (pi) { pi.kill(); await pi.closed; pi = undefined; }
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function start(allowRead = false) {
  expect(manifest(path.resolve(path.dirname(piCli()), '../..')).version).toBe('1.10.0');
  const { name, version } = manifest(PACKAGE!);
  expect([['@strayge/pi-subagents', '0.0.3'], ['@tintinweb/pi-subagents', '0.27.0']]).toContainEqual([name, version]);
  pi = new Pi(root, PACKAGE, allowRead);
  await pi.armed();
  return pi;
}
const agent = (args: Json = {}) => call('Agent', { subagent_type: 'offline', description: 'fixture child', prompt: 'HOLD', run_in_background: true, ...args });
const live = it.skipIf(!PACKAGE);
const childText = (role: string, text: string) => expect.objectContaining({ message: { role, content: [{ type: 'text', text }] } });

it.skipIf(!CHILDREN)('uses the real lowercase provider with isolated siblings', async () => {
  const { name, version } = manifest(CHILDREN!);
  pi = new Pi(root, CHILDREN!);
  const p = pi;
  await p.armed();
  const launch = (args: Json) => p.prompt(call('subagent', args));
  if (name === '@gotgenes/pi-subagents') {
    expect(version).toBe('27.0.0');
    const spawn = (prompt: string) => launch({ subagent_type: 'offline', description: 'fixture', prompt, run_in_background: true });
    await spawn('HOLD one'); await spawn('HOLD LONG');
    const first = await p.row(r => r.prompt === 'HOLD one' && r.inspect);
    const other = await p.row(r => r.prompt === 'HOLD LONG' && r.inspect);
    expect((await p.inspect(first.token)).transcript).toContainEqual(childText('user', 'HOLD one'));
    expect((await p.inspect(first.token, 'steer', 'check')).accepted).toBe(true);
    expect((await p.inspect(first.token, 'stop')).accepted).toBe(true);
    await p.row(r => r.token === first.token && r.actions.includes('resume'));
    expect((await p.inspect(first.token, 'resume', 'HOLD again')).accepted).toBe(true);
    await p.row(r => r.agentId === first.agentId && r.token !== first.token);
    expect((await p.inspect(first.token, 'stop')).accepted).not.toBe(true);
    expect((await p.inspect(other.token)).transcript).toContainEqual(childText('user', 'HOLD LONG'));
    const command = p.call('prompt', { message: '/gate-dialog' });
    const dialog = await p.wait(r => r.method === 'confirm', 'dialog');
    p.write({ type: 'extension_ui_response', id: dialog.id, confirmed: true });
    await command;
    await p.wait(e => e.entry?.customType === 'subagents:record' && e.entry.data.id === other.agentId && e.entry.data.status === 'completed', 'full result');
    let projection = emptyPiProjection();
    for (const event of p.records) {
      const row = event.statusKey === KEY && JSON.parse(event.statusText).row;
      if (row) projection = reducePiEvent(projection, { type: 'subagent_live', row: { ...row, id: `child:${row.token}` } }, event.id);
      if (event.entry?.customType === 'subagents:record') projection = reducePiEvent(projection, { type: 'subagent_record', entry: event.entry }, event.entry.id);
    }
    expect(projection.subagents?.find(a => a.token === other.token)?.result).toBe('x'.repeat(30000) + ' ending');
    return;
  }
  expect(['0.91.0', '2.9.2']).toContain(version);
  const tasks = ['first-probe', 'second-probe'].map(name => ({ name, title: name, agent: 'offline', task: `say ${name}` }));
  await launch(version === '2.9.2' ? { children: tasks } : { tasks: tasks.map(({ agent, task }) => ({ agent, task })), async: false });
  const first = await p.row(r => r.status === 'completed');
  const sibling = await p.row(r => r.status === 'completed' && r.token !== first.token);
  expect(sibling.agentId).not.toBe(first.agentId);
  for (const row of [first, sibling]) {
    expect(row.actions).toEqual([]);
    const { transcript } = await p.inspect(row.token);
    if (version === '0.91.0') expect(transcript).toContain('ok');
    else expect(transcript).toContainEqual(childText('assistant', 'ok'));
  }
}, 60000);

/** A tiny Pi event surface for inspecting failure paths without installing any extension. */
async function fixture(listeners = 1) {
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, root);
  vi.stubEnv('WMUX_NATIVE_SUBAGENTS', NONCE);
  const entry = path.join(root, 'src/index.ts');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@strayge/pi-subagents' }));
  const id = 'agent-test', session = randomUUID(), cwd = path.join(root, 'cwd');
  const folder = path.join(root, `pi-subagents-${process.getuid?.() ?? 0}`, cwd.replace(/[/\\]/g, '-').replace(/^[A-Za-z]:-/, '').replace(/^-+/, ''), session, 'tasks');
  const file = path.join(folder, id + '.output');
  mkdirSync(folder, { recursive: true });
  const record = { id, status: 'completed', rootSessionId: session, outputFile: file, abortController: new AbortController() };
  vi.stubGlobal(Symbol.for('pi-subagents:manager'), { getRecord: (key: string) => key === id ? record : undefined });
  const bus = new EventEmitter(), hooks = new EventEmitter(), events: string[] = [], statuses: Json[] = [];
  const register = () => bus.on('subagents:rpc:ping', ({ requestId }) => {
    bus.emit(`subagents:rpc:ping:reply:${requestId}`, { success: true, data: { version: 2 } });
  });
  for (let i = 0; i < listeners; i++) register();
  const api = {
    getAllTools: () => [{ name: 'Agent', sourceInfo: { path: entry } }],
    on: hooks.on.bind(hooks),
    events: {
      on: (key: string, handler: () => void) => { bus.on(key, handler); return () => bus.off(key, handler); },
      emit: (key: string, data: Json) => { events.push(key); bus.emit(key, data); },
    },
  };
  let answer: ((value: string) => void) | undefined;
  const context = randomUUID(), ui = {
    input: () => new Promise<string>(resolve => { answer = resolve; }),
    setStatus: (key: string, value: string) => { expect(key).toBe(KEY); statuses.push(JSON.parse(value)); },
  };
  const modulePath = path.join(path.dirname(ASK), 'wmux-subagents.js');
  const { installSubagents } = await import(/* @vite-ignore */ modulePath);
  const reset = installSubagents(api);
  const ctx = { cwd, mode: 'rpc', ui, sessionManager: { getSessionId: () => session, getSessionFile: () => 'parent.jsonl' } };
  reset(ctx, context);
  const observe = () => bus.emit('subagents:completed', { id });
  observe();
  await pause(120);
  const line = (content: unknown, agentId = id, role = 'assistant') => JSON.stringify({ agentId, cwd, isSidechain: true, message: { role, content } }) + '\n';
  const inspect = async (op = 'inspect', imageId?: string) => {
    const requestId = randomUUID();
    answer!(JSON.stringify({ context, id: requestId, op, imageId, token: statuses.at(-1)?.row?.token ?? statuses[0].row.token }));
    return vi.waitFor(() => {
      const reply = statuses.find(item => item.reply === requestId);
      if (!reply) throw new Error('No reply');
      return reply;
    }, { interval: 5 });
  };
  return { ctx, file, folder, line, inspect, record, statuses, events, observe, armed: () => !!answer,
    register, ready: () => bus.emit('subagents:ready', {}) };
}

it('does not turn a Nico detach or interruption into a terminal result from the exit code', async () => {
  const { observeChildren } = await import(/* @vite-ignore */ path.join(path.dirname(ASK), 'wmux-child-providers.js'));
  const controller = new AbortController(), rows: Json[] = [];
  const adapter = observeChildren({ provider: 'nicobailon', attempts: new Map(), pi: { events: { on: () => () => {} } },
    current: () => !controller.signal.aborted, signal: controller.signal, identifier: () => true,
    publish: (row: Json) => rows.push(row), count: (v: number) => v, text: (v: string) => v });
  try {
    adapter.observe({ type: 'tool_execution_end', toolName: 'subagent', result: { details: { runId: 'run', results: [
      { index: 0, detached: true, exitCode: -2, finalOutput: 'detached' },
      { index: 1, interrupted: true, exitCode: 0 },
      { index: 2, stopped: true, exitCode: 0 },
    ] } } });
    expect(rows.map(row => row.status)).toEqual(['unknown', 'unknown', 'stopped']);
    expect(rows[0].result).toBeUndefined();
  } finally { controller.abort(); }
});

it('polls Gotgenes only for activity and retention, rechecking ownership before acting', async () => {
  const { observeChildren } = await import(/* @vite-ignore */ path.join(path.dirname(ASK), 'wmux-child-providers.js'));
  const controller = new AbortController(), session = 'parent', rows: Json[] = [];
  const attempts = new Map(), record: Json = { id: 'target', latestRun: {}, status: 'running', promise: Promise.resolve(), execution: { parentSession: { parentSessionId: session } } };
  const info = { parentSessionId: session, parentSessionFile: 'session' };
  const service = { abort: vi.fn(), resume: vi.fn(), manager: { getRecord: () => record }, runtime: { getSessionInfo: () => info },
    listAgents: vi.fn(() => [{ id: record.id, status: record.status }]) };
  vi.useFakeTimers();
  const adapter = observeChildren({ provider: 'gotgenes', attempts, pi: { events: { on: () => () => {} } }, service, session,
    ctx: { sessionManager: { getSessionFile: () => 'session' } }, current: () => !controller.signal.aborted, signal: controller.signal,
    publish: (row: Json) => rows.push(row), identifier: () => true, count: () => undefined, text: (v: string) => v });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const attempt = attempts.get(record.id);
    expect(rows[0].actions).toContain('stop');
    info.parentSessionId = 'other';
    expect(await adapter.act(attempt, { op: 'stop' })).toBe(false);
    info.parentSessionId = session; record.latestRun = {};
    expect(await adapter.act(attempt, { op: 'stop' })).toBe(false);
    expect(service.abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    record.status = 'completed';
    await vi.advanceTimersByTimeAsync(1200);
    expect(rows.at(-1)?.actions).toEqual(['resume']);
    service.listAgents.mockClear();
    record.resumeRefusal = 'expired';
    await vi.advanceTimersByTimeAsync(60000);
    expect(service.listAgents).toHaveBeenCalledTimes(1);
    expect(rows.at(-1)?.actions).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { controller.abort(); vi.useRealTimers(); }
});

it('recovers a silent startup probe when the provider registers after an async session hook', async () => {
  const f = await fixture(0);
  expect(f.armed()).toBe(false);
  expect(f.statuses).toEqual([]);
  f.register(); f.ready(); f.ready();
  await vi.waitFor(() => expect(f.armed()).toBe(true));
  expect(f.events).toEqual(['subagents:rpc:ping', 'subagents:rpc:ping']);
  expect(f.statuses[0].row.inspect).toBe(true);
});

it('never broadcasts a mutation, even when a private input asks for one or multiple providers answer', async () => {
  const ambiguous = await fixture(2);
  expect(ambiguous.armed()).toBe(false);
  expect(ambiguous.statuses).toEqual([]);
  const single = await fixture();
  expect((await single.inspect('stop')).error).toBeTruthy();
  expect(single.events).toEqual(['subagents:rpc:ping']);
});

it('preserves ordered display blocks and stable byte offsets without passing through private payloads', async () => {
  const f = await fixture();
  const first = f.line('🧪');
  writeFileSync(f.file, first + f.line([
    { type: 'thinking', thinking: 'Check **this**', thinkingSignature: 'private' },
    { type: 'thinking', thinking: 'private', redacted: true },
    { type: 'text', text: 'Ready', textSignature: 'private' },
    { type: 'toolCall', id: 'tool', name: 'bash', arguments: { command: 'pwd', timeout: 5, nested: { data: 'private' } } },
    { type: 'image', data: 'private' },
  ]));
  const { transcript } = await f.inspect();
  expect(transcript[1]).toEqual({ offset: Buffer.byteLength(first), message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'Check **this**' }, { type: 'text', text: 'Ready' },
    { type: 'toolCall', id: 'tool', name: 'bash', arguments: { command: 'pwd', timeout: 5 } },
  ] } });
  appendFileSync(f.file, f.line('next'));
  expect((await f.inspect()).transcript[1]).toEqual(transcript[1]);
});

it('retains messages around large image reads and fetches only the referenced unchanged embedded image', async () => {
  const f = await fixture();
  const data = 'A'.repeat(424232);
  const tool = f.line([{ type: 'text', text: 'Read image file' }, { type: 'image', mimeType: 'image/png', data },
    { type: 'image', mimeType: 'image/svg+xml', data: 'AAAA' }], undefined, 'toolResult');
  writeFileSync(f.file, f.line('before') + tool + tool.slice(0, -1));
  const { transcript } = await f.inspect();
  expect(transcript).toHaveLength(2);
  const imageId = transcript[1].message.content[1].imageId;
  expect(transcript[1].message.content).toEqual([{ type: 'text', text: 'Read image file' }, { type: 'image', imageId: expect.any(String) }]);
  expect(JSON.stringify(transcript).length).toBeLessThan(512);
  appendFileSync(f.file, '\n' + f.line('after'));
  const next = (await f.inspect()).transcript;
  expect(next).toHaveLength(4);
  expect(next.slice(0, 2)).toEqual(transcript);
  expect(next[3]).toEqual(childText('assistant', 'after'));
  expect((await f.inspect('inspect', imageId)).image).toEqual({ id: imageId, data, mimeType: 'image/png' });
  expect((await f.inspect('inspect', randomUUID())).error).toBeTruthy();
  writeFileSync(f.file, f.line('before') + tool.replace(data, 'B'.repeat(data.length)) + tool + f.line('after'));
  expect((await f.inspect('inspect', imageId)).error).toBeTruthy();
});

it('reads complete records only, bounds the tail, and rejects replacement or wrong child evidence', async () => {
  const f = await fixture();
  writeFileSync(f.file, f.line([{ type: 'text', text: 'ready' }, { type: 'image', data: 'hidden' }]) + '{');
  const { transcript } = await f.inspect();
  expect(transcript).toEqual([{ offset: 0, message: { role: 'assistant', content: [{ type: 'text', text: 'ready' }] } }]);
  appendFileSync(f.file, f.line('x'.repeat(10000)).slice(1) + f.line('y'.repeat(10000)).repeat(30));
  const tail = (await f.inspect()).transcript;
  expect(JSON.stringify(tail).length).toBeLessThanOrEqual(192 * 1024);
  expect(tail.at(-1)).toMatchObject({ message: { content: [{ text: 'y'.repeat(10000) }] } });
  appendFileSync(f.file, f.line('wrong child', 'sibling'));
  expect((await f.inspect()).error).toBeTruthy();
  renameSync(f.file, f.file + '.old');
  writeFileSync(f.file, f.line('replacement').repeat(4000));
  expect((await f.inspect()).error).toBeTruthy();
});

it('rejects a redirected tasks directory, a reported path outside the session, and no-session mode', async () => {
  const f = await fixture();
  const other = path.join(root, 'unrelated');
  renameSync(f.folder, other);
  symlinkSync(other, f.folder, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(f.file, f.line('private'));
  expect((await f.inspect()).error).toBeTruthy();
  f.record.outputFile = path.join(other, path.basename(f.file));
  f.observe(); await Promise.resolve();
  expect(f.statuses.at(-1)?.row.inspect).toBe(false);
  f.record.outputFile = f.file;
  f.observe(); await Promise.resolve();
  expect(f.statuses.at(-1)?.row.inspect).toBe(true);
  f.ctx.sessionManager.getSessionFile = () => '';
  f.observe(); await Promise.resolve();
  expect(f.statuses.at(-1)?.row.inspect).toBe(false);
});

it('cannot follow a reused or truncated file, even when the record object is reused', async () => {
  const f = await fixture();
  writeFileSync(f.file, f.line('original'));
  expect((await f.inspect()).transcript).toContainEqual(childText('assistant', 'original'));
  writeFileSync(f.file, f.line('x'));
  expect((await f.inspect()).error).toBeTruthy();
  writeFileSync(f.file, f.line('new attempt'));
  expect((await f.inspect()).error).toBeTruthy();
  f.record.abortController = new AbortController();
  f.observe(); await Promise.resolve();
  expect((await f.inspect()).transcript).toContainEqual(childText('assistant', 'new attempt'));
});

live('inspects an idle detached child beside a real dialog without answering it or prompting the parent', async () => {
  const p = await start();
  await p.prompt(agent());
  const first = await p.row(r => r.inspect && r.toolCallId);
  expect(first).toMatchObject({ provider: manifest(PACKAGE!).name.split('/')[0].slice(1), status: 'active' });
  const before = (await p.call('get_messages')).messages;
  const command = p.call('prompt', { message: '/gate-dialog' });
  const dialog = await p.wait(r => r.method === 'confirm', 'dialog');
  if (first.provider === 'strayge') await p.row(r => r.token === first.token && r.thinkingLevel === 'off');
  expect((await p.inspect(first.token)).transcript).toContainEqual(childText('user', 'HOLD'));
  expect((await p.call('get_messages')).messages).toEqual(before);
  expect(await p.call('get_state')).toMatchObject({ isStreaming: false, pendingMessageCount: 0 });
  p.write({ type: 'extension_ui_response', id: dialog.id, confirmed: true });
  await command;
  expect(await p.row(r => r.token === first.token && r.status === 'completed')).toMatchObject({ result: 'ok' });
  expect((await p.inspect(first.token)).transcript).toContainEqual(childText('assistant', 'ok'));
  await p.wait(r => r.type === 'agent_start' && p.records.filter(e => e.type === 'agent_start').length > 1, 'normal completion notification');
}, 60000);

live('reads a real child tool image without including its bytes in the message history', async () => {
  mkdirSync(path.join(root, 'project'));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  writeFileSync(path.join(root, 'project', 'preview.png'), Buffer.from(png, 'base64'));
  const p = await start(true);
  await p.prompt(agent({ prompt: call('read', { path: 'preview.png' }) }));
  const child = await p.row(r => r.inspect && r.status === 'completed');
  const { transcript } = await p.inspect(child.token);
  expect(JSON.stringify(transcript)).not.toContain('iVBOR');
  const image = transcript.find((row: Json) => row.message.role === 'toolResult').message.content.find((block: Json) => block.type === 'image');
  expect(image.imageId).toBeTruthy();
  expect((await p.inspect(child.token, 'inspect', undefined, image.imageId)).image).toMatchObject({ mimeType: 'image/png', data: png });
}, 60000);

live('publishes the capped background preview before the full provider result', async () => {
  const p = await start();
  await p.prompt(agent({ prompt: 'HOLD LONG' }));
  const first = await p.row(r => r.inspect && r.toolCallId);
  const command = p.call('prompt', { message: '/gate-dialog' });
  const dialog = await p.wait(r => r.method === 'confirm', 'dialog');
  p.write({ type: 'extension_ui_response', id: dialog.id, confirmed: true });
  await command;
  const full = await p.wait(e => e.entry?.customType === 'subagents:record' && e.entry.data.id === first.agentId && e.entry.data.status === 'completed', 'full result');
  expect(full.entry.data.result).toHaveLength(30007);
  expect(p.records.slice(0, p.records.indexOf(full)).some(e => e.statusKey === KEY && JSON.parse(e.statusText).row?.truncated)).toBe(true);
}, 60000);

live('correlates a held foreground child before the tool returns', async () => {
  const p = await start();
  await p.call('prompt', { message: agent({ run_in_background: false }) });
  const launch = await p.wait(e => e.type === 'tool_execution_start' && e.toolName === 'Agent', 'foreground launch');
  const live = await p.row(r => r.status === 'active' && r.toolCallId === launch.toolCallId);
  expect(p.records.some(e => e.type === 'tool_execution_end')).toBe(false);
  await p.call('abort');
  await p.wait(e => e.type === 'agent_settled', 'settlement');
  expect(await p.row(r => r.token === live.token && r.status !== 'active')).toMatchObject({ toolCallId: launch.toolCallId });
}, 60000);

live('keeps foreground and background resumes distinct and retires the previous transcript token', async () => {
  const p = await start();
  await p.prompt(agent({ prompt: 'first', run_in_background: false }));
  const first = await p.row(r => r.toolCallId && r.status === 'completed');
  await p.prompt(agent({ prompt: 'second', resume: first.agentId, run_in_background: false }));
  const second = await p.row(r => r.toolCallId && r.token !== first.token && r.status === 'completed');
  expect(second.agentId).toBe(first.agentId);
  expect(second.toolCallId).not.toBe(first.toolCallId);
  expect(second.inspect).toBe(false);
  await p.prompt(agent({ resume: first.agentId }));
  const third = await p.row(r => r.toolCallId && r.agentId === first.agentId && r.status === 'active' && r.token !== second.token && r.token !== first.token);
  expect(third.inspect).toBe(true);
  expect((await p.inspect(first.token)).error).toBeTruthy();
  expect((await p.inspect(second.token)).error).toBeTruthy();
}, 60000);

live('shares the ask context, ignores spent input IDs and exits with an outstanding request and child', async () => {
  const p = await start(), old = await p.armed();
  await p.prompt(call('wmux_ask', { label: 'Gate', prompt: 'Question?', options: [] }));
  await p.wait(r => r.type === 'tool_execution_update' && r.partialResult?.details?.wmuxAsk, 'question');
  await p.prompt(agent());
  const child = await p.row(r => r.inspect);
  const original = (await p.call('get_state')).sessionFile;
  for (const [type, fields] of [['new_session', {}], ['switch_session', { sessionPath: original }]] as const) {
    const from = p.records.length;
    await p.call(type, fields);
    const next = await p.armed(from);
    expect(next.placeholder).not.toBe(old.placeholder);
    p.write({ type: 'extension_ui_response', id: old.id, value: JSON.stringify({ context: old.placeholder, id: 'expired', op: 'inspect', token: child.token }) });
    expect((await p.inspect(child.token)).error).toBeTruthy();
    expect(p.records.slice(from).filter(r => r.statusKey === KEY && JSON.parse(r.statusText).reply === 'expired')).toHaveLength(0);
  }
  expect((await p.call('get_state')).sessionFile).toBe(original);
  await p.prompt(agent());
  await p.call('abort'); p.end();
  expect(await Promise.race([p.closed, pause(10000).then(() => 'timeout')])).toBe(0);
  expect(p.stderr).not.toMatch(/error|stale/i);
}, 60000);
