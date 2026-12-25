import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as nodePty from 'node-pty';
import { EventEmitter } from 'events';
import { create as createStore } from 'zustand';
import { PtyManager, buildShellArgs, parseShellSpec, resetShellPathCache, shellEnv, shellProbe } from '../../src/main/pty-manager';
import { createWorkspaceSlice, type WorkspaceSlice } from '../../src/renderer/store/workspace-slice';
import { createSurfaceSlice, type SurfaceSlice } from '../../src/renderer/store/surface-slice';
import { createLeaf, findLeaf, freezeSurfaceCwds } from '../../src/renderer/store/split-utils';
import { workspaceFallbackCwd } from '../../src/shared/paths';
import { parseWslUnc } from '../../src/shared/wsl-distro';
import { parseWslUnc as gitParseWslUnc } from '../../src/main/git-view';

const UNC = '\\\\wsl.localhost\\Debian-work\\home\\me\\project';
const HOME = 'C:\\Users\\wmux-test';

function makeStore() {
  return createStore<WorkspaceSlice & SurfaceSlice>()((...args) => ({
    ...createWorkspaceSlice(...args), ...createSurfaceSlice(...args),
  }));
}

function fakePty() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid: 0, write: vi.fn(), kill: vi.fn(),
    onData: (callback: (data: string) => void) => emitter.on('data', callback),
    onExit: (callback: (data: { exitCode: number }) => void) => emitter.on('exit', callback),
  });
}

