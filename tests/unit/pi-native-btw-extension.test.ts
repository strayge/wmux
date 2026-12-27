import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const EXTENSION = path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js');
const NONCE = '11111111-2222-4333-8444-555555555555';
const PARENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const KEY = `wmux:btw:${NONCE}`;
const COMMAND = `wmux-btw-${NONCE}`;
const load = () => import(/* @vite-ignore */ EXTENSION);
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'wmux-btw-'));
  vi.stubEnv('WMUX', '1');
  vi.stubEnv('WMUX_NATIVE_PI', 'surf-native');
  vi.stubEnv('WMUX_SURFACE_ID', 'surf-native');
  vi.stubEnv('WMUX_NATIVE_BTW', NONCE);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

async function extension() {
  const handlers = new Map<string, any>();
  const commands = new Map<string, any>();
  const api = { on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: vi.fn(), events: { on: vi.fn() } };
  const ctx = { cwd, mode: 'rpc', isIdle: () => true, hasPendingMessages: () => false, ui: { setStatus: vi.fn(), input: vi.fn() }, sessionManager: { getSessionFile: () => undefined, getBranch: () => [] } };
  (await load()).default(api);
  handlers.get('session_start')?.({}, ctx);
  return { api, handlers, commands, ctx };
}

describe('launch-local BTW scope', () => {
  it('keeps the pane-owner handshake and tool definition, but never posts a BTW question', async () => {
    vi.stubEnv('WMUX_NATIVE_STEER', NONCE);
    vi.stubEnv('WMUX_NATIVE_SUBAGENTS', NONCE);
    const { api, handlers, commands, ctx } = await extension();
    const claim = api.events.on.mock.calls.find(([name]) => name === 'wmux:pane-owner')![1];
    const owner = { surface: 'surf-native', claimed: false };
    claim(owner);
    expect(owner.claimed).toBe(true);
    expect(commands.has(COMMAND)).toBe(true);
    expect(handlers.has('turn_end')).toBe(false);
    expect(ctx.ui.setStatus.mock.calls.map(([key]) => key)).toEqual(['wmux:ask:context']);
    const update = vi.fn();
    await expect(api.registerTool.mock.calls[0][0].execute('call', {}, undefined, update, ctx)).rejects.toThrow('unavailable in BTW');
    expect(update).not.toHaveBeenCalled();
    expect(ctx.ui.input).not.toHaveBeenCalled();
  });
  it.each(['', 'not-a-uuid', '11111111-2222-4333-8444-55555555555z'])('leaves normal Native Pi untouched for invalid nonce %s', async nonce => {
    vi.stubEnv('WMUX_NATIVE_BTW', nonce);
    expect((await extension()).commands.has(COMMAND)).toBe(false);
  });
  it('does not expose control without the exact native pane binding', async () => {
    vi.stubEnv('WMUX_SURFACE_ID', 'surf-other');
    const { commands, api } = await extension();
    expect(commands.size).toBe(0);
    expect(api.events.on).not.toHaveBeenCalled();
  });
  it.each([
    { mode: 'tui' },
    { isIdle: () => false },
    { hasPendingMessages: () => true },
    { sessionManager: { getSessionFile: () => '/not-an-in-memory-session' } },
  ])('reports refused initialization without opening the seed input: %o', async override => {
    const { commands, ctx } = await extension();
    await commands.get(COMMAND).handler('init', { ...ctx, ...override });
    expect(ctx.ui.input).not.toHaveBeenCalled();
    expect(JSON.parse(ctx.ui.setStatus.mock.calls.at(-1)![1])).toMatchObject({ op: 'init', error: expect.any(String) });
  });
  it('only changes Codex cache affinity using fresh-session metadata', async () => {
    const { handlers, ctx } = await extension();
    const hook = handlers.get('before_provider_request');
    const payload = { prompt_cache_key: 'child', input: [] };
    const sessionManager = { getBranch: () => [{ type: 'custom', customType: KEY, data: { parentId: PARENT } }] };
    expect(hook({ payload }, { ...ctx, model: { provider: 'openai-codex' }, sessionManager })).toEqual({ ...payload, prompt_cache_key: PARENT });
    expect(hook({ payload }, { ...ctx, model: { provider: 'openai' }, sessionManager })).toBeUndefined();
    expect(hook({ payload }, { ...ctx, model: { provider: 'openai-codex' } })).toBeUndefined();
    expect(payload.prompt_cache_key).toBe('child');
  });
});

