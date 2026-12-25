// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeLifecycle } from '../../src/renderer/components/NativeAgent/open-native';
import { useStore } from '../../src/renderer/store';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import type { NativeAgent, NativeStart } from '../../src/shared/native-agent';
import type { PaneId, SurfaceId, SurfaceRef, WorkspaceId } from '../../src/shared/types';

const workspaceId = 'ws-native-context' as WorkspaceId;
const paneId = 'pane-native-context' as PaneId;
const origin = 'surf-origin' as SurfaceId;
const opened: SurfaceId[] = [];
afterEach(() => opened.splice(0).forEach(disposePiPresentation));
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture(provider: NativeAgent, terminal: Partial<SurfaceRef> = {}, workspaceCwd?: string) {
  const bridge = {
    attach: vi.fn(async () => undefined), stop: vi.fn(async () => {}), onEvents: () => () => {},
    start: vi.fn(async (surfaceId: string, _target: NativeStart) => ({ surfaceId, generation: 'g', seq: 0, phase: 'live' as const, projection: null })),
  };
  useStore.setState({
    workspaces: [{ id: workspaceId, title: 'Context', cwd: workspaceCwd, splitTree: {
      type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [{ id: origin, type: 'terminal', shell: 'pwsh', ...terminal }],
    } }],
    workspacePrefs: { ...useStore.getState().workspacePrefs, defaultShell: 'pwsh', defaultCwd: ' %PROJECT%\\settings ' },
  });
  const lifecycle = nativeLifecycle({ provider, label: provider === 'pi' ? 'Pi' : 'Codex',
    sessionField: provider === 'pi' ? 'piSessionFile' : 'codexSessionId', targetField: provider === 'pi' ? 'piTarget' : 'codexTarget',
    session: () => undefined, bridge: () => bridge });
  const id = lifecycle.open(workspaceId, paneId)!; opened.push(id);
  return { bridge, lifecycle, id };
}

describe.each(['pi', 'codex'] as const)('Native %s cwd provenance', provider => {
  it('captures currentCwd literally ahead of startup/workspace/settings paths and retains it on Retry', async () => {
    const cwd = 'C:\\Space é\\%PROJECT% ';
    const f = fixture(provider, { launchShell: 'bash.exe --login -i', currentCwd: cwd, cwd: 'C:\\startup' }, 'C:\\workspace');
    f.bridge.start.mockRejectedValueOnce(Error('temporarily unavailable'));
    await flush();
    const target = { host: 'context', shell: 'bash.exe --login -i', cwd, originSurfaceId: origin };
    expect(f.bridge.start).toHaveBeenCalledExactlyOnceWith(f.id, target, undefined);
    expect(piPresentation(f.id).startError).toContain('temporarily unavailable');
    await f.lifecycle.start(f.id, 'retry');
    expect(f.bridge.start).toHaveBeenLastCalledWith(f.id, target, undefined);
    expect(piPresentation(f.id).startError).toBe('');
  });
  it('expands a Windows profile when cmd has not reported a cwd, but keeps WSL --cd literal', async () => {
    const cmd = fixture(provider, { shell: 'cmd.exe', cwd: '%USERPROFILE%\\project' });
    await flush();
    const wsl = fixture(provider, { shell: 'wsl.exe', cwd: '\\\\wsl$\\Ubuntu\\home\\%PROJECT% ' });
    await flush();
    expect(cmd.bridge.start).toHaveBeenCalledWith(cmd.id, { host: 'context', shell: 'cmd.exe', cwd: '%USERPROFILE%\\project', cwdSource: 'settings', originSurfaceId: origin }, undefined);
    expect(wsl.bridge.start).toHaveBeenCalledWith(wsl.id, { host: 'context', shell: 'wsl.exe', cwd: '\\\\wsl$\\Ubuntu\\home\\%PROJECT% ', originSurfaceId: origin }, undefined);
  });
  it('passes the resolved bash launcher with arguments so main can reject legacy WSL bash', async () => {
    const f = fixture(provider, { shell: 'bash.exe --login', resolvedShell: 'C:\\Windows\\System32\\bash.exe' });
    await flush();
    expect(f.bridge.start).toHaveBeenCalledWith(f.id, expect.objectContaining({ shell: 'bash.exe --login', resolvedShell: 'C:\\Windows\\System32\\bash.exe' }), undefined);
  });
  it('keeps a WSL terminal default literal like its --cd argument', async () => {
    const f = fixture(provider, { shell: 'wsl.exe' });
    await flush();
    expect(f.bridge.start).toHaveBeenCalledWith(f.id, { host: 'context', shell: 'wsl.exe', cwd: ' %PROJECT%\\settings ', originSurfaceId: origin }, undefined);
  });
  it('keeps workspace reports literal and marks the defaultCwd fallback as settings', async () => {
    const workspace = fixture(provider, {}, 'C:\\workspace %PROJECT% ');
    await flush();
    expect(workspace.bridge.start).toHaveBeenCalledWith(workspace.id, { host: 'context', shell: 'pwsh', cwd: 'C:\\workspace %PROJECT% ', originSurfaceId: origin }, undefined);
    const settings = fixture(provider);
    await flush();
    expect(settings.bridge.start).toHaveBeenCalledWith(settings.id, { host: 'context', shell: 'pwsh', cwd: ' %PROJECT%\\settings ', cwdSource: 'settings', originSurfaceId: origin }, undefined);
  });
});
