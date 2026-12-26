import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import { pluginNeedsUpdate } from '../../src/main/agent-plugin-file';

/**
 * Issue #231 — the SHIPPED extension, not a copy of its logic.
 *
 * resources/pi-extension/wmux.js is installed with a configuration snapshot as
 * ~/.pi/agent/extensions/wmux/index.js. Its behavior is exercised here for
 * the same reason the OpenCode plugin is (#187): that bug was one token
 * (`process.execPath`) and no test of a paraphrase would have caught it.
 */
const calls: Array<{ file: string; argv: string[]; opts: any; cb: any }> = [];
/** Set when a test wants to decide for itself when the CLI call finishes. */
let holdCallbacks = false;

vi.mock('node:child_process', () => ({
  execFile: (file: string, argv: string[], opts: any, cb: any) => {
    calls.push({ file, argv, opts, cb });
    if (!holdCallbacks && typeof cb === 'function') cb(null, '', '');
  },
}));

const EXTENSION = path.resolve(__dirname, '../../resources/pi-extension/wmux.js');
const OPENCODE_PLUGIN = path.resolve(__dirname, '../../resources/opencode-plugin/wmux.js');

const load = () => import(/* @vite-ignore */ EXTENSION);

const SURFACE = 'surf-1';
const CLI = 'C:\\wmux\\resources\\cli\\wmux.js';

/** Every wmux CLI invocation the extension made, as flat argv minus the script. */
const verbs = () => calls.map((c) => c.argv.slice(1));
const piState = ['report-agent', '--surface', SURFACE, '--provider', 'pi', '--seq', expect.any(String)];

type Handler = (event: any, ctx?: any) => any;

/** A stand-in for pi's ExtensionAPI that records what the extension subscribes to. */
function fakePi(bus = new EventEmitter(), tools: unknown[] = []) {
  const handlers = new Map<string, Handler[]>();
  return {
    api: {
      events: {
        on(name: string, fn: Handler) { bus.on(name, fn); return () => bus.off(name, fn); },
        emit: bus.emit.bind(bus),
      },
      getAllTools: () => tools,
      on: (name: string, fn: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    },
    handlers,
    fire: async (name: string, event: any = {}, ctx: any = {}) => {
      for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
    },
    has: (name: string) => handlers.has(name),
  };
}

async function extensionWith(
  env: Record<string, string | undefined> = {},
  config: { instructions?: string; hooks?: boolean } = {},
) {
  Object.assign(process.env, {
    WMUX: '1',
    WMUX_SURFACE_ID: SURFACE,
    WMUX_CLI: CLI,
    WMUX_NODE: process.execPath,
    ...env,
  });
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  const factory = (await load()).default;
  factory.config = config;
  const pi = fakePi();
  factory(pi.api);
  const initial = calls.length, held = holdCallbacks;
  holdCallbacks = false;
  await pi.fire('session_start', {}, { mode: 'tui' });
  holdCallbacks = held;
  calls.splice(initial);
  return pi;
}

const savedEnv = { ...process.env };

beforeEach(() => {
  calls.length = 0;
  holdCallbacks = false;
  delete process.env.WMUX_PI_OWNER;
  delete process.env.WMUX_NATIVE_PI;
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for('wmux:pi-owner'));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const key of ['WMUX_PI_OWNER', 'TERM', 'TMUX', 'WMUX', 'WMUX_NATIVE_PI', 'WMUX_SURFACE_ID', 'WMUX_CLI', 'WMUX_NODE', 'WMUX_NODE_ELECTRON', 'PI_IMAGE_PROTOCOL', 'WMUX_PI_IMAGE_PROTOCOL', 'WMUX_PI_STATUS', 'WMUX_PI_INSTRUCTIONS', 'WMUX_PI_REFERENCE', 'PI_CODING_AGENT_DIR', 'HOME', 'USERPROFILE']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.useRealTimers();
});

