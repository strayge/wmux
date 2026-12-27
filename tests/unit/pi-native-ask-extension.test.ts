import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { readPiQuestion } from '../../src/main/pi-questions';

const EXTENSION = path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js');
const INSTALLED_PI = '/opt/homebrew/bin/pi';
const load = () => import(/* @vite-ignore */ EXTENSION);
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'wmux-ask-'));
  vi.stubEnv('WMUX', '1');
  vi.stubEnv('WMUX_NATIVE_PI', 'surf-native');
  vi.stubEnv('WMUX_SURFACE_ID', 'surf-native');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

async function extension(mode = 'rpc') {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const api = { on: (name: string, handler: any) => handlers.set(name, handler), registerTool: vi.fn(), registerCommand: vi.fn() };
  const ctx = { cwd, mode, ui: { setStatus: vi.fn() } };
  (await load()).default(api);
  const fire = (name: string, event: any = {}, context = ctx) => handlers.get(name)?.(event, context);
  fire('session_start');
  const tool = api.registerTool.mock.calls[0]?.[0];
  return { handlers, api, ctx, fire, tool };
}
const question = () => ({ label: 'Direction', prompt: '**Which approach?**', options: [{ id: 'keep', label: 'Keep', description: 'Smallest change' }] });

async function execute(input: any, signal?: AbortSignal) {
  const { tool, ctx } = await extension();
  const update = vi.fn();
  const result = await tool.execute('call-123', input, signal, update, ctx);
  return { result, update };
}

describe('launch-only Native Pi ask scope and context', () => {
  it('claims only the exact native surface before terminal extensions load', async () => {
    const on = vi.fn();
    (await load()).default({ events: { on }, on: vi.fn() });
    const claim = on.mock.calls.find(([name]) => name === 'wmux:pane-owner')![1];
    const own = { surface: 'surf-native', claimed: false }, other = { surface: 'surf-other', claimed: false };
    claim(own); claim(other);
    expect(own.claimed).toBe(true);
    expect(other.claimed).toBe(false);
  });
  it.each(['tui', 'json', 'print'])('never registers tools or status in %s, including inherited native identity', async mode => {
    const { api, ctx, fire } = await extension(mode);
    fire('session_tree');
    expect(api.registerTool).not.toHaveBeenCalled();
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });
  it.each(['WMUX_NATIVE_PI', 'WMUX_SURFACE_ID', 'WMUX'])('is inert without native binding %s', async key => {
    vi.stubEnv(key, '');
    const { handlers, api } = await extension();
    expect(handlers.size).toBe(0);
    expect(api.registerTool).not.toHaveBeenCalled();
  });
  it('rejects a different parent surface and prevents nested/subagent tool calls', async () => {
    vi.stubEnv('WMUX_SURFACE_ID', 'surf-parent');
    expect((await extension()).handlers.size).toBe(0);
    vi.stubEnv('WMUX_SURFACE_ID', 'surf-native');
    const { tool, ctx } = await extension();
    expect(tool.exposure).toBe('model-only');
    await expect(tool.execute('call', question(), undefined, vi.fn(), { ...ctx, mode: 'print' })).rejects.toThrow('RPC');
  });
  it('uses the in-process reload only for an idle RPC command context', async () => {
    const { api, ctx } = await extension();
    const [name, command] = api.registerCommand.mock.calls[0];
    expect(name).toBe('wmux-native-reload');
    const rpc = { ...ctx, isIdle: () => true, hasPendingMessages: () => false, reload: vi.fn() };
    await expect(command.handler('', { ...rpc, mode: 'tui' })).rejects.toThrow('idle');
    await expect(command.handler('', { ...rpc, hasPendingMessages: () => true })).rejects.toThrow('idle');
    await command.handler('', rpc);
    expect(rpc.reload).toHaveBeenCalledOnce();
  });
  it('rotates UUID context on every start/tree without re-registering the tool', async () => {
    const { api, ctx, fire } = await extension();
    fire('session_tree'); fire('session_start');
    expect(api.registerTool).toHaveBeenCalledOnce();
    const calls = ctx.ui.setStatus.mock.calls;
    expect(calls.map(call => call[0])).toEqual(Array(3).fill('wmux:ask:context'));
    expect(new Set(calls.map(call => call[1])).size).toBe(3);
    for (const [, token] of calls) expect(token).toMatch(/^[a-f0-9-]{36}$/);
  });
  it('only holds successful RPC turn boundaries, with a bounded wait tied to Stop', async () => {
    const nonce = '11111111-2222-4333-8444-555555555555';
    vi.stubEnv('WMUX_NATIVE_STEER', nonce);
    const { ctx, fire } = await extension();
    let finish!: () => void;
    const input = vi.fn(() => new Promise<void>(resolve => { finish = resolve; })), stop = new AbortController();
    const active = { ...ctx, signal: stop.signal, ui: { ...ctx.ui, input, notify: vi.fn() }, hasPendingMessages: () => false };
    for (const outcome of ['aborted', 'error']) await fire('turn_end', { outcome }, active);
    const held = fire('turn_end', { outcome: 'completed' }, active);
    stop.abort(); await held; await fire('turn_end', { outcome: 'completed' }, active);
    expect(input).toHaveBeenCalledExactlyOnceWith(`wmux:steer:${nonce}`, ctx.ui.setStatus.mock.calls[0][1]);
    expect(fire('session_before_tree', {}, active)).toEqual({ cancel: true });
    finish(); await Promise.resolve();
    expect(fire('session_before_tree', {}, active)).toBeUndefined();
  });
  it('keeps already-admitted steers on their original branch even after abort', async () => {
    const { ctx, fire } = await extension();
    const token = ctx.ui.setStatus.mock.calls.at(-1)![1];
    expect(fire('input', { source: 'rpc', text: `WMUX answers ${token}\n{}` })).toBeUndefined();
    const notify = vi.fn();
    const pending = { ...ctx, ui: { ...ctx.ui, notify }, hasPendingMessages: () => true };
    expect(fire('session_before_tree', {}, pending)).toEqual({ cancel: true });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('queued messages'), 'warning');
    expect(fire('session_before_tree', {}, { ...pending, hasPendingMessages: () => false })).toBeUndefined();
  });
  it('handles only stale exact-prefix RPC answers, preserving current input unchanged', async () => {
    const { ctx, fire } = await extension();
    const old = ctx.ui.setStatus.mock.calls.at(-1)![1];
    const currentText = `WMUX answers ${old}\n{"answers":[]}`;
    expect(fire('input', { source: 'rpc', text: currentText })).toBeUndefined();
    fire('session_tree');
    expect(fire('input', { source: 'rpc', text: currentText })).toEqual({ action: 'handled' });
    expect(fire('input', { source: 'rpc', text: 'WMUX answers unknown\n{}' })).toEqual({ action: 'handled' });
    expect(fire('input', { source: 'rpc', text: 'WMUX answers missing-newline' })).toEqual({ action: 'handled' });
    for (const text of ['WMUX answers', ' WMUX answers stale\n{}', 'wmux answers stale\n{}', 'Ordinary prompt']) {
      expect(fire('input', { source: 'rpc', text })).toBeUndefined();
    }
    expect(fire('input', { source: 'interactive', text: currentText })).toBeUndefined();
    expect(fire('input', { source: 'extension', text: currentText })).toBeUndefined();
    expect(fire('input', { source: 'rpc', text: currentText }, { ...ctx, mode: 'tui' })).toBeUndefined();
  });
});

