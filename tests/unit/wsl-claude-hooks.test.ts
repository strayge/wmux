import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { applyWmuxHooks } from '../../src/main/claude-context';
import {
  applyWslClaudeHooks,
  decodeWslOutput,
  isInsideDistro,
  isSkippedDistro,
  parseWslDistroList,
  removeWslClaudeHooks,
  WSL_HOOK_HELPER,
  wslHookCommand,
} from '../../src/main/wsl-claude-hooks';

const ROOT = path.join(__dirname, '..', '..');
const ALL_EVENTS = [
  'PostToolUse', 'Notification', 'Stop', 'SubagentStop', 'SubagentStart',
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd',
];
const commandsOf = (settings: any): string[] =>
  Object.values(settings.hooks ?? {}).flatMap((entries: any) =>
    entries.flatMap((e: any) => (e.hooks ?? []).map((h: any) => h.command as string)));

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wsl-hooks-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('the hook commands written into a distro', () => {
  it('cover every event the Windows hooks cover, with the same entries', () => {
    const wsl = applyWslClaudeHooks({});
    const win = applyWmuxHooks({}, '/res/cli/wmux-hook.js');
    expect(Object.keys(wsl.hooks).sort()).toEqual(ALL_EVENTS.sort());
    for (const event of ALL_EVENTS) {
      // Same matchers and async flags; only the command spelling differs.
      const shape = (entries: any[]) => entries.map((e) => ({ matcher: e.matcher, async: e.hooks[0].async }));
      expect(shape(wsl.hooks[event]), event).toEqual(shape(win.hooks[event]));
    }
  });

  it('start the helper only inside a wmux WSL pane, and name no install path', () => {
    expect(wslHookCommand('--event Stop')).toBe(
      '[ ! -f "${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh" ] || sh "${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh" --event Stop',
    );
    for (const cmd of commandsOf(applyWslClaudeHooks({}))) {
      expect(cmd).toContain('wmux-hook'); // the marker removal matches
      expect(cmd).not.toMatch(/[A-Za-z]:[\\/]|\/mnt\//);
    }
  });

  it('are idempotent and keep the user\'s own hooks and keys', () => {
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'audit.sh' }] };
    const settings = { model: 'opus', hooks: { PostToolUse: [mine] } };
    const once = applyWslClaudeHooks(settings);
    expect(applyWslClaudeHooks(once)).toEqual(once);
    expect(once.model).toBe('opus');
    expect(once.hooks.PostToolUse[0]).toEqual(mine);
    expect(removeWslClaudeHooks(once)).toEqual(settings);
  });

  it('removal leaves nothing behind in a file that had no hooks', () => {
    expect(removeWslClaudeHooks(applyWslClaudeHooks({ theme: 'dark' }))).toEqual({ theme: 'dark' });
  });
});

describe('the helper the hooks run', () => {
  it('ships in both shell-integration copies, LF-only', () => {
    for (const dir of ['src', 'resources']) {
      const file = path.join(ROOT, dir, 'shell-integration', WSL_HOOK_HELPER);
      expect(fs.readFileSync(file, 'utf8')).not.toContain('\r');
    }
  });
});

describe('wsl.exe output', () => {
  it('reads the UTF-16LE list wsl.exe prints, and the UTF-8 one under WSL_UTF8', () => {
    expect(parseWslDistroList(Buffer.from('Ubuntu\r\ndocker-desktop\r\n', 'utf16le'))).toEqual(['Ubuntu', 'docker-desktop']);
    expect(parseWslDistroList(Buffer.from('\uFEFFDebian\n', 'utf8'))).toEqual(['Debian']);
    expect(parseWslDistroList(Buffer.alloc(0))).toEqual([]);
    expect(decodeWslOutput(Buffer.from('/home/me/.claude/settings.json\n'))).toBe('/home/me/.claude/settings.json\n');
  });

  it('skips Docker Desktop\'s own distros only', () => {
    expect(isSkippedDistro('docker-desktop')).toBe(true);
    expect(isSkippedDistro('docker-desktop-data')).toBe(true);
    expect(isSkippedDistro('Ubuntu')).toBe(false);
    expect(isSkippedDistro('my-docker-desktop-clone')).toBe(false);
  });

  it('takes a settings path only inside the distro it came from', () => {
    expect(isInsideDistro('\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\settings.json', 'Ubuntu')).toBe(true);
    expect(isInsideDistro('\\\\wsl$\\ubuntu\\home\\me\\.claude\\settings.json', 'Ubuntu')).toBe(true);
    // A symlink out to the Windows ~/.claude: ensureClaudeHooks owns that file.
    expect(isInsideDistro('C:\\Users\\me\\.claude\\settings.json', 'Ubuntu')).toBe(false);
    expect(isInsideDistro('\\\\wsl.localhost\\Debian\\home\\me\\.claude\\settings.json', 'Ubuntu')).toBe(false);
    expect(isInsideDistro('\\\\wsl.localhost\\Ubuntu-22.04\\x', 'Ubuntu')).toBe(false);
  });
});