describe('#231 pi extension: activation', () => {
  it('ignores retired launch flags without installed consent', async () => {
    await extensionWith({ WMUX_PI_STATUS: '1', WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_REFERENCE: '/wmux/reference.md' });
    const factory = (await load()).default;
    delete factory.config;
    const pi = fakePi();
    factory(pi.api);
    expect(pi.handlers.size).toBe(0);
  });

  it('keeps the first owner across buses and permits a replacement after reload', async () => {
    const parent = await extensionWith();
    const factory = (await load()).default;
    expect(process.env.WMUX_PI_OWNER).toBe(`${SURFACE}:${process.pid}`);
    const child = fakePi();
    factory(child.api);
    await child.fire('session_start', {}, { mode: 'tui' });
    await child.fire('ui_prompt_start');
    await child.fire('session_shutdown');
    expect(calls).toEqual([]);
    await parent.fire('session_shutdown', { reason: 'reload' });
    const replacement = await extensionWith();
    await replacement.fire('agent_start');
    expect(verbs().some(v => v.includes('--run-depth'))).toBe(true);
  });

  it.each(['WMUX_PI_OWNER', 'PI_SUBAGENT_PARENT_SESSION', 'PI_SUBAGENT_NAME'])('rejects inherited child marker %s', async key => {
    vi.stubEnv(key, 'other');
    const pi = await extensionWith({}, { instructions: 'parent', hooks: true });
    expect(pi.handlers.size).toBe(0);
  });

  it('loads the whole packaged runtime note while native RPC status remains authoritative', async () => {
    const reference = path.resolve(__dirname, '../../resources/claude-instructions.md');
    await extensionWith({ WMUX_NATIVE_PI: SURFACE, WMUX_PI_STATUS: '1', WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_REFERENCE: reference });
    const factory = (await load()).default;
    delete factory.config;
    const pi = fakePi();
    factory(pi.api);
    expect([...pi.handlers.keys()]).toEqual(['before_agent_start']);
    const result = await pi.handlers.get('before_agent_start')![0]({ systemPrompt: 'base' });
    const instructions = readFileSync(reference, 'utf8').replaceAll('\r\n', '\n').trim();
    expect(result.systemPrompt).toBe(`base\n\n${instructions}`);
    expect(instructions).toContain('# wmux\n\nThis session is running inside wmux.\n\n');
    expect(instructions).toContain('wmux help browser');
    expect(instructions).not.toContain('wmux:start');
    expect(instructions).not.toContain('report-agent');
    expect(calls).toEqual([]);
  });

  it('normalizes native runtime text and preserves existing system prompt sections', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'wmux-pi-runtime-'));
    const reference = path.join(tmp, 'claude-instructions.md');
    const body = '# wmux\n\nThis session is running inside wmux.\n\nShared commands\n';
    writeFileSync(reference, body.replaceAll('\n', '\r\n'));
    try {
      await extensionWith({ WMUX_NATIVE_PI: SURFACE, WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_REFERENCE: reference });
      const factory = (await load()).default;
      delete factory.config;
      const pi = fakePi();
      factory(pi.api);
      const event = { systemPromptOptions: { sections: { personal: 'keep' } } };
      await pi.fire('before_agent_start', event);
      expect(event.systemPromptOptions.sections).toEqual({ personal: 'keep', wmux: body.trim() });
      expect(calls).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(['missing', 'disabled'])('does not inject native guidance when the resource is %s', async state => {
    await extensionWith({ WMUX_NATIVE_PI: SURFACE, WMUX_PI_INSTRUCTIONS: state === 'disabled' ? '0' : '1', WMUX_PI_REFERENCE: '/missing/wmux.md' });
    const factory = (await load()).default;
    delete factory.config;
    const pi = fakePi();
    expect(() => factory(pi.api)).not.toThrow();
    expect(pi.handlers.size).toBe(0);
    expect(calls).toEqual([]);
  });

  it('is completely inert outside wmux', async () => {
    // pi loads global extensions for every session on the machine, including
    // ones started from a plain terminal. Registering handlers there would
    // spawn a CLI process per event for a wmux that is not running.
    const pi = await extensionWith({ WMUX: '0', PI_IMAGE_PROTOCOL: undefined });
    expect(pi.handlers.size).toBe(0);
    expect(calls).toEqual([]);
    expect(process.env.PI_IMAGE_PROTOCOL).toBeUndefined();
  });

  it('is inert with no surface id', async () => {
    const pi = await extensionWith({ WMUX_SURFACE_ID: undefined });
    expect(pi.handlers.size).toBe(0);
  });

  it('leaves instructions, RPC status and images to the native pane', async () => {
    const pi = await extensionWith({ WMUX_NATIVE_PI: SURFACE, PI_IMAGE_PROTOCOL: undefined }, { instructions: 'rules', hooks: true });
    expect(pi.handlers.size).toBe(0);
    expect(process.env.PI_IMAGE_PROTOCOL).toBeUndefined();
  });

  it('does not turn a status-only installation into Native Pi instructions', async () => {
    const pi = await extensionWith({ WMUX_NATIVE_PI: SURFACE, WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_REFERENCE: '/reference.md' }, { instructions: '', hooks: true });
    expect(pi.handlers.size).toBe(0);
  });

  it.each([['kitty', 'kitty'], [undefined, 'iterm2']])('uses the available terminal image transport (%s)', async (hint, expected) => {
    await extensionWith({ TERM: 'xterm-256color', TMUX: undefined, PI_IMAGE_PROTOCOL: undefined, WMUX_PI_IMAGE_PROTOCOL: hint });
    expect(process.env.PI_IMAGE_PROTOCOL).toBe(expected);
    expect(calls).toEqual([]);
  });

  it.each(['screen-256color', 'tmux-256color'])('does not assume image passthrough inside %s', async TERM => {
    await extensionWith({ TERM, PI_IMAGE_PROTOCOL: undefined, WMUX_PI_IMAGE_PROTOCOL: 'kitty' });
    expect(process.env.PI_IMAGE_PROTOCOL).toBeUndefined();
  });

  it.each(['none', 'kitty', 'auto', 'iterm2'])('preserves the explicit image protocol %s', async (protocol) => {
    await extensionWith({ PI_IMAGE_PROTOCOL: protocol, WMUX_PI_IMAGE_PROTOCOL: 'kitty' });
    expect(process.env.PI_IMAGE_PROTOCOL).toBe(protocol);
  });

  it('has a distinct version marker from earlier extension sources', () => {
    const source = readFileSync(EXTENSION, 'utf8');
    expect(pluginNeedsUpdate(source, '// wmux-plugin-version: 10\nold source')).toBe(true);
  });

  it('runs the CLI through WMUX_NODE, never the host binary (#187)', async () => {
    // pi also ships as a compiled single-executable binary, where
    // process.execPath is `pi` and handing it a .js file prints pi's help and
    // exits 1 — silently, which is how #187 survived a whole release line.
    const pi = await extensionWith();
    await pi.fire('agent_start');
    expect(calls[0].file).toBe(process.execPath);
    expect(calls[0].argv[0]).toBe(CLI);
  });

  it('declares ELECTRON_RUN_AS_NODE when the runtime is wmux itself', async () => {
    const pi = await extensionWith({ WMUX_NODE_ELECTRON: '1' });
    await pi.fire('agent_start');
    expect(calls[0].opts.env.ELECTRON_RUN_AS_NODE).toBe('1');
  });
});