describe('nonblocking snapshots and short final results', () => {
  it('posts one update with the exact envelope; final details never persist the question', async () => {
    const input = { ...question(), multi: false };
    const { result, update } = await execute(input);
    expect(update).toHaveBeenCalledExactlyOnceWith({ content: [], details: { wmuxAsk: 1, question: input } });
    expect(result.details).toEqual({ wmuxAsk: 1 });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain('call-123');
    expect(result.content[0].text).toMatch(/posted.*unanswered.*independent work.*not assume answers or permissions.*later WMUX answers/i);
    expect(result.content[0].text).not.toContain(input.prompt);
    expect(result).not.toHaveProperty('terminate');
    expect(update.mock.calls[0][0].details.question).not.toHaveProperty('id');
  });
  it('posts optional empty descriptions without losing the question at the host', async () => {
    const input = question(); input.options[0].description = '';
    const { update } = await execute(input);
    expect(readPiQuestion('call-123', update.mock.calls[0][0].details.question)).toEqual({ id: 'call-123', ...input });
  });
  it('rejects empty or invalid previews before acknowledging a post', async () => {
    for (const content of ['', '  ', Buffer.from([255])]) {
      writeFileSync(path.join(cwd, 'empty.html'), content);
      await expect(execute({ ...question(), preview: { display: 'panel', file: 'empty.html' } })).rejects.toThrow();
    }
  });
  it('supports empty options as free text and Markdown without rewriting it', async () => {
    const input = { label: 'Notes', prompt: '# Details\n\nWhat about `x`?', options: [] };
    expect((await execute(input)).update.mock.calls[0][0].details.question).toEqual(input);
  });
  it('snapshots question and option image/HTML files, never returning them in text', async () => {
    const html = '<!doctype html><script>document.body.textContent = "inline"</script>';
    const bytes = Buffer.from([137, 80, 78, 71]);
    writeFileSync(path.join(cwd, 'visual.html'), html);
    writeFileSync(path.join(cwd, 'image.png'), bytes);
    const input = { ...question(), image: 'image.png', preview: { display: 'panel', file: 'visual.html' } };
    Object.assign(input.options[0], { image: 'image.png', preview: { display: 'inline', file: 'visual.html' } });
    const { result, update } = await execute(input);
    const snapshot = update.mock.calls[0][0].details.question;
    expect(snapshot.image).toBe('data:image/png;base64,' + bytes.toString('base64'));
    expect(snapshot.preview).toEqual({ display: 'panel', html });
    expect(snapshot.options[0].preview).toEqual({ display: 'inline', html });
    expect(snapshot.options[0].image).toBe(snapshot.image);
    writeFileSync(path.join(cwd, 'visual.html'), 'changed');
    expect(snapshot.preview.html).toBe(html);
    expect(JSON.stringify(result)).not.toMatch(/data:image|doctype|visual\.html/);
  });
  it('does not post cancelled calls or calls without an update channel', async () => {
    const { tool, ctx } = await extension(); const update = vi.fn();
    await expect(tool.execute('call', question(), AbortSignal.abort(), update, ctx)).rejects.toThrow();
    await expect(tool.execute('call', question(), undefined, undefined, ctx)).rejects.toThrow('updates');
    expect(update).not.toHaveBeenCalled();
  });
  it('does not publish an in-flight snapshot after a branch change', async () => {
    const { tool, ctx, fire } = await extension(); const update = vi.fn();
    writeFileSync(path.join(cwd, 'preview.html'), 'preview');
    const result = tool.execute('call', { ...question(), preview: { display: 'inline', file: 'preview.html' } }, undefined, update, ctx);
    fire('session_tree');
    await expect(result).rejects.toThrow('context changed');
    expect(update).not.toHaveBeenCalled();
  });
});