/**
 * End to end, minus WSL itself: the exact command written into settings.json,
 * run by a POSIX shell with the environment a wmux WSL pane has, reaches a pipe
 * through the real compiled wmux-hook.js. `wslpath` is the one stand-in.
 */
const GIT_BASH = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
const hasGitBash = process.platform === 'win32' && fs.existsSync(GIT_BASH);
const fwd = (p: string) => p.replace(/\\/g, '/');

function exitCodeOf(err: (Error & { code?: unknown }) | null): number {
  if (!err) return 0;
  return typeof err.code === 'number' ? err.code : 1;
}

function runHookCommand(command: string, env: Record<string, string>, stdin: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(GIT_BASH, ['-c', command], { env, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: exitCodeOf(err), out: `${stdout}${stderr}` });
    });
    child.stdin?.end(stdin);
  });
}

describe.skipIf(!hasGitBash)('a hook fired by Claude Code in a WSL pane', () => {
  const SESSION = '3f0a9c1e-5b7d-4e2a-9c3f-1a2b3c4d5e6f';
  let bin: string;

  beforeEach(() => {
    bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    // WSL's wslpath -w, played by Git's cygpath.
    fs.writeFileSync(path.join(bin, 'wslpath'), '#!/bin/sh\n[ "$1" = -w ] && cygpath -w "$2"\n');
  });

  function paneEnv(extra: Record<string, string>): Record<string, string> {
    const env = { ...(process.env as Record<string, string>) };
    for (const k of Object.keys(env)) if (k.startsWith('WMUX') || k === 'GROK_HOOK_EVENT') delete env[k];
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ''}`;
    return { ...env, ...extra };
  }

  it('reports to the pipe, with the session id, through the Windows hook script', async () => {
    const pipe = `\\\\.\\pipe\\wmux-wsl-hook-${process.pid}`;
    let deliver: (line: string) => void = () => {};
    const received = new Promise<string>((r) => { deliver = r; });
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\n')) { deliver(buf.trim()); socket.end(); }
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((r) => server.listen(pipe, r));
    try {
      const cmd = commandsOf(applyWslClaudeHooks({})).find((c) => c.endsWith('--event SessionStart')) as string;
      const { code } = await runHookCommand(cmd, paneEnv({
        WMUX: '1', WMUX_SURFACE_ID: 'surf-wsl', WMUX_PIPE: pipe, WMUX_PIPE_TOKEN: 'tok',
        WMUX_BASH_SCRIPT: fwd(path.join(ROOT, 'src', 'shell-integration', 'wmux-bash-integration.sh')),
        WMUX_CLI: fwd(path.join(ROOT, 'resources', 'cli', 'wmux.js')),
        WMUX_WSL_NODE: fwd(process.execPath),
      }), JSON.stringify({ session_id: SESSION, hook_event_name: 'SessionStart', source: 'startup' }));
      expect(code).toBe(0);
      const line = await Promise.race([received, new Promise<string>((r) => setTimeout(() => r(''), 15_000))]);
      expect(line).toContain('surf-wsl');
      expect(line).toContain(SESSION);
      expect(line).toContain('SessionStart');
      // Marked as a WSL session, so the startup prune does not judge it by the
      // Windows transcripts (#428).
      expect(JSON.parse(line).params.host).toBe('wsl');
    } finally {
      server.close();
    }
  }, 30_000);

  it('ends at once, successfully, outside a wmux pane', async () => {
    const cmd = wslHookCommand('--event Stop');
    const { code, out } = await runHookCommand(cmd, paneEnv({}), '{}');
    expect(code).toBe(0);
    expect(out).toBe('');
  }, 30_000);

  it('runs wmux\'s own binary as node only with ELECTRON_RUN_AS_NODE carried across interop', async () => {
    // A stand-in runtime that prints what it was given.
    const runtime = path.join(bin, 'runtime');
    fs.writeFileSync(runtime, '#!/bin/sh\nprintf "%s|%s|%s" "$ELECTRON_RUN_AS_NODE" "$WSLENV" "$*"\n');
    fs.chmodSync(runtime, 0o700);
    const base = {
      WMUX_BASH_SCRIPT: fwd(path.join(ROOT, 'src', 'shell-integration', 'wmux-bash-integration.sh')),
      WMUX_CLI: fwd(path.join(ROOT, 'resources', 'cli', 'wmux.js')),
      WMUX_WSL_NODE: fwd(runtime),
      WSLENV: 'WMUX',
    };
    const hookJs = path.join(ROOT, 'resources', 'cli', 'wmux-hook.js');

    const electron = await runHookCommand(wslHookCommand('Bash'), paneEnv({ ...base, WMUX_NODE_ELECTRON: '1' }), '{}');
    expect(electron.out).toBe(`1|WMUX:ELECTRON_RUN_AS_NODE|${hookJs} Bash --host wsl`);

    const node = await runHookCommand(wslHookCommand('Bash'), paneEnv(base), '{}');
    expect(node.out).toBe(`|WMUX|${hookJs} Bash --host wsl`);
  }, 30_000);

  it('succeeds in a pane opened by a wmux without the helper, rather than exiting 2 (block)', async () => {
    const older = path.join(tmp, 'old-wmux', 'shell-integration');
    fs.mkdirSync(older, { recursive: true });
    const { code, out } = await runHookCommand(wslHookCommand('--event PreToolUse'), paneEnv({
      WMUX_BASH_SCRIPT: fwd(path.join(older, 'wmux-bash-integration.sh')),
    }), '{}');
    expect(code).toBe(0);
    expect(out).toBe('');
  }, 30_000);

  it('succeeds whatever the runtime exits with, so a hook never blocks a tool or a stop', async () => {
    // What dash and busybox do with a Windows binary when interop is off: retry
    // it as a script, fail to parse it, exit 2. Any runtime failure stands in.
    const runtime = path.join(bin, 'runtime');
    fs.writeFileSync(runtime, '#!/bin/sh\necho reported\nexit 2\n');
    fs.chmodSync(runtime, 0o700);
    const env = paneEnv({
      WMUX_BASH_SCRIPT: fwd(path.join(ROOT, 'src', 'shell-integration', 'wmux-bash-integration.sh')),
      WMUX_CLI: fwd(path.join(ROOT, 'resources', 'cli', 'wmux.js')),
      WMUX_WSL_NODE: fwd(runtime),
    });
    for (const args of ['--event PreToolUse', '--event Stop', '--event UserPromptSubmit']) {
      const { code, out } = await runHookCommand(wslHookCommand(args), env, '{}');
      expect(code).toBe(0);
      // The runtime still ran, and its output still reaches Claude Code.
      expect(out).toBe('reported\n');
    }
  }, 30_000);

  it('stays silent when the pane has no Windows runtime', async () => {
    const { code, out } = await runHookCommand(wslHookCommand('--event Stop'), paneEnv({
      WMUX_BASH_SCRIPT: fwd(path.join(ROOT, 'src', 'shell-integration', 'wmux-bash-integration.sh')),
      WMUX_CLI: fwd(path.join(ROOT, 'resources', 'cli', 'wmux.js')),
    }), '{}');
    expect(code).toBe(0);
    expect(out).toBe('');
  }, 30_000);
});
