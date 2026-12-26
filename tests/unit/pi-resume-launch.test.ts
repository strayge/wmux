import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import * as nodePty from 'node-pty';
import { PtyManager, resetShellPathCache, shellEnv, shellProbe } from '../../src/main/pty-manager';
import { legacyPiCommand } from './helpers/legacy-pi-command';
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

describe.runIf(process.platform === 'win32')('Terminal Pi follows the shell actually spawned', () => {
  const linuxFile = "/home/me/it's mine.jsonl";
  const windowsFile = 'C:\\pi\\sessions\\mine.jsonl';
  let manager: PtyManager;
  beforeEach(() => {
    vi.stubEnv('PI_CODING_AGENT_DIR', 'C:\\pi');
    resetResumedSurfaces();
    resetShellPathCache();
    vi.spyOn(shellEnv, 'hasWsl').mockReturnValue(true);
    vi.spyOn(shellProbe, 'onPath').mockImplementation(name => name);
    vi.mocked(nodePty.spawn).mockReturnValue(Object.assign(new EventEmitter(), {
      pid: 0, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(),
    }) as unknown as nodePty.IPty);
    manager = new PtyManager();
  });
  afterEach(() => {
    manager.killAll();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetShellPathCache();
  });

  it.each(['pwsh.exe -NoLogo', 'cmd.exe /d'])('substitutes WSL before formatting the %s launch', shell => {
    const base = ['echo setup', legacyPiCommand('', shell)];
    const options = { shell, cwd: '/home/me', env: {}, surfaceId: ID, startupCommands: base };
    expect(manager.create(options).startupCommandsConsumed).toBe(true);
    expect(manager.create(options).reused).toBe(true);
    expect(nodePty.spawn).toHaveBeenCalledWith('wsl.exe', ['--cd', '/home/me'], expect.anything());
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledExactlyOnceWith(expect.anything(), ['echo setup', 'pi']);
    expect(base[1]).toBe(legacyPiCommand('', shell));
  });

  it('passes the raw session once and quotes it only after WSL substitution', () => {
    const base = ['echo setup', legacyPiCommand('', 'pwsh')];
    const onPiResumeAttempt = vi.fn();
    const input = { base, surface: { id: ID, type: 'terminal' as const, piSessionFile: linuxFile },
      preferences: { restorePiSessions: true }, shell: 'pwsh.exe', platform: 'win32', onPiResumeAttempt };
    expect(withAgentResume(input)).toBe(base);
    expect(withAgentResume(input)).toEqual([]);
    expect(onPiResumeAttempt).toHaveBeenCalledExactlyOnceWith(linuxFile);
    manager.create({ shell: input.shell, cwd: '/home/me', env: {}, startupCommands: base, piSessionFile: linuxFile });
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledWith(expect.anything(), [
      'echo setup', "pi --session '/home/me/it'\\''s mine.jsonl'",
    ]);
  });

  it('preserves custom flags and merges the session into the user launcher', () => {
    manager.create({ shell: 'cmd.exe', cwd: '/work', env: {}, startupCommands: ['pi --model local -c'], piSessionFile: '/tmp/test.jsonl' });
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledWith(expect.anything(), ["pi --model local --session '/tmp/test.jsonl'"]);
  });

  it.each([['wsl.exe', windowsFile], ['cmd.exe', linuxFile], ['cmd.exe', 'C:\\pi\\sessions\\%bad%.jsonl']])(
    'opens a usable %s shell without starting a different session', (shell, piSessionFile) => {
      const surface = { id: ID, type: 'terminal' as const, piSessionFile };
      const onPiResumeAttempt = vi.fn();
      const input = { base: ['pi -c'], surface, preferences: { restorePiSessions: true }, shell, platform: 'win32', onPiResumeAttempt };
      const startupCommands = withAgentResume(input);
      const result = manager.create({ shell, cwd: '', env: {}, startupCommands, piSessionFile });
      expect(result).toMatchObject({ piResumeSkipped: true, startupCommandsConsumed: true });
      expect(nodePty.spawn).toHaveBeenCalledOnce();
      expect(deliverStartupCommandsWhenReady).not.toHaveBeenCalled();
      expect(surface.piSessionFile).toBe(piSessionFile);
      expect(withAgentResume(input)).toEqual([]);
      expect(onPiResumeAttempt).toHaveBeenCalledOnce();
    });

  it('migrates a saved generated session without requiring automatic restore', () => {
    const command = legacyPiCommand("--session '/home/me/it'\\''s mine.jsonl'", 'sh');
    manager.create({ shell: 'cmd.exe', cwd: '/home/me', env: {}, startupCommands: [command] });
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledWith(expect.anything(), ["pi --session '/home/me/it'\\''s mine.jsonl'"]);
  });

  it('suppresses all startup when a saved generated session cannot be quoted safely', () => {
    const command = legacyPiCommand("--session 'C:\\pi\\sessions\\!VAR!.jsonl'", 'pwsh');
    expect(manager.create({ shell: 'cmd.exe', env: {}, startupCommands: ['echo setup', command] })).toMatchObject({ piResumeSkipped: true });
    expect(deliverStartupCommandsWhenReady).not.toHaveBeenCalled();
  });

  it('scrubs process and pane integration/native ownership but advertises Kitty to WSL', () => {
    vi.stubEnv('WMUX_PI_OWNER', 'inherited-owner');
    vi.stubEnv('WMUX_NATIVE_PI', 'inherited-native');
    vi.stubEnv('WMUX_PI_EXTENSION', 'inherited-extension');
    manager.create({ shell: 'wsl.exe', env: { WMUX_PI_STATUS: '1', WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_REFERENCE: 'old-reference',
      WSLENV: 'LANG/u:WMUX_NATIVE_PI/u:WMUX_PI_OWNER/u:WMUX_PI_EXTENSION/up' } });
    const env = vi.mocked(nodePty.spawn).mock.calls[0][2]!.env!;
    for (const key of ['WMUX_PI_OWNER', 'WMUX_NATIVE_PI', 'WMUX_PI_EXTENSION', 'WMUX_PI_STATUS', 'WMUX_PI_INSTRUCTIONS', 'WMUX_PI_REFERENCE']) {
      expect(env).not.toHaveProperty(key);
      expect(env.WSLENV).not.toContain(key);
    }
    expect(env.WMUX_PI_IMAGE_PROTOCOL).toBe('kitty');
    expect(env.WSLENV.split(':')).toContain('WMUX_PI_IMAGE_PROTOCOL/u');
  });

  it('does not advertise Kitty when ConPTY falls back to the inbox implementation', () => {
    vi.mocked(nodePty.spawn).mockImplementationOnce(() => { throw new Error('bundled ConPTY unavailable'); });
    manager.create({ shell: 'cmd.exe', env: {} });
    expect(nodePty.spawn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(nodePty.spawn).mock.calls[1][2]!.env).not.toHaveProperty('WMUX_PI_IMAGE_PROTOCOL');
  });

  it('uses POSIX quoting with a Windows session in Git Bash', () => {
    vi.spyOn(shellProbe, 'onPath').mockReturnValue('C:\\Git\\bin\\bash.exe');
    manager.create({ shell: 'bash.exe', cwd: '', env: {}, startupCommands: [legacyPiCommand('', 'cmd')], piSessionFile: windowsFile });
    expect(deliverStartupCommandsWhenReady).toHaveBeenCalledWith(expect.anything(), [`pi --session '${windowsFile}'`]);
  });
});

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