describe('Pi scoped instructions', () => {
  it.each([
    { instructions: 'compact rules', hooks: true },
    { instructions: 'compact rules', hooks: false },
    { instructions: '', hooks: true },
    { instructions: '', hooks: false },
  ])('keeps instruction and hook registration independent: %j', async (config) => {
    const pi = await extensionWith({}, config);
    expect(pi.has('before_agent_start')).toBe(!!config.instructions || config.hooks);
    expect(pi.has('agent_start')).toBe(config.hooks);
    expect(pi.has('session_start')).toBe(true);
    if (!config.hooks) {
      await pi.fire('agent_start');
      expect(calls).toEqual([]);
    }
  });

  it.each([{ WMUX: '0' }, { WMUX_SURFACE_ID: undefined }])('does not expose instructions outside an attached wmux session: %j', async (env) => {
    const pi = await extensionWith(env, { instructions: 'compact rules', hooks: true });
    expect(pi.handlers.size).toBe(0);
    expect(calls).toEqual([]);
  });

  it('adds one named section without replacing other extensions or accumulating copies', async () => {
    const pi = await extensionWith({}, { instructions: 'compact rules', hooks: false });
    const event = { systemPromptOptions: { sections: { personal: 'keep this' } } };
    await pi.fire('before_agent_start', event);
    await pi.fire('before_agent_start', event);
    expect(event.systemPromptOptions.sections).toEqual({ personal: 'keep this', wmux: 'compact rules' });
    expect(calls).toEqual([]);
  });

  it('supports older Pi prompts and snapshots configuration until reload', async () => {
    const pi = await extensionWith({}, { instructions: 'original rules', hooks: false });
    const factory = (await load()).default;
    factory.config = { instructions: 'replacement rules', hooks: true };
    const handler = pi.handlers.get('before_agent_start')![0];
    expect(handler({ systemPrompt: 'base prompt' })).toEqual({ systemPrompt: 'base prompt\n\noriginal rules' });
    expect(pi.has('agent_start')).toBe(false);
  });
});

describe('#231 pi extension: run state', () => {
  it('states depth absolutely rather than incrementing a refcount', async () => {
    // The whole reason this is `--run-depth` and not `--run-start`/`--run-end`.
    // pi's own docs: agent_end "fires when that run ends, but Pi may still
    // auto-retry, auto-compact and retry, or continue with queued follow-up
    // messages" — so one settle can follow several starts. A refcount would
    // never return to zero and the pane would be pinned on "working", which is
    // the exact bug #231 reports, reintroduced one layer down.
    const pi = await extensionWith();
    await pi.fire('agent_start');
    await pi.fire('agent_start');
    await pi.fire('agent_start');
    await pi.fire('agent_settled');

    const depths = verbs().filter((v) => v.includes('--run-depth'));
    expect(depths.every((v) => v[0] === 'report-agent')).toBe(true);
    expect(depths[depths.length - 1].slice(-2)).toEqual(['--run-depth', '0']);
    expect(verbs().some((v) => v.includes('--run-start') || v.includes('--run-end'))).toBe(false);
  });

  it('does not call the pane idle on agent_end', async () => {
    // agent_end is deliberately not handled: pi may still retry or drain queued
    // follow-ups after it, so reporting idle there flickers the sidebar through
    // "done" in the middle of work that is still running.
    const pi = await extensionWith();
    expect(pi.has('agent_end')).toBe(false);
  });

  it('starts a restored session from a stated idle', async () => {
    // Both halves matter, and the unblock is the one a rebind needs: pi tears
    // the old extension instance down and stands a new one up around /new,
    // /resume, /fork and /reload, so this is the first chance the new instance
    // has to say the pane is no longer parked on anyone.
    const pi = await extensionWith();
    await pi.fire('session_start', { reason: 'resume' });
    expect(verbs()).toEqual([
      [...piState, '--unblocked', '--run-depth', '0'],
    ]);
  });
});