describe('input and attachment limits', () => {
  it.each([
    { label: 'x'.repeat(41) }, { label: 'two\nlines' }, { prompt: '' }, { prompt: 'x'.repeat(16001) },
    { options: Array.from({ length: 9 }, (_, i) => ({ id: String(i), label: 'x' })) },
    { options: [{ id: 'same', label: 'a' }, { id: 'same', label: 'b' }] },
    { options: [{ id: '../unsafe', label: 'a' }] }, { options: [{ id: 'x'.repeat(65), label: 'a' }] },
    { options: [{ id: 'x', label: 'x'.repeat(161) }] },
    { options: [{ id: 'x', label: 'x', description: 'x'.repeat(8001) }] },
    { multi: 'yes' }, { id: 'host-owned' }, { preview: { display: 'panel', html: '<b>inline</b>' } },
  ])('rejects malformed or oversized fields without posting', async overrides => {
    const { tool, ctx } = await extension(); const update = vi.fn();
    await expect(tool.execute('call', { ...question(), ...overrides }, undefined, update, ctx)).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });
  it.each(['/tmp/image.png', '../image.png', 'nested/../../image.png', 'C:\\image.png', '\\\\server\\image.png', 'image.png:secret', 'bad\0.png', 'image.svg', 'https://x/image.png'])('rejects unsafe attachment path %s', async image => {
    await expect(execute({ ...question(), image })).rejects.toThrow();
  });
  it('rejects missing files, directories, symlink escapes, and accepts contained symlinks', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'wmux-ask-outside-'));
    try {
      writeFileSync(path.join(outside, 'image.png'), 'outside');
      mkdirSync(path.join(cwd, 'directory.png'));
      await expect(execute({ ...question(), image: 'missing.png' })).rejects.toThrow();
      await expect(execute({ ...question(), image: 'directory.png' })).rejects.toThrow();
      if (process.platform !== 'win32') {
        symlinkSync(path.join(outside, 'image.png'), path.join(cwd, 'escape.png'));
        symlinkSync(outside, path.join(cwd, 'escape-dir'));
        await expect(execute({ ...question(), image: 'escape.png' })).rejects.toThrow();
        await expect(execute({ ...question(), image: 'escape-dir/image.png' })).rejects.toThrow();
        writeFileSync(path.join(cwd, 'image.png'), 'inside');
        symlinkSync('image.png', path.join(cwd, 'inside.png'));
        expect((await execute({ ...question(), image: 'inside.png' })).update).toHaveBeenCalledOnce();
      }
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
  it('bounds regular files and the serialized UTF-8 envelope, including repeated attachments', async () => {
    const html = path.join(cwd, 'preview.html'); const image = path.join(cwd, 'image.webp');
    writeFileSync(html, 'x'.repeat(512 * 1024));
    expect((await execute({ ...question(), preview: { display: 'inline', file: 'preview.html' } })).update).toHaveBeenCalledOnce();
    writeFileSync(html, 'x'.repeat(512 * 1024 + 1));
    await expect(execute({ ...question(), preview: { display: 'inline', file: 'preview.html' } })).rejects.toThrow();
    writeFileSync(image, Buffer.alloc(1024 * 1024 + 1));
    await expect(execute({ ...question(), image: 'image.webp' })).rejects.toThrow();
    writeFileSync(image, Buffer.alloc(1024 * 1024));
    expect((await execute({ ...question(), image: 'image.webp' })).update).toHaveBeenCalledOnce();
    await expect(execute({ ...question(), image: 'image.webp', options: [
      { id: 'a', label: 'A', image: 'image.webp' }, { id: 'b', label: 'B', image: 'image.webp' },
    ] })).rejects.toThrow('3 MiB');
    writeFileSync(html, '\u0001'.repeat(512 * 1024));
    await expect(execute({ ...question(), preview: { display: 'panel', file: 'preview.html' } })).rejects.toThrow('3 MiB');
  });
});

