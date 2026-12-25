import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const PLUGIN_ROOT = path.resolve(__dirname, '../../resources/wmux-claude-status');
const HOOK_SCRIPT = path.resolve(PLUGIN_ROOT, '../cli/wmux-hook.js');
const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks/hooks.json'), 'utf8')) as {
  hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; args: string[] }[] }[]>;
};
const TOOLS = ['Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'Agent', 'WebSearch', 'WebFetch', 'Skill'];
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'SubagentStart', 'SubagentStop', 'Stop', 'SessionEnd'];
type Frame = { method: string; token: string; params: Record<string, unknown> };

function capture(frames: Frame[]): net.Server {
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString();
      const end = data.indexOf('\n');
      if (end === -1) return;
      frames.push(JSON.parse(data.slice(0, end)));
      socket.end('{"id":1,"result":{}}\n');
    });
  });
  return server;
}

function listen(server: net.Server, endpoint: string | number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    if (typeof endpoint === 'string') server.listen(endpoint, resolve);
    else server.listen(endpoint, '127.0.0.1', resolve);
  });
}

function pluginArgs(event: string, tool?: string): string[] {
  const entry = hooks[event].find((item) => !tool || item.matcher === `^${tool}$`)!;
  return entry.hooks[0].args.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN_ROOT));
}

describe('Claude pane-scoped status hooks', () => {
  let home: string;
  let local: net.Server;
  let remote: net.Server;
  let localFrames: Frame[];
  let remoteFrames: Frame[];
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-'));
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\wmux-test-${path.basename(home)}` : path.join(home, 's');
    localFrames = [];
    remoteFrames = [];
    local = capture(localFrames);
    remote = capture(remoteFrames);
    await listen(local, pipe);
    await listen(remote, 0);
    const address = remote.address() as net.AddressInfo;
    env = {
      HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home,
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      WMUX_INSTANCE: path.basename(home),
      WMUX: '1', WMUX_SURFACE_ID: 'scoped-pane', WMUX_PIPE: pipe, WMUX_PIPE_TOKEN: 'local-token',
      WMUX_REMOTE: `127.0.0.1:${address.port}`, WMUX_REMOTE_TOKEN: 'remote-token',
    };
  });

  afterEach(async () => {
    await Promise.all([local, remote].filter(Boolean).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function run(event: string, payload: unknown, tool?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, pluginArgs(event, tool), { env, cwd: home, timeout: 5000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(payload));
    });
  }

  it('registers the status events and tools using the shipped sibling helper in pane mode', () => {
    expect(Object.keys(hooks).sort()).toEqual([...EVENTS].sort());
    expect(hooks.PostToolUse.map((entry) => entry.matcher)).toEqual(TOOLS.map((tool) => `^${tool}$`));
    expect(fs.existsSync(HOOK_SCRIPT)).toBe(true);
    for (const [event, entries] of Object.entries(hooks)) {
      if (event !== 'PostToolUse') {
        expect(entries).toHaveLength(1);
        expect(entries[0].matcher).toBeUndefined();
      }
      for (const entry of entries) {
        expect(entry.hooks).toHaveLength(1);
        const hook = entry.hooks[0];
        expect(hook.type).toBe('command');
        expect(hook.command).toBe('node');
        const tool = TOOLS.find((name) => entry.matcher === `^${name}$`);
        expect(hook.args.slice(1)).toEqual(event === 'PostToolUse' ? [tool, '--wmux-pane'] : ['--event', event, '--wmux-pane']);
        expect(path.resolve(hook.args[0].replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN_ROOT))).toBe(HOOK_SCRIPT);
      }
    }
  });

  it('keeps every scoped event local and drops content while retaining status and session reports', async () => {
    for (const event of EVENTS) {
      await run(event, {
        session_id: 'session-local', source: 'startup', tool_name: 'Bash', tool_use_id: 'toolu_local',
        prompt: 'PRIVATE_PROMPT', message: 'PRIVATE_MESSAGE', notification_type: 'permission_prompt',
        tool_input: { file_path: '/PRIVATE_FILE', command: 'PRIVATE_COMMAND', description: 'PRIVATE_TASK' },
        tool_response: { backgroundTaskId: 'task-local' },
      }, event === 'PostToolUse' ? 'Bash' : undefined);
      const frame = localFrames.at(-1)!;
      expect(frame).toMatchObject({ method: 'hook.event', token: 'local-token', params: {
        surfaceId: 'scoped-pane', sessionId: 'session-local', tool: 'Bash', toolUseId: 'toolu_local', at: expect.any(Number),
      } });
      expect(frame.params.event).toBe(event === 'PostToolUse' ? undefined : event);
      for (const field of ['prompt', 'message', 'file', 'bgTaskDetail']) expect(frame.params).not.toHaveProperty(field);
      expect(JSON.stringify(frame)).not.toContain('PRIVATE_');
      if (event === 'PostToolUse') expect(frame.params.bgTask).toBe('task-local');
      if (event === 'Notification') expect(frame.params.notificationType).toBe('permission_prompt');
      if (event === 'SessionStart') expect(frame.params.freshSession).toBe('1');
    }
    expect(localFrames).toHaveLength(EVENTS.length);
    expect(remoteFrames).toEqual([]);
  });

  it.each(['WMUX', 'WMUX_SURFACE_ID', 'WMUX_PIPE', 'WMUX_PIPE_TOKEN', 'foreign WMUX'])('does not report without pane identity: %s', async (missing) => {
    if (missing === 'foreign WMUX') env.WMUX = '0';
    else delete env[missing];
    await run('SessionStart', { session_id: 'must-not-report' });
    expect(localFrames).toEqual([]);
    expect(remoteFrames).toEqual([]);
  });
});