const INSTALLED_PI = process.env.WMUX_TEST_PI;
it.skipIf(!INSTALLED_PI || !existsSync(INSTALLED_PI)).each([true, false])('bootstraps and exports with installed Pi RPC, without model requests or user-home writes (no-tools=%s)', async noTools => {
  const home = path.join(cwd, 'home'), agentDir = path.join(home, '.pi', 'agent');
  mkdirSync(agentDir, { recursive: true });
  const fixture = path.join(cwd, 'fixture.js');
  const guidance = 'Temporary side guidance.\n\n';
  const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-codex-responses', provider: 'openai-codex', model: 'gpt-5.3-codex', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 1 });
  const messages = [
    { role: 'system', content: 'Frozen parent system prompt', timestamp: 1 },
    { role: 'user', content: guidance + 'Frozen prefix must remain verbatim.', timestamp: 1 },
    { ...assistant('Historical tool call'), content: [{ type: 'toolCall', id: 'historical', name: 'fixture_echo', arguments: {} }], stopReason: 'toolUse' },
    { role: 'toolResult', toolCallId: 'historical', toolName: 'fixture_echo', content: [{ type: 'text', text: 'Already executed' }], isError: false, timestamp: 1 },
    assistant('Historical answer'),
  ];
  writeFileSync(fixture, `export default function(pi) {
    pi.registerTool({name:'fixture_echo',label:'Fixture',description:'Offline fixture',parameters:{type:'object',properties:{}},execute(){throw Error('Historical tools must never execute');}});
    pi.on('session_start', (_event, ctx) => ctx.ui.setStatus('fixture-start', ctx.sessionManager.getSessionId()));
    pi.registerCommand('fixture-inspect', { async handler(_args, ctx) {
      ctx.ui.setStatus('fixture-inspect', JSON.stringify({tools:pi.getAllTools().map(tool => tool.name), model:ctx.model,thinking:ctx.thinkingLevel,id:ctx.sessionManager.getSessionId()}));
    }});
    pi.registerCommand('fixture-collision', { async handler(_args, ctx) {
      const {SessionManager} = await import('@earendil-works/pi-coding-agent');
      const {writeFileSync} = await import('node:fs');
      const create = SessionManager.create;
      SessionManager.create = (...args) => {
        SessionManager.create = create;
        const manager = create(...args);
        writeFileSync(manager.getSessionFile(), 'do not overwrite');
        ctx.ui.setStatus('fixture-collision',manager.getSessionFile());
        return manager;
      };
    }});
    pi.registerCommand('fixture-side', { async handler(_args, ctx) {
      const entries = ctx.sessionManager.getBranch();
      await ctx.newSession({ async setup(sm) {
        for (const entry of entries) {
          if (entry.type === 'message') sm.appendMessage(entry.message);
          else if (entry.type === 'custom') sm.appendCustomEntry(entry.customType,entry.data);
        }
        sm.appendMessage({role:'user',content:[{type:'text',text:${JSON.stringify(guidance + 'Side question')}}],timestamp:2});
        sm.appendMessage(${JSON.stringify(assistant('Side answer'))});
      }, async withSession(next) {next.ui.setStatus('fixture-side','ready');}});
    }});
  }`);
  const child = spawn(process.execPath, [INSTALLED_PI!, '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', ...(noTools ? ['--no-tools'] : []), '--no-context-files', '--no-mcp', '--no-prompt-templates', '--no-themes', '--model', 'openai-codex/gpt-5.3-codex', '--thinking', 'high', '--extension', EXTENSION, '--extension', fixture], {
    cwd, env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', WMUX_NATIVE_STEER: NONCE, WMUX_NATIVE_SUBAGENTS: NONCE }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const records: any[] = [];
  let stderr = '', buffer = '', sequence = 0;
  let wake: (() => void) | undefined;
  child.stderr.on('data', data => { stderr += data; });
  child.stdout.on('data', data => {
    buffer += data;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (line) records.push(JSON.parse(line));
    }
    wake?.();
  });
  async function wait(predicate: (record: any) => boolean, from = 0): Promise<any> {
    const timeout = Date.now() + 12000;
    while (true) {
      const record = records.slice(from).find(predicate);
      if (record) return record;
      if (child.exitCode !== null || Date.now() > timeout) throw new Error(`Pi fixture timeout/exit: ${stderr}\n${JSON.stringify(records)}`);
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 50); wake = () => { clearTimeout(timer); resolve(); }; });
    }
  }
  function send(command: any) { child.stdin.write(JSON.stringify(command) + '\n'); }
  async function rpc(command: any) {
    const id = `request-${sequence++}`;
    send({ ...command, id });
    const response = await wait(record => record.type === 'response' && record.id === id);
    expect(response.success, response.error).toBe(true);
    return response;
  }
  try {
    const commands = await rpc({ type: 'get_commands' });
    expect(commands.data.commands.some((command: any) => command.name === COMMAND)).toBe(true);
    const initial = await wait(record => record.statusKey === 'fixture-start');
    await rpc({ type: 'prompt', message: `/${COMMAND} save` });
    expect(JSON.parse((await wait(record => record.statusKey === KEY)).statusText)).toEqual({ op: 'save', error: 'BTW is not initialized' });
    const from = records.length;
    send({ id: 'init', type: 'prompt', message: `/${COMMAND} init` });
    const input = await wait(record => record.method === 'input' && record.title === KEY, from);
    expect(input.placeholder).toBe('init');
    send({ type: 'extension_ui_response', id: input.id, value: JSON.stringify({ messages, parentId: PARENT, guidance }) });
    const initialized = await wait(record => record.statusKey === KEY, from);
    const result = JSON.parse(initialized.statusText);
    expect(result).toMatchObject({ op: 'init', id: expect.any(String) });
    expect(result.id).not.toBe(initial.statusText);
    expect(result.id).not.toBe(PARENT);
    const handled = await wait(record => record.type === 'response' && record.id === 'init');
    expect(handled).toMatchObject({ success: true, data: { disposition: 'handled' } });
    expect(records.indexOf(initialized)).toBeLessThan(records.indexOf(handled));
    expect((await rpc({ type: 'get_messages' })).data.messages).toEqual(messages);
    const seeded = (await rpc({ type: 'get_entries' })).data.entries;
    expect(seeded.filter((entry: any) => entry.type === 'message').map((entry: any) => entry.message)).toEqual(messages);
    expect(existsSync(path.join(agentDir, 'sessions'))).toBe(false);
    await rpc({ type: 'prompt', message: '/fixture-inspect' });
    const inspection = JSON.parse((await wait(record => record.statusKey === 'fixture-inspect')).statusText);
    expect(inspection).toMatchObject({ id: result.id, model: { provider: 'openai-codex', id: 'gpt-5.3-codex' }, thinking: 'high' });
    if (noTools) expect(inspection.tools).toEqual([]);
    else expect(inspection.tools).toEqual(expect.arrayContaining(['wmux_ask', 'fixture_echo', 'read', 'bash']));
    await rpc({ type: 'prompt', message: '/fixture-side' });
    expect((await rpc({ type: 'get_messages' })).data.messages).toHaveLength(messages.length + 2);
    const beforeSave = records.length;
    await rpc({ type: 'prompt', message: `/${COMMAND} save` });
    const saved = JSON.parse((await wait(record => record.statusKey === KEY, beforeSave)).statusText);
    expect(saved).toMatchObject({ op: 'save', file: expect.any(String), id: expect.any(String), updatedAt: expect.any(Number) });
    expect(saved.id).not.toBe(result.id);
    expect(saved.file.startsWith(path.join(agentDir, 'sessions') + path.sep)).toBe(true);
    const exported = readFileSync(saved.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(exported[0]).toMatchObject({ type: 'session', id: saved.id, cwd });
    const exportedMessages = exported.filter(entry => entry.type === 'message').map(entry => entry.message);
    expect(exportedMessages.slice(0, messages.length)).toEqual(messages);
    expect(exportedMessages[messages.length].content).toEqual([{ type: 'text', text: 'Side question' }]);
    expect(exportedMessages.at(-1).content).toEqual([{ type: 'text', text: 'Side answer' }]);
    expect(exported.at(-2)).toMatchObject({ type: 'model_change', provider: 'openai-codex', modelId: 'gpt-5.3-codex' });
    expect(exported.at(-1)).toMatchObject({ type: 'thinking_level_change', thinkingLevel: 'high' });
    expect(exported.some(entry => entry.type === 'custom' && entry.customType === KEY)).toBe(false);
    await rpc({ type: 'prompt', message: '/fixture-collision' });
    const failedFrom = records.length;
    await rpc({ type: 'prompt', message: `/${COMMAND} save` });
    const failed = JSON.parse((await wait(record => record.statusKey === KEY, failedFrom)).statusText);
    expect(failed).toMatchObject({ op: 'save', error: expect.stringContaining('EEXIST') });
    expect(readFileSync((await wait(record => record.statusKey === 'fixture-collision')).statusText, 'utf8')).toBe('do not overwrite');
    expect(records.some(record => record.type === 'agent_start' || record.type === 'tool_execution_start')).toBe(false);
    expect(records.some(record => String(record.statusKey).startsWith('wmux:steer:') || String(record.statusKey).startsWith('wmux:subagents:'))).toBe(false);
    expect(stderr).not.toMatch(/failed to load|error loading/i);
    expect(existsSync(path.join(agentDir, 'extensions'))).toBe(false);
    expect(existsSync(path.join(agentDir, 'settings.json'))).toBe(false);
  } finally {
    child.stdin.end();
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      if (child.exitCode !== null) { clearTimeout(timer); resolve(); }
    });
  }
}, 30000);
