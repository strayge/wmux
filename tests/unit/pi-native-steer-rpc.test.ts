/**
 * Opt-in: WMUX_TEST_PI_CLI=<installed Pi cli.js> npx vitest run tests/unit/pi-native-steer-rpc.test.ts
 * Runs real Native Pi RPC with an isolated home and the synthetic offline model; no credentials or network model.
 */
import { expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PiJsonl, PiNativeHost } from '../../src/main/pi-native-host';
import type { PiNativeSnapshot, PiRecord } from '../../src/shared/pi-native-state';

const CLI = process.env.WMUX_TEST_PI_CLI;
const GATE = path.resolve(__dirname, '../helpers/pi-subagent-gate.mjs');
const ASK = path.resolve(__dirname, '../../resources/pi-extension/wmux-ask.js');
const owner = { windowId: 'win-steer-rpc', webContentsId: 1 };
const id = 'surf-steer-rpc';
const pause = () => new Promise(resolve => setTimeout(resolve, 20));

it.skipIf(!CLI)('steers a real final turn boundary, acknowledges an empty queue, and cancels a held boundary', async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'wmux-pi-steer-')));
  const agentDir = path.join(root, 'agent'), cwd = path.join(root, 'project'), temp = path.join(root, 'temp');
  for (const dir of [agentDir, cwd, temp]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(agentDir, 'settings.json'), '{}');
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const system = Object.fromEntries(['SystemRoot', 'windir', 'ComSpec', 'PATHEXT'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<unknown> | undefined;
  let stderr = '';
  const received: PiRecord[] = [], published: PiRecord[] = [];
  const host = new PiNativeHost({
    invocation: async () => ({
      file: process.execPath, cwd,
      args: [CLI!, '--mode', 'rpc', '--offline', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
        '--no-context-files', '--no-approve', '--session-dir', path.join(agentDir, 'sessions'), '--model', 'offline/gate',
        '--extension', GATE, '--extension', ASK],
      env: { ...system, PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        TEMP: temp, TMP: temp, TMPDIR: temp, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', JITI_FS_CACHE: 'false' },
    }),
    spawn: invocation => {
      child = spawn(invocation.file, invocation.args, {
        cwd: invocation.cwd,
        env: { ...invocation.env, WMUX: '1', WMUX_NATIVE_PI: id, WMUX_SURFACE_ID: id },
      });
      closed = new Promise(resolve => child!.once('close', resolve));
      child.stderr.on('data', data => { stderr += data; });
      const wire = new PiJsonl(record => received.push(record));
      child.stdout.on('data', data => wire.push(data));
      return child;
    },
    force: async process => { process.kill('SIGKILL'); },
    ledger: { add() {}, remove() {} },
    publish: (_owner, batch) => { published.push(...batch.events.map(item => item.event)); },
    requestMs: 15000,
  });
  const snapshot = () => host.attach(id, owner);
  async function wait(match: (snapshot: PiNativeSnapshot) => boolean, what: string): Promise<PiNativeSnapshot> {
    const deadline = Date.now() + 15000;
    for (;;) {
      const current = snapshot();
      if (match(current)) return current;
      if (Date.now() > deadline || child?.exitCode !== null) {
        throw new Error(`No ${what}; phase ${current.phase}; ${current.error ?? ''}\n${stderr}\n${JSON.stringify(received.slice(-4)).slice(0, 4000)}`);
      }
      await pause();
    }
  }
  const context = (s: PiNativeSnapshot) => ({ generation: s.generation, conversation: s.projection.conversation ?? s.generation, turnId: s.projection.steerRun });
  const userTexts = (s: PiNativeSnapshot) => s.projection.entries.filter(e => e.message.role === 'user').map(({ message }) =>
    typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n'));
  try {
    const target = process.platform === 'win32' ? { host: 'windows' as const, cwd } : { host: 'darwin' as const, cwd };
    expect((await host.start(id, owner, target, async () => {})).phase).toBe('live');
    await wait(s => s.projection.steerByTurn === true, 'launch-local steering extension');
    expect(await host.prompt(id, owner, 'start')).toBe('started');
    const first = await wait(s => typeof s.projection.steerBoundary === 'string', 'first final turn boundary');
    const token = first.projection.steerBoundary!;
    expect(first.projection.busy).toBe(true);
    expect(first.projection.entries.filter(e => e.message.role === 'assistant').at(-1)?.message.stopReason).toBe('stop');

    const message = 'continue from the final boundary';
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const result = await host.steerTurn(id, owner, context(first), token, { text: message, images: [image] }, () => {});
    expect(result).toEqual({ written: true });
    expect(result.next).toBeUndefined();
    const second = await wait(s => typeof s.projection.steerBoundary === 'string' && s.projection.steerBoundary !== token, 'steered model turn');
    expect(userTexts(second)).toEqual(['start', message]);
    expect(second.projection.entries.findLast(e => e.message.role === 'user')?.message.content).toContainEqual(expect.objectContaining({ type: 'image' }));
    // Two completed model turns, rather than a queued user echo, prove the steer reached the next request.
    expect(received.filter(e => e.type === 'message_end' && (e.message as { role?: string })?.role === 'assistant')).toHaveLength(2);
    expect(second.projection.entries.filter(e => e.message.role === 'assistant' && e.complete)).toHaveLength(2);
    await host.steerTurn(id, owner, context(second), second.projection.steerBoundary!, undefined, () => {});
    await wait(s => !s.projection.busy && !s.projection.steerBoundary && published.some(e => e.type === 'agent_settled'), 'empty acknowledgement settlement');

    expect(await host.prompt(id, owner, 'stop at the next boundary')).toBe('started');
    const stopped = await wait(s => typeof s.projection.steerBoundary === 'string', 'boundary to cancel');
    await host.abort(id, owner);
    await wait(s => !s.projection.busy && !s.projection.steerBoundary, 'Stop settlement');
    let lateWrites = 0;
    const late = await host.steerTurn(id, owner, context(stopped), stopped.projection.steerBoundary!, { text: 'must not arrive' }, () => { lateWrites++; })
      .catch(() => ({ written: false }));
    expect(late.written).toBe(false);
    expect(lateWrites).toBe(0);
    expect(userTexts(snapshot())).not.toContain('must not arrive');
    expect(snapshot().projection.dialogs).toEqual([]);
    expect(published.filter(e => e.type === 'extension_ui_request' && ['input', 'select', 'confirm', 'editor'].includes(String(e.method)))).toEqual([]);
  } finally {
    await host.stopAll();
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60000);
