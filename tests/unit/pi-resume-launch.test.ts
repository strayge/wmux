import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import * as nodePty from 'node-pty';
import { PtyManager, resetShellPathCache, shellProbe } from '../../src/main/pty-manager';
import { pruneDeadPiSessions } from '../../src/main/pi-resume';
import { deliverStartupCommandsWhenReady } from '../../src/main/startup-commands';
import { forceResumeOnSpawn, resetResumedSurfaces, withAgentResume } from '../../src/renderer/hooks/claude-resume-command';
import type { SurfaceId } from '../../src/shared/types';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../src/main/node-runtime', () => ({ getNodeRuntime: () => ({ path: process.execPath, electron: false }) }));
vi.mock('../../src/main/startup-commands', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/startup-commands')>(),
  deliverStartupCommandsWhenReady: vi.fn(() => () => {}),
}));

const ID = 'surf-pi-launch' as SurfaceId;

describe.runIf(process.platform === 'darwin')('Mac Pi restore at the actual PTY creation boundary', () => {
  let dir: string;
  let file: string;
  let manager: PtyManager;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pi-launch-'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('SHELL', '/bin/zsh');
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    fs.mkdirSync(path.join(dir, 'sessions'));
    file = path.join(dir, 'sessions', "it's $HOME.jsonl");
    fs.writeFileSync(file, '{"type":"session"}\n');
    resetResumedSurfaces();
    resetShellPathCache();
    vi.mocked(nodePty.spawn).mockReturnValue(Object.assign(new EventEmitter(), {
      pid: 0, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(),
    }) as unknown as nodePty.IPty);
    vi.spyOn(shellProbe, 'onPath').mockImplementation(name => name === 'fish' ? '/fixture/fish' : undefined);
    manager = new PtyManager();
  });
  afterEach(() => {
    manager.killAll();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetShellPathCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function payload(handle = file, enabled = true, base = ['pi --continue'], shell = '/bin/zsh') {
    let attempted: string | undefined;
    const startupCommands = withAgentResume({ base,
      surface: { id: ID, type: 'terminal', piSessionFile: handle },
      preferences: { restorePiSessions: enabled }, shell, platform: 'darwin',
      onPiResumeAttempt: value => { attempted = value; },
    });
    return { shell, cwd: dir, env: {}, surfaceId: ID,
      startupCommands: attempted !== undefined && startupCommands === base ? undefined : startupCommands,
      piSessionFile: attempted,
    };
  }

  function refused(options: ReturnType<typeof payload>) {
    expect(() => manager.create(options)).toThrow('Cannot restore the saved Pi session.');
    expect(nodePty.spawn).not.toHaveBeenCalled();
    expect(deliverStartupCommandsWhenReady).not.toHaveBeenCalled();
  }

  it('refuses a session deleted after pruning instead of running base pi --continue', () => {
    const tree = { type: 'leaf', surfaces: [{ type: 'terminal', id: ID, piSessionFile: file }] };
    expect(pruneDeadPiSessions(tree).dropped).toBe(0);
    const options = payload();
    fs.unlinkSync(file);
    refused(options);
  });

  it.each(['', 'relative.jsonl', '/missing/session.jsonl', '/bad\n/session.jsonl'])('retains failed intent for %j even when renderer merging fails', handle => {
    refused(payload(handle));
  });

  it('retains failed forced-reopen intent when the preference is off', () => {
    forceResumeOnSpawn(ID);
    const options = payload('relative.jsonl', false);
    expect(options.piSessionFile).toBe('relative.jsonl');
    refused(options);
  });

  it('refuses a valid-looking file if the command is empty, unmerged, or uses the wrong shell', () => {
    const options = payload();
    refused({ ...options, startupCommands: [] });
    refused({ ...options, startupCommands: ['pi --continue'] });
    resetResumedSurfaces();
    refused(payload(file, true, ['pi --continue'], 'pwsh.exe'));
  });

  it('refuses base startup after the renderer has already spent this surface resume', () => {
    payload();
    const options = payload();
    expect(options.startupCommands).toBeUndefined();
    refused(options);
  });

  it('checks the actual default shell, not just an empty requested shell', () => {
    vi.stubEnv('SHELL', '/bin/echo');
    refused(payload(file, true, ['pi --continue'], ''));
  });

  it.each(['/bin/zsh', 'fish', ''])('accepts the exact quoted session with native shell %s', shell => {
    const options = payload(file, true, ['echo setup', 'pi --model m --continue'], shell);
    manager.create(options);
    expect(nodePty.spawn).toHaveBeenCalledOnce();
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledWith(expect.anything(), [
      'echo setup', `pi --model m --session '${file.replace(/'/g, "'\\''")}'`,
    ]);
  });

  it.each([
    [false, ['pi --continue']],
    [true, ['claude --continue']],
    [true, ['pi --no-session']],
  ] as const)('leaves explicit alternative startup intent alone (enabled=%s, base=%s)', (enabled, base) => {
    const options = payload('relative.jsonl', enabled, [...base]);
    expect(options.piSessionFile).toBeUndefined();
    manager.create(options);
    expect(nodePty.spawn).toHaveBeenCalledOnce();
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledWith(expect.anything(), [...base]);
  });
});