describe('#231 pi extension: parked on a human', () => {
  it('blocks on ui_prompt_start and unblocks on ui_prompt_end', async () => {
    const pi = await extensionWith();
    await pi.fire('ui_prompt_start', { kind: 'confirm', title: 'Overwrite config?' });
    expect(verbs()).toContainEqual([
      ...piState, '--notify', 'input', '--blocked', 'Overwrite config?',
    ]);
    calls.length = 0;
    await pi.fire('ui_prompt_end', { kind: 'confirm' });
    expect(verbs()).toEqual([[...piState, '--unblocked']]);
  });

  it('falls back to the prompt kind when there is no title', async () => {
    const pi = await extensionWith();
    await pi.fire('ui_prompt_start', { kind: 'select' });
    expect(verbs()[0].slice(-1)).toEqual(['Waiting for your select']);
  });

  it('declares no choices it cannot know', async () => {
    // wmux's back-channel relays bytes the AGENT named; pi's ui_prompt_start
    // carries a kind and a title but never the options, so a choice invented
    // here would be a button that sends the wrong key.
    const pi = await extensionWith();
    await pi.fire('ui_prompt_start', { kind: 'select', title: 'Pick one' });
    expect(verbs().some((v) => v.includes('--choices'))).toBe(false);
  });

  it('clears unconditionally, without an instance-local blocked flag', async () => {
    // pi rebinds extensions across /new, /resume, /fork and /reload, so the
    // instance asked to clear a block is not always the one that declared it.
    // A flag guarding the clear would inherit `false` by being new and no-op,
    // stranding the pane on "Needs you" — the one failure that makes every
    // other pane's indicator untrustworthy too. This asserts the clear fires
    // from an instance that never saw the corresponding start.
    const pi = await extensionWith();
    await pi.fire('ui_prompt_end', { kind: 'confirm' });
    expect(verbs()).toEqual([[...piState, '--unblocked']]);
  });

  it('does not unblock on events that are not session or run boundaries', async () => {
    const pi = await extensionWith();
    await pi.fire('turn_end');
    await pi.fire('tool_execution_start', { toolName: 'bash' });
    await pi.fire('tool_execution_end', { toolName: 'bash' });
    expect(verbs().some((v) => v.includes('--unblocked'))).toBe(false);
  });

  it('self-heals through agent_start if an end is ever lost', async () => {
    // A new run cannot begin unless the human came back. It cannot fire
    // spuriously mid-prompt either: a prompt raised during a run is strictly
    // inside that run's already-emitted agent_start.
    const pi = await extensionWith();
    await pi.fire('ui_prompt_start', { kind: 'input', title: 'Name?' });
    calls.length = 0;
    await pi.fire('agent_start');
    expect(verbs()[0]).toEqual([...piState, '--unblocked', '--run-depth', '1']);
  });

  it('does not treat tool activity as an answer (#189)', async () => {
    const pi = await extensionWith();
    await pi.fire('ui_prompt_start', { kind: 'confirm', title: 'Run it?' });
    calls.length = 0;
    await pi.fire('tool_execution_start', { toolName: 'bash' });
    await pi.fire('tool_execution_end', { toolName: 'bash' });
    expect(verbs().some((v) => v.includes('--unblocked'))).toBe(false);
  });
});