describe('WSL UNC workspace launch', () => {
  const managers: PtyManager[] = [];
  let spawn: ReturnType<typeof vi.spyOn<typeof nodePty, 'spawn'>>;

  function create(shell = 'wsl.exe', cwd = UNC) {
    const manager = new PtyManager();
    managers.push(manager);
    return { manager, result: manager.create({ shell, cwd, env: {} }) };
  }

  beforeEach(() => {
    spawn = vi.spyOn(nodePty, 'spawn').mockImplementation(() => fakePty() as unknown as nodePty.IPty);
    vi.spyOn(shellEnv, 'isWindows').mockReturnValue(true);
    vi.spyOn(shellProbe, 'onPath').mockImplementation(name => ['wsl.exe', 'cmd.exe', 'ssh'].includes(name) ? name : undefined);
    resetShellPathCache();
  });

  afterEach(() => {
    for (const manager of managers) manager.killAll();
    managers.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetShellPathCache();
  });

  it('shares the pure parser with git without changing existing imports', () => {
    expect(gitParseWslUnc).toBe(parseWslUnc);
  });

  it.each([
    ['\\\\wsl.localhost\\Debian-work\\home\\me\\project', '/home/me/project'],
    ['\\\\wsl$\\Debian-work\\srv\\my project\\%PROJECT%  ', '/srv/my project/%PROJECT%  '],
    ['//wsl.localhost/Debian-work/srv/my project', '/srv/my project'],
    ['\\\\wsl$\\Debian-work', '/'],
    ['\\\\wsl.localhost\\Debian-work\\', '/'],
  ])('pins the UNC distro and literal POSIX cwd: %s', (cwd, posix) => {
    vi.stubEnv('PROJECT', 'wrong-directory');
    const fallback = workspaceFallbackCwd('wsl.exe', { cwd, posixCwd: '/stale' });
    expect(fallback).toBe(cwd);
    const { result } = create('wsl.exe', fallback);
    expect(spawn).toHaveBeenCalledWith('wsl.exe', ['-d', 'Debian-work', '--cd', posix], expect.any(Object));
    expect(result.launchShell).toBe('wsl.exe -d Debian-work');
  });

  it('never stats or expands a WSL share as a Windows spawn directory', () => {
    vi.stubEnv('USERPROFILE', HOME);
    vi.stubEnv('PROJECT', 'wrong');
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('share must not be opened'); });
    create('wsl.exe', '\\\\wsl$\\Debian-work\\srv\\%PROJECT%  ');
    expect(stat).not.toHaveBeenCalled();
    if (process.platform === 'win32') expect(spawn.mock.calls[0][2]?.cwd).toBe(HOME);
  });

  it.each([
    'wsl.exe -d Debian-work -u alice',
    'wsl.exe --distribution debian-work --user root',
    'wsl.exe -d Debian-work --shell-type login --cd /home/me/project',
  ])('retains matching selectors without duplicate --cd: %s', shell => {
    const { result } = create(shell);
    const args = spawn.mock.calls[0][1] as string[];
    expect(args.filter(arg => arg === '--cd')).toHaveLength(1);
    expect(args).toContain('/home/me/project');
    expect(result.launchShell).toBe(shell.replace(' --cd /home/me/project', ''));
    expect(args).toEqual(expect.arrayContaining(parseShellSpec(shell).args));
  });

  it.each(['--exec', '-e', '--', 'printf'])('does not interpret options in the command payload after %s', marker => {
    const shell = `wsl.exe -u alice ${marker} --distribution Other --cd /elsewhere --cd /again`;
    const { result } = create(shell);
    expect(spawn.mock.calls[0][1]).toEqual([
      '-d', 'Debian-work', '--cd', '/home/me/project', ...parseShellSpec(shell).args,
    ]);
    expect(parseShellSpec(result.launchShell).args).toEqual(['-d', 'Debian-work', ...parseShellSpec(shell).args]);
  });

  it.each([
    '-d Ubuntu',
    '--distribution Ubuntu',
    '-d Debian-work --distribution Debian-work',
    '--cd /elsewhere',
    '--cd /home/me/project --cd /home/me/project',
    '-u alice --user root',
    '-d',
    '-u --exec bash',
    '--cd',
    '--distribution=Ubuntu',
    '--system',
    '--import Other C:\\other image.tar',
    '~',
  ])('refuses conflicting or ambiguous options before spawning or delivering commands: %s', args => {
    const manager = new PtyManager();
    managers.push(manager);
    expect(() => manager.create({ shell: `wsl.exe ${args}`, cwd: UNC, env: {}, startupCommands: ['run-project'] }))
      .toThrow(/Cannot launch WSL workspace:/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not fall back to a Windows shell when the requested WSL cannot resolve', () => {
    vi.spyOn(shellProbe, 'onPath').mockImplementation(name => name === 'cmd.exe' ? name : undefined);
    resetShellPathCache();
    expect(() => create()).toThrow(/WSL shell is unavailable/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps the inferred distro across reuse and inheritance with a POSIX report', () => {
    const { manager, result } = create('wsl.exe -u alice');
    const reused = manager.create({ surfaceId: result.id, shell: 'wsl.exe -d Ubuntu', cwd: '/wrong', env: {} });
    expect(reused.reused).toBe(true);
    expect(reused.launchShell).toBe('wsl.exe -d Debian-work -u alice');
    expect(spawn).toHaveBeenCalledTimes(1);
    create(reused.launchShell, '/home/me/next project');
    expect(spawn.mock.calls[1][1]).toEqual(['--cd', '/home/me/next project', '-d', 'Debian-work', '-u', 'alice']);
  });

  it.each([
    '\\\\wsl$\\My Distro\\repo',
    '//wsl.localhost/My Distro/repo',
    '\\\\wsl.localhost\\-d\\repo',
    '\\\\wsl$',
  ])('preserves unsupported WSL UNC input for refusal rather than opening home: %s', cwd => {
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('share must not be opened'); });
    expect(workspaceFallbackCwd('wsl.exe', { cwd, posixCwd: '/stale' })).toBe(cwd);
    expect(() => buildShellArgs('wsl', {}, '', cwd)).toThrow(/unsupported WSL UNC directory/);
    const manager = new PtyManager();
    managers.push(manager);
    expect(() => manager.create({ shell: 'wsl.exe', cwd, env: {}, startupCommands: ['run-project'] }))
      .toThrow(/unsupported WSL UNC directory/);
    expect(spawn).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
  });

  it('does not classify an unrelated UNC share as a WSL candidate', () => {
    for (const cwd of ['\\\\server\\share', '\\\\wsl.localhostx\\Debian-work\\repo', '//wsl$backup/share']) {
      expect(workspaceFallbackCwd('wsl.exe', { cwd })).toBeUndefined();
      expect(buildShellArgs('wsl', {}, '', cwd)).toEqual(['--cd', '~']);
    }
  });

  it.each([
    'wsl.exe -u alice',
    'wsl.exe --distribution Debian-work -u alice --cd /home/me/project',
    'wsl.exe -u alice -d Debian-work --cd /home/me/project',
  ])('restores a frozen POSIX cwd in its nondefault distro using the normal stored shell: %s', shell => {
    const { result } = create(shell);
    const store = makeStore();
    const leaf = createLeaf();
    leaf.surfaces[0].startupCommands = ['run-project'];
    const workspaceId = store.getState().createWorkspace({ title: 'WSL', shell, cwd: UNC, splitTree: leaf });
    store.getState().updateSurface(workspaceId, leaf.paneId, leaf.surfaces[0].id, {
      launchShell: result.launchShell, currentCwd: '/home/me/next project/%PROJECT%  ',
    });
    const saved = JSON.parse(JSON.stringify(freezeSurfaceCwds(store.getState().workspaces[0].splitTree)));
    const restoredStore = makeStore();
    restoredStore.getState().replaceAllWorkspaces([{ title: 'WSL', shell, cwd: '/home/me/next project', splitTree: saved }]);
    const workspace = restoredStore.getState().workspaces[0];
    const surface = findLeaf(workspace.splitTree, leaf.paneId)!.surfaces[0];
    expect(surface.shell).toBe(result.launchShell);
    expect(parseShellSpec(surface.shell).args).not.toContain('--cd');
    const manager = new PtyManager();
    managers.push(manager);
    const restored = manager.create({
      shell: surface.shell || workspace.shell,
      cwd: surface.cwd || workspaceFallbackCwd(surface.shell || workspace.shell, workspace)!,
      env: {}, startupCommands: surface.startupCommands,
    });
    expect(restored.startupCommandsConsumed).toBe(true);
    const args = spawn.mock.calls[1][1] as string[];
    expect(args.filter(arg => arg === '--cd')).toHaveLength(1);
    expect(args).toEqual(['--cd', '/home/me/next project/%PROJECT%  ', ...parseShellSpec(surface.shell).args]);
    expect(args).toContain('Debian-work');
  });

  it('retains the pinned WSL launch on actual duplicate and split actions after a POSIX report', () => {
    const { result } = create('wsl.exe -u alice --cd /home/me/project');
    const store = makeStore();
    const leaf = createLeaf();
    leaf.surfaces[0].launchShell = result.launchShell;
    leaf.surfaces[0].currentCwd = '/home/me/next project';
    const workspaceId = store.getState().createWorkspace({
      title: 'WSL', shell: 'wsl.exe', cwd: '/home/me/next project', splitTree: leaf,
    });
    const duplicateId = store.getState().duplicateSurface(workspaceId, leaf.paneId, leaf.surfaces[0].id)!;
    const duplicate = findLeaf(store.getState().workspaces[0].splitTree, leaf.paneId)!.surfaces.find(s => s.id === duplicateId)!;
    expect(duplicate.shell).toBe('wsl.exe -d Debian-work -u alice');
    create(duplicate.shell, duplicate.cwd);
    expect(spawn.mock.calls[1][1]).toEqual(['--cd', '/home/me/next project', '-d', 'Debian-work', '-u', 'alice']);
    const paneId = store.getState().splitPane(workspaceId, leaf.paneId, 'terminal', 'horizontal')!;
    const workspace = store.getState().workspaces[0];
    const split = findLeaf(workspace.splitTree, paneId)!.surfaces[0];
    expect(split.shell).toBe('wsl.exe -d Debian-work -u alice');
    create(split.shell, split.cwd || workspaceFallbackCwd(split.shell, workspace));
    expect(spawn.mock.calls[2][1]).toEqual(['--cd', '/home/me/next project', '-d', 'Debian-work', '-u', 'alice']);
  });

  it.each([[undefined, 'wsl.exe'], ['pwsh -NoLogo', 'wsl.exe'], [undefined, 'wsl --exec tool -d Other']])(
    'does not pin an inherited or substituted WSL command over %s', (shell, launchShell) => {
      const leaf = createLeaf();
      Object.assign(leaf.surfaces[0], { shell, launchShell, currentCwd: '/reported' });
      expect(findLeaf(freezeSurfaceCwds(leaf), leaf.paneId)!.surfaces[0].shell).toBe(shell);
    });

  it.each(['cmd.exe', 'ssh user@host', '/bin/zsh'])('does not freeze unrelated resolved launch specs into shell: %s', shell => {
    const leaf = createLeaf();
    leaf.surfaces[0].shell = shell;
    leaf.surfaces[0].launchShell = `${shell} -unrelated`;
    leaf.surfaces[0].currentCwd = '/reported';
    const frozen = freezeSurfaceCwds(leaf);
    expect(findLeaf(frozen, leaf.paneId)!.surfaces[0].shell).toBe(shell);
  });

  it.each(['cmd.exe', 'ssh user@host'])('does not turn a non-WSL launch into a WSL launch: %s', shell => {
    const { result } = create(shell);
    expect(result.launchShell).toBe(shell);
    expect(spawn.mock.calls[0][1]).not.toContain('-d');
  });
});