it.skipIf(!existsSync(INSTALLED_PI))('discovers the shipped schema with installed Pi in an isolated offline RPC home', async () => {
  const home = path.join(cwd, 'home'); const agentDir = path.join(home, '.pi', 'agent');
  mkdirSync(agentDir, { recursive: true });
  const fixture = path.join(cwd, 'discovery.js');
  writeFileSync(fixture, `import { wrapRegisteredTool } from '@earendil-works/pi-coding-agent';
  import { validateToolArguments } from '@earendil-works/pi-ai';
  import wmuxAsk from ${JSON.stringify(EXTENSION)};
  export default function(pi) {
    pi.registerCommand('wmux-ask-fixture', { description: 'Offline discovery fixture', handler: async (_args, ctx) => {
      // Exercise Pi's actual adapter without a provider, prompt, or model call.
      let definition; const handlers = new Map();
      wmuxAsk({on:(name, handler)=>handlers.set(name,handler),registerTool:tool=>{definition=tool;}});
      handlers.get('session_start')({}, {...ctx,ui:{setStatus(){}}});
      const wrapped = wrapRegisteredTool({definition}, {createToolContext:()=>ctx});
      const updates = [];
      const args = validateToolArguments(wrapped, {type:'toolCall',id:'fixture-call',name:'wmux_ask',arguments:{label:'Fixture',prompt:'Offline?',options:[]}});
      let rejectsInvalid = false;
      try { validateToolArguments(wrapped, {type:'toolCall',id:'invalid',name:'wmux_ask',arguments:{...args,label:'x'.repeat(41)}}); } catch { rejectsInvalid = true; }
      const result = await wrapped.execute('fixture-call', args, undefined, update=>updates.push(update));
      ctx.ui.setStatus('wmux:ask:fixture', JSON.stringify({tools:pi.getAllTools(),active:pi.getActiveTools(),rejectsInvalid,updates,result}));
    }});
  }`);
  const args = ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--extension', EXTENSION, '--extension', fixture];
  const child = spawn(INSTALLED_PI, args, { cwd, env: {
    HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PATH: path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin',
    WMUX: '1', WMUX_NATIVE_PI: 'surf-native', WMUX_SURFACE_ID: 'surf-native',
  }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  try {
    const discovery = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Pi discovery timeout: ' + stderr)), 10000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('close', code => { clearTimeout(timeout); reject(new Error(`Pi exited ${code}: ${stderr}`)); });
      let pending = '';
      child.stdout.on('data', data => {
        stdout += data; pending += data;
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          if (!line) continue;
          const record = JSON.parse(line);
          if (record.statusKey === 'wmux:ask:fixture') { clearTimeout(timeout); resolve(JSON.parse(record.statusText)); }
        }
      });
      child.stdin.write(JSON.stringify({ id: 'discover', type: 'prompt', message: '/wmux-ask-fixture' }) + '\n');
    });
    const tool = discovery.tools.find((item: any) => item.name === 'wmux_ask');
    expect(tool).toMatchObject({ name: 'wmux_ask', exposure: 'model-only', parameters: { type: 'object', required: ['label', 'prompt', 'options'] } });
    expect(tool.parameters.properties.preview.properties.file.type).toBe('string');
    expect(discovery.active).toContain('wmux_ask');
    expect(discovery.rejectsInvalid).toBe(true);
    expect(discovery.updates).toEqual([{ content: [], details: { wmuxAsk: 1, question: { label: 'Fixture', prompt: 'Offline?', options: [] } } }]);
    expect(discovery.result.details).toEqual({ wmuxAsk: 1 });
    expect(discovery.result.content[0].text).toContain('fixture-call');
    expect(stdout).toContain('wmux:ask:context');
    expect(stderr).not.toMatch(/failed to load|error loading/i);
    expect(existsSync(path.join(agentDir, 'extensions'))).toBe(false);
  } finally {
    child.stdin.end();
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 2000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      if (child.exitCode !== null) { clearTimeout(timer); resolve(); }
    });
  }
}, 15000);