describe('Pi worker and notification lifecycle', () => {
  const alerts = () => verbs().filter(v => v.includes('--notify')).map(v => v[v.indexOf('--notify') + 1] === 'input' ? 'PiInput' : 'PiFinished');
  const workers = () => verbs().filter(v => v[0] === 'report-subagent');
  const ctx = { mode: 'tui', sessionManager: { getSessionId: () => 'parent' } };
  const user = { messageType: 'user' };
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(path.join(os.tmpdir(), 'pi-worker-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function withProvider(name: string, repository?: string) {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '27.0.0', repository: { url: repository } }));
    const bus = new EventEmitter();
    const tool = name === 'pi-subagents' || name.includes('gotgenes') ? 'subagent' : 'Agent';
    const pi = fakePi(bus, [{ name: tool, sourceInfo: { path: path.join(dir, 'index.ts') } }]);
    Object.assign(process.env, { WMUX: '1', WMUX_SURFACE_ID: SURFACE, WMUX_CLI: CLI, WMUX_NODE: process.execPath });
    const factory = (await load()).default;
    factory.config = { hooks: true };
    factory(pi.api);
    await pi.fire('session_start', {}, ctx);
    await pi.fire('before_agent_start', user, ctx);
    await pi.fire('agent_start', {}, ctx);
    return { ...pi, bus };
  }

  it('alerts immediately for a prompt, only after quiet for a user, never for a standalone delivery or abort', async () => {
    const pi = await extensionWith();
    await pi.fire('before_agent_start', { messageType: 'custom' });
    await pi.fire('agent_settled');
    await vi.advanceTimersByTimeAsync(2000);
    expect(alerts()).toEqual([]);
    await pi.fire('before_agent_start', user);
    await pi.fire('agent_settled');
    await vi.advanceTimersByTimeAsync(1499);
    await pi.fire('ui_prompt_start', { title: 'private' });
    await pi.fire('ui_prompt_start', { title: 'private' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(alerts()).toEqual(['PiInput']);
    await pi.fire('ui_prompt_end');
    await vi.advanceTimersByTimeAsync(1500);
    expect(alerts()).toEqual(['PiInput', 'PiFinished']);
    for (const aborted of [true, false]) {
      await pi.fire('before_agent_start', user);
      await pi.fire('agent_settled', { aborted });
      if (!aborted) await pi.fire('session_shutdown', { reason: 'reload' });
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(alerts()).toEqual(['PiInput', 'PiFinished']);
  });

  it('orders a fast delivery turn and lets a user steer arm its completion', async () => {
    const pi = await extensionWith();
    holdCallbacks = true;
    await pi.fire('before_agent_start', { messageType: 'custom' });
    await pi.fire('agent_start');
    await pi.fire('message_start', { message: { role: 'user' } });
    await pi.fire('agent_settled');
    expect(calls).toHaveLength(2);
    expect(calls[0].opts.timeout).toBeGreaterThan(4000);
    await vi.advanceTimersByTimeAsync(1500);
    expect(alerts()).toEqual([]);
    holdCallbacks = false;
    calls[1].cb(null);
    calls[0].cb(null);
    expect(verbs()[1].slice(-2)).toEqual(['--run-depth', '0']);
    expect(Number(verbs()[1][6])).toBeGreaterThan(Number(verbs()[0][6]));
    await vi.advanceTimersByTimeAsync(1500);
    expect(alerts()).toEqual(['PiFinished']);
  });

  it.each(['@strayge/pi-subagents', '@tintinweb/pi-subagents'])('tracks only the parent registry and serializes %s completion', async name => {
    const record = { id: 'one', type: '--done', description: 'safe', status: 'running', rootSessionId: 'parent' };
    vi.stubGlobal(Symbol.for('pi-subagents:manager'), { getRecord: (id: string) => id === record.id ? record : undefined });
    const pi = await withProvider(name);
    holdCallbacks = true;
    pi.bus.emit('subagents:started', record);
    await vi.advanceTimersByTimeAsync(0);
    holdCallbacks = false;
    await pi.fire('agent_settled');
    await vi.advanceTimersByTimeAsync(2000);
    expect(alerts()).toEqual([]);
    expect(workers()).toHaveLength(1);
    expect(workers()[0]).not.toContain('--done');
    record.status = 'completed';
    pi.bus.emit('subagents:completed', record);
    await vi.advanceTimersByTimeAsync(0);
    expect(workers()).toHaveLength(1);
    calls.find(c => c.argv[1] === 'report-subagent')!.cb(null);
    expect(workers()[1]).toContain('--done');
    expect(workers()[1][1]).toBe(workers()[0][1]);
    await vi.advanceTimersByTimeAsync(1400);
    await pi.fire('before_agent_start', { messageType: 'custom' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(alerts()).toEqual([]);
    await pi.fire('agent_settled');
    await vi.advanceTimersByTimeAsync(1500);
    expect(alerts()).toEqual(['PiFinished']);
    await pi.fire('session_shutdown');
    expect(pi.bus.listenerCount('subagents:started')).toBe(0);
  });

  it('waits for the last Gotgenes child and never calls its controls', async () => {
    const child = { id: 'one', status: 'running', type: 'reader', execution: { parentSession: { parentSessionId: 'parent' } } };
    const service = { runtime: { getSessionInfo: () => ({ parentSessionId: 'parent' }) }, listAgents: () => [child], manager: { getRecord: () => child }, abort: vi.fn() };
    vi.stubGlobal(Symbol.for('@gotgenes/pi-subagents:service'), service);
    const pi = await withProvider('@gotgenes/pi-subagents');
    await pi.fire('agent_settled');
    await vi.advanceTimersByTimeAsync(1800);
    expect(alerts()).toEqual([]);
    child.status = 'completed';
    await vi.advanceTimersByTimeAsync(2500);
    expect(alerts()).toEqual(['PiFinished']);
    expect(workers().at(-1)).toContain('--done');
    expect(service.abort).not.toHaveBeenCalled();
  });

  it('keeps Nico work through a partial snapshot and retires it only on a complete roster', async () => {
    const pi = await withProvider('pi-subagents', 'git+https://github.com/nicobailon/pi-subagents.git');
    let omitted = 1;
    const runs = [{ id: 'child', agent: 'reader', state: 'running' }];
    pi.bus.on('subagents:rpc:v1:request', ({ requestId, method }) => {
      expect(method).toBe('status');
      pi.bus.emit(`subagents:rpc:v1:reply:${requestId}`, { version: 1, requestId, success: true, data: { asyncSnapshot: { version: 1, runs, omitted: { runs: omitted } } } });
    });
    pi.bus.emit('subagent:async-started', { id: 'foreign', sessionId: 'other' });
    expect(workers()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    runs.length = 0;
    pi.bus.emit('subagent:async-complete', { id: 'child', sessionId: 'other' });
    expect(workers()).toHaveLength(1);
    await pi.fire('agent_settled');
    await vi.advanceTimersByTimeAsync(2000);
    expect(alerts()).toEqual([]);
    omitted = 0;
    pi.bus.emit('subagent:jobs-changed');
    await vi.advanceTimersByTimeAsync(1700);
    expect(alerts()).toEqual(['PiFinished']);
    expect(workers().at(-1)).toContain('--done');
  });

  it.each([true, false])('matches Edxeth batch deliveries and watcher errors with session files: %s', async saved => {
    const pi = await withProvider('pi-subagents', 'https://github.com/edxeth/pi-subagents');
    const children = ['one', 'two', 'three'].map(id => ({ id, agent: 'agent', name: id, task: 'check', sessionFile: saved ? id : undefined, status: 'started' }));
    await pi.fire('tool_execution_end', { type: 'tool_execution_end', toolName: 'subagent', result: { details: { children } } });
    await pi.fire('agent_settled');
    const deliver = (details: unknown, customType = 'subagent_result') => pi.fire('message_end', { message: { customType, details } });
    await deliver({ ...children[0], status: 'completed' });
    await deliver({ ...children[1], sessionFile: 'foreign' }, 'subagent_ping');
    await deliver({ ...children[1], name: 'wrong' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(alerts()).toEqual([]);
    await deliver({ ...children[1], name: saved ? 'subagent' : 'two' }, 'subagent_ping');
    await deliver({ id: 'three', name: 'three', task: 'other', error: 'failed' });
    expect(workers().filter(row => row.includes('--done'))).toHaveLength(2);
    await deliver({ id: 'three', name: 'three', task: 'check', error: 'failed' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(alerts()).toEqual(['PiFinished']);
    expect(workers().filter(row => row.includes('--done'))).toHaveLength(3);
  });
});

describe('#231 pi extension: activity and metadata', () => {
  it('throttles activity pings so a parallel tool batch is one spawn', async () => {
    const pi = await extensionWith();
    await pi.fire('tool_execution_start', { toolName: 'read' });
    await pi.fire('tool_execution_start', { toolName: 'read' });
    await pi.fire('tool_execution_start', { toolName: 'grep' });
    expect(verbs().filter((v) => v[0] === 'agent-activity')).toEqual([
      ['agent-activity', '--surface', SURFACE, '--active', '--tool', 'read'],
    ]);
  });

  it('refreshes the diff view only for tools that can have changed the tree', async () => {
    const pi = await extensionWith();
    for (const toolName of ['read', 'ls', 'grep', 'find']) {
      await pi.fire('tool_execution_end', { toolName });
    }
    expect(verbs().some((v) => v[0] === 'hook')).toBe(false);

    await pi.fire('tool_execution_end', { toolName: 'edit' });
    expect(verbs()).toContainEqual(['hook', '--event', 'PostToolUse', '--tool', 'edit']);
  });

  it('treats an unknown tool as possibly mutating', async () => {
    // A denylist is right here: an unknown tool is most likely a user-registered
    // one doing who-knows-what, and a spurious refresh costs a coalesced git
    // call while a missed one leaves the panel stale.
    const pi = await extensionWith();
    await pi.fire('tool_execution_end', { toolName: 'deploy_to_prod' });
    expect(verbs()).toContainEqual(['hook', '--event', 'PostToolUse', '--tool', 'deploy_to_prod']);
  });

  it('reports model and context usage', async () => {
    const pi = await extensionWith();
    await pi.fire('turn_end', {}, {
      model: { provider: 'anthropic', id: 'claude-opus-5' },
      getContextUsage: () => ({ tokens: 42_000, contextWindow: 200_000, percent: 21.4 }),
    });
    const meta = verbs().find((v) => v[0] === 'report-metadata');
    expect(meta).toEqual([
      'report-metadata', '--surface', SURFACE,
      '--model', 'anthropic/claude-opus-5',
      '--tokens', '42000',
      '--context-pct', '21',
      '--ttl', '600000',
    ]);
  });

  it('omits what pi does not know rather than overwriting it with a placeholder', async () => {
    // tokens and percent are independently nullable in pi — they go null right
    // after a compaction, before the next response re-establishes them. An
    // omitted flag leaves the previous value standing, which beats replacing a
    // real number with a guess.
    const pi = await extensionWith();
    await pi.fire('turn_end', {}, {
      model: { provider: 'openai', id: 'gpt-x' },
      getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
    });
    const meta = verbs().find((v) => v[0] === 'report-metadata');
    expect(meta).toEqual([
      'report-metadata', '--surface', SURFACE, '--model', 'openai/gpt-x', '--ttl', '600000',
    ]);
  });

  it('sends nothing at all when there is nothing to say', async () => {
    const pi = await extensionWith();
    await pi.fire('turn_end', {}, { getContextUsage: () => undefined });
    expect(verbs().some((v) => v[0] === 'report-metadata')).toBe(false);
  });

  it('survives a ctx that throws', async () => {
    const pi = await extensionWith();
    await expect(pi.fire('turn_end', {}, {
      model: { id: 'local' },
      getContextUsage: () => { throw new Error('no session'); },
    })).resolves.toBeUndefined();
    expect(verbs().find((v) => v[0] === 'report-metadata')).toEqual([
      'report-metadata', '--surface', SURFACE, '--model', 'local', '--ttl', '600000',
    ]);
  });
});

describe('#231 pi extension: shutdown', () => {
  it('clears live run and blocked state on reload without releasing the saved session', async () => {
    const pi = await extensionWith();
    await pi.fire('agent_start');
    await pi.fire('ui_prompt_start', { title: 'Waiting' });
    calls.length = 0;
    await pi.fire('session_shutdown', { reason: 'reload' });
    expect(verbs()).toEqual([
      [...piState, '--run-depth', '0', '--unblocked'],
    ]);
    const replacement = await extensionWith({}, { instructions: 'compact rules', hooks: false });
    calls.length = 0;
    await replacement.fire('session_start');
    expect(calls).toEqual([]);
  });

  it.each(['new', 'reload', 'quit'])('dispatches %s cleanup immediately even with a slow block in flight', async reason => {
    vi.useFakeTimers();
    const pi = await extensionWith();
    holdCallbacks = true;
    await pi.fire('ui_prompt_start', { title: 'old' });
    const finish = pi.fire('session_shutdown', { reason });
    await vi.advanceTimersByTimeAsync(1);
    expect(verbs()).toHaveLength(2);
    const last = verbs()[1];
    expect(last).toContain(reason === 'quit' ? 'release-agent' : '--unblocked');
    expect(Number(last[last.indexOf('--seq') + 1])).toBeGreaterThan(Number(verbs()[0][6]));
    await vi.advanceTimersByTimeAsync(2000);
    await finish;
  });

  it('releases the pane and waits for the call to land', async () => {
    // pi awaits session_shutdown handlers and then exits. Without the wait the
    // process can be gone before the spawn lands, leaving a pane declared
    // "working" with nothing alive left to correct it.
    holdCallbacks = true;
    const pi = await extensionWith();
    let settled = false;
    const pending = pi.fire('session_shutdown', { reason: 'quit' }).then(() => { settled = true; });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(verbs()).toHaveLength(1);
    expect(verbs()[0].slice(0, 7)).toEqual(['release-agent', '--surface', SURFACE, '--provider', 'pi', '--reason', 'quit']);

    calls[0].cb(null, '', '');
    await pending;
    expect(settled).toBe(true);
  });

  it('gives up rather than hanging pi\'s exit on a wedged wmux', async () => {
    holdCallbacks = true;
    vi.useFakeTimers();
    const pi = await extensionWith();
    const pending = pi.fire('session_shutdown', { reason: 'quit' });
    await vi.advanceTimersByTimeAsync(2500);
    await expect(pending).resolves.toBeUndefined();
  });
});

describe('#382 pi extension: session file reports', () => {
  let dir: string;
  let file: string;
  /** A ctx whose session manager names `name` — written or not. */
  const ctxFor = (name: string) => ({ sessionManager: { getSessionFile: () => name } });
  const sessionReports = () => verbs().filter((v) => v[0] === 'report-session');
  const releases = () => verbs().filter((v) => v[0] === 'release-agent');
  const seqOf = (argv: string[]) => Number(argv[argv.indexOf('--seq') + 1]);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pi-ext-382-'));
    file = path.join(dir, 'session.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('has a distinct marker from the source that did not report sessions', () => {
    const source = readFileSync(EXTENSION, 'utf8');
    expect(pluginNeedsUpdate(source, '// wmux-plugin-version: 2\nold source')).toBe(true);
  });

  it('does not report at session_start a file that does not exist yet', async () => {
    const pi = await extensionWith();
    await pi.fire('session_start', { reason: 'startup' }, ctxFor(file));
    await pi.fire('turn_end', {}, ctxFor(file));
    expect(sessionReports()).toEqual([]);
  });

  it('does not report an empty file: pi --session would open a new session in its place', async () => {
    writeFileSync(file, '');
    const pi = await extensionWith();
    await pi.fire('turn_end', {}, ctxFor(file));
    expect(sessionReports()).toEqual([]);
  });

  it('reports once the first reply has written the file, then not again', async () => {
    const pi = await extensionWith();
    await pi.fire('session_start', { reason: 'startup' }, ctxFor(file));
    writeFileSync(file, '{"type":"session"}\n');
    await pi.fire('turn_end', {}, ctxFor(file));
    await pi.fire('turn_end', {}, ctxFor(file));
    await pi.fire('agent_settled', {}, ctxFor(file));
    const reports = sessionReports();
    expect(reports).toHaveLength(1);
    expect(reports[0].slice(0, 4)).toEqual(['report-session', file, '--provider', 'pi']);
    expect(reports[0].slice(-2)).toEqual(['--surface', SURFACE]);
  });

  it('reports a resumed or forked session at session_start, its file already on disk', async () => {
    writeFileSync(file, '{"type":"session"}\n');
    const pi = await extensionWith();
    await pi.fire('session_start', { reason: 'resume' }, ctxFor(file));
    expect(sessionReports()).toHaveLength(1);
  });

  it('retries a report whose call failed instead of remembering it as sent', async () => {
    writeFileSync(file, '{"type":"session"}\n');
    holdCallbacks = true;
    const pi = await extensionWith();
    await pi.fire('turn_end', {}, ctxFor(file));
    calls[0].cb(new Error('pipe busy'));
    await pi.fire('turn_end', {}, ctxFor(file));
    expect(sessionReports()).toHaveLength(2);
  });

  it('stamps strictly increasing seqs, across rebound instances too', async () => {
    writeFileSync(file, '{"type":"session"}\n');
    const other = path.join(dir, 'other.jsonl');
    writeFileSync(other, '{"type":"session"}\n');
    const first = await extensionWith();
    await first.fire('turn_end', {}, ctxFor(file));
    await first.fire('session_shutdown', { reason: 'new' });
    const second = await extensionWith();
    await second.fire('turn_end', {}, ctxFor(other));
    await second.fire('session_shutdown', { reason: 'quit' }, ctxFor(other));
    const seqs = [...sessionReports(), ...releases()].map(seqOf);
    expect(seqs.every(Number.isSafeInteger)).toBe(true);
    expect(seqs[1]).toBeGreaterThan(seqs[0]);
    expect(seqs[2]).toBeGreaterThan(seqs[1]);
  });

  it('derives seqs from the clock, so a new pi in the pane starts above an older one', async () => {
    const { nextSeq } = (await load()).default.__wmuxInternals;
    const later = Date.now() + 60_000;
    expect(nextSeq(later)).toBe(later * 1000);
    expect(nextSeq(later)).toBe(later * 1000 + 1);
  });

  it.each(['reload', 'new', 'resume', 'fork'])('sends no release on a %s: the next session reports its own file', async (reason) => {
    writeFileSync(file, '{"type":"session"}\n');
    const pi = await extensionWith();
    await pi.fire('session_shutdown', { reason }, ctxFor(file));
    expect(releases()).toEqual([]);
  });

  it('names the file it is leaving on a quit, so wmux clears only that one', async () => {
    const pi = await extensionWith();
    await pi.fire('session_shutdown', { reason: 'quit' }, ctxFor(file));
    const [release] = releases();
    expect(release.slice(0, 9)).toEqual([
      'release-agent', '--surface', SURFACE, '--provider', 'pi', '--reason', 'quit', '--session', file,
    ]);
    expect(Number.isSafeInteger(seqOf(release))).toBe(true);
  });

  it('treats a shutdown with no reason (older pi) as a quit', async () => {
    const pi = await extensionWith();
    await pi.fire('session_shutdown', {}, {});
    expect(releases()).toHaveLength(1);
    expect(releases()[0]).not.toContain('--session');
  });

  it('survives a session manager that throws', async () => {
    const pi = await extensionWith();
    const ctx = { sessionManager: { getSessionFile: () => { throw new Error('boom'); } } };
    await expect(pi.fire('turn_end', {}, ctx)).resolves.toBeUndefined();
    await expect(pi.fire('session_shutdown', { reason: 'quit' }, ctx)).resolves.toBeUndefined();
    expect(sessionReports()).toEqual([]);
  });
});

describe('#231 pi extension: the copied runtime resolver', () => {
  it('agrees with the OpenCode plugin it was copied from', async () => {
    // The installed extension stays self-contained; compare the resolvers so
    // their copies cannot silently drift.
    const piResolve = (await load()).default.__wmuxInternals.resolveNodeRuntime;
    const ocResolve = (await import(/* @vite-ignore */ OPENCODE_PLUGIN))
      .WmuxPlugin.__wmuxInternals.resolveNodeRuntime;

    const cases: Array<[Record<string, string>, string, NodeJS.Platform]> = [
      [{ WMUX_NODE: process.execPath }, '/opt/pi/pi', 'linux'],
      [{ WMUX_NODE: process.execPath, WMUX_NODE_ELECTRON: '1' }, '/opt/pi/pi', 'linux'],
      [{ WMUX_NODE: '/definitely/not/here/node' }, process.execPath, 'linux'],
      [{}, '/usr/local/bin/pi', 'linux'],
      [{}, 'C:\\pi\\pi.exe', 'win32'],
    ];
    for (const [env, execPath, platform] of cases) {
      const exists = (p: string) => p === process.execPath;
      expect(piResolve(env, execPath, platform, exists))
        .toEqual(ocResolve(env, execPath, platform, exists));
    }
  });
});
