// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStore } from '../../src/renderer/store';
import { attachCodex, openNativeCodex, refreshCodexMetadata, restoreNativeCodexSessions, startNativeCodex, subscribeCodexMetadata } from '../../src/renderer/components/CodexNative/open-codex';
import { openNativePi } from '../../src/renderer/components/PiNative/open-pi';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import type { CodexBatch, CodexBridge, CodexSnapshot } from '../../src/shared/codex-native-state';
import type { NativeTarget } from '../../src/shared/native-agent';
import type { PaneId, SurfaceId, SurfaceRef, WorkspaceId } from '../../src/shared/types';

const id = 'surf-codex-restore' as SurfaceId, ws = 'ws-codex-restore' as WorkspaceId, pane = 'pane-codex-restore' as PaneId;
const target: NativeTarget = { host: 'darwin', cwd: '/fixture' };
const session = 'thread-saved';
const snapshot = (phase: CodexSnapshot['phase'] = 'live', sessionId?: string | null, seq = 0): CodexSnapshot => ({
  surfaceId: id, generation: 'g', seq, target, phase, sessionId, projection: { entries: [], subagents: [], requests: [] },
});
let bridge: CodexBridge;
let listener: (batch: CodexBatch) => void;
const disposals: (() => void)[] = [];
const presentations = new Set<string>([id]);
function install(patch: Partial<SurfaceRef> = {}) {
  useStore.setState({ workspaces: [{ id: ws, title: 'Restore', splitTree: { type: 'leaf', paneId: pane, activeSurfaceIndex: 0,
    surfaces: [{ id, type: 'codex', codexTarget: target, codexSessionId: session, ...patch }] } }] });
}
function saved() {
  const tree = useStore.getState().workspaces[0].splitTree;
  if (tree.type !== 'leaf') throw Error('Expected leaf');
  return tree.surfaces[0];
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
beforeEach(() => {
  disposePiPresentation(id); install();
  bridge = {
    attach: vi.fn(async () => snapshot()), start: vi.fn(async () => snapshot()), stop: vi.fn(async () => {}),
    onEvents: vi.fn(callback => { listener = callback; return vi.fn(); }),
  } as unknown as CodexBridge;
  Object.assign(window, { wmux: { codexNative: bridge } });
});
afterEach(() => {
  disposals.splice(0).forEach(dispose => dispose());
  presentations.forEach(disposePiPresentation);
});

it.each<NativeTarget>([target, { host: 'windows', cwd: 'C:/fixture' }, { host: 'wsl', distro: 'Ubuntu', cwd: '/fixture' }])('restores pinned %j independently of terminal restore preferences', async captured => {
  install({ codexTarget: captured });
  vi.mocked(bridge.start).mockResolvedValue({ ...snapshot('live', session), target: captured });
  useStore.setState({ workspacePrefs: { ...useStore.getState().workspacePrefs, restoreCodexSessions: false } });
  restoreNativeCodexSessions(); await flush();
  expect(bridge.start).toHaveBeenCalledWith(id, captured, { sessionId: session });
  expect(piPresentation(id).startError).toBe('');
  expect(saved().codexTarget).toEqual(captured);
  expect(bridge.stop).not.toHaveBeenCalled();
});
it('keeps unused restored surfaces attach-only and rejects malformed saved intent without new fallback', async () => {
  install({ codexTarget: undefined, codexSessionId: undefined });
  restoreNativeCodexSessions(); await flush();
  expect(bridge.attach).toHaveBeenCalled(); expect(bridge.start).not.toHaveBeenCalled();
  for (const patch of [{ codexSessionId: '' }, { codexTarget: undefined }, { codexTarget: { host: 'wsl', distro: '', cwd: '/fixture' } as const }, { codexSessionId: null as unknown as string }]) {
    install(patch); restoreNativeCodexSessions(); await flush();
    expect(piPresentation(id).startError).toContain('Invalid saved Native Codex');
  }
  expect(bridge.start).not.toHaveBeenCalled();
  install(); vi.mocked(bridge.start).mockRejectedValue(Error('Missing thread'));
  await startNativeCodex(id, 'restore');
  expect(bridge.start).toHaveBeenCalledTimes(1); expect(bridge.stop).not.toHaveBeenCalled();
  expect(saved().codexSessionId).toBe(session);
});
it('retains failed restore intent and refuses an unrelated restored conversation', async () => {
  vi.mocked(bridge.start).mockResolvedValue(snapshot('failed', session));
  await startNativeCodex(id, 'restore');
  expect(bridge.stop).not.toHaveBeenCalled(); expect(piPresentation(id).startError).toContain('restore failed');
  vi.mocked(bridge.start).mockResolvedValue(snapshot('live', 'wrong-thread'));
  await startNativeCodex(id, 'restore');
  expect(piPresentation(id).startError).toContain('different or missing session');
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'wrong-thread'));
  await refreshCodexMetadata(id);
  expect(saved().codexSessionId).toBe(session);
});
it('preserves undefined, clears explicit null and uses pinned target only when resuming', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live'));
  await refreshCodexMetadata(id); expect(saved().codexSessionId).toBe(session);
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', null));
  await startNativeCodex(id, 'retry');
  expect(bridge.start).toHaveBeenLastCalledWith(id, target, {});
  expect(saved().codexSessionId).toBeUndefined();
  install({ codexTarget: undefined, shell: 'zsh', cwd: '/fresh' }); disposePiPresentation(id);
  vi.mocked(bridge.attach).mockResolvedValue(undefined);
  await startNativeCodex(id, 'retry');
  expect(piPresentation(id).startError).toContain('Invalid saved');
  await startNativeCodex(id, 'new');
  expect(bridge.start).toHaveBeenLastCalledWith(id, { host: 'context', shell: 'zsh', cwd: '/fresh' }, {});
});
it('fences the completion metadata read against a different resumed session', async () => {
  vi.mocked(bridge.start).mockResolvedValue(snapshot('live', session));
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'stale-other-thread'));
  await startNativeCodex(id, 'restore');
  expect(piPresentation(id).startError).toBe(''); expect(saved().codexSessionId).toBe(session);
});
it('never pairs a saved thread with the previous lifetime’s target, including retry after a refused restore', async () => {
  const captured: NativeTarget = { host: 'wsl', distro: 'Ubuntu', cwd: '/fixture' };
  install({ codexTarget: captured });
  const old = { ...snapshot('stopped', 'old-thread'), target: { ...captured, distro: 'Debian' } };
  vi.mocked(bridge.attach).mockResolvedValue(old);
  vi.mocked(bridge.start).mockResolvedValueOnce(old).mockResolvedValueOnce(old).mockResolvedValueOnce({ ...old, phase: 'live', sessionId: session });
  await startNativeCodex(id, 'restore');
  expect(piPresentation(id).startError).toContain('different target');
  vi.mocked(bridge.start).mockResolvedValueOnce(old).mockResolvedValueOnce(old).mockResolvedValueOnce({ ...snapshot('live', session), target: captured });
  await startNativeCodex(id, 'retry');
  expect(piPresentation(id).startError).toBe('');
  for (const [, requested, options] of vi.mocked(bridge.start).mock.calls) {
    expect(requested).toEqual(captured);
    expect(options?.sessionId).toBe(session);
  }
  expect(saved()).toMatchObject({ codexTarget: captured, codexSessionId: session });
});

it('retries one stopped generation only after cleanup and launch unwind', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('stopped'));
  let unwind!: (value: CodexSnapshot) => void;
  vi.mocked(bridge.start).mockResolvedValueOnce(snapshot('stopped'))
    .mockImplementationOnce(() => new Promise(resolve => { unwind = resolve; }))
    .mockResolvedValue(snapshot());
  const pending = startNativeCodex(id, 'retry'); await flush();
  expect(bridge.stop).toHaveBeenCalledOnce(); expect(piPresentation(id).startPending).toBe(true);
  await startNativeCodex(id, 'retry'); expect(bridge.start).toHaveBeenCalledTimes(2);
  unwind(snapshot('stopped')); await pending;
  expect(bridge.start).toHaveBeenLastCalledWith(id, target, { sessionId: session, restart: true });
});
it('does not automatically relaunch a newly failed generation or recover uncertain cleanup', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(undefined);
  vi.mocked(bridge.start).mockResolvedValue({ ...snapshot('failed'), generation: 'new', error: 'Launch failed' });
  await startNativeCodex(id, 'new');
  expect(bridge.start).toHaveBeenCalledOnce(); expect(bridge.stop).not.toHaveBeenCalled();
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('failed'));
  vi.mocked(bridge.start).mockClear().mockResolvedValue(snapshot('failed'));
  vi.mocked(bridge.stop).mockRejectedValue(Error('Uncertain cleanup'));
  await startNativeCodex(id, 'retry');
  expect(bridge.start).toHaveBeenCalledOnce(); expect(piPresentation(id).startError).toContain('Uncertain cleanup');
});
it('cancels a pending action across disposal, owner replacement and provider replacement', async () => {
  for (const replace of [() => disposePiPresentation(id), () => {
    useStore.setState({ workspaces: useStore.getState().workspaces.map(w => ({ ...w, id: 'ws-replaced' as WorkspaceId })) });
  }, () => install({ type: 'pi' })]) {
    install(); disposePiPresentation(id);
    let complete!: (value: CodexSnapshot) => void;
    vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = startNativeCodex(id, 'retry'); replace(); complete(snapshot()); await pending;
    expect(bridge.start).not.toHaveBeenCalled();
  }
});
it('fences hidden metadata by request token, owner, provider, session intent and runtime generation', async () => {
  disposals.push(subscribeCodexMetadata(bridge));
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'updated'));
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 1, event: { type: 'session_metadata', sessionId: 'updated' } }] });
  await flush(); expect(saved().codexSessionId).toBe('updated');
  const count = vi.mocked(bridge.attach).mock.calls.length;
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 2, event: { type: 'state', patch: { notice: 'ignored' } } }] });
  await flush(); expect(bridge.attach).toHaveBeenCalledTimes(count);
  for (const replace of [() => {}, () => install({ codexSessionId: 'replacement' }), () => install({ type: 'pi' }), () => {
    useStore.setState({ workspaces: useStore.getState().workspaces.map(w => ({ ...w, id: 'ws-replaced' as WorkspaceId })) });
  }]) {
    install(); let complete!: (value: CodexSnapshot) => void;
    vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = refreshCodexMetadata(id); replace();
    await refreshCodexMetadata(id);
    complete(snapshot('live', 'stale')); await pending;
    expect(saved().codexSessionId).not.toBe('stale');
  }
  install(); vi.mocked(bridge.attach).mockResolvedValue({ ...snapshot('live', 'wrong-runtime'), generation: 'new' });
  listener({ surfaceId: id, generation: 'old', events: [{ seq: 1, event: { type: 'session_metadata', sessionId: 'old' } }] });
  await flush(); expect(saved().codexSessionId).toBe(session);
});
it('never regresses accepted metadata sequence or revives a retired runtime generation', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'latest', 3));
  await refreshCodexMetadata(id);
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'stale-sequence', 2));
  await refreshCodexMetadata(id); expect(saved().codexSessionId).toBe('latest');
  vi.mocked(bridge.attach).mockResolvedValue({ ...snapshot('live', 'replacement'), generation: 'replacement' });
  await refreshCodexMetadata(id);
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'retired', 10));
  await refreshCodexMetadata(id); expect(saved().codexSessionId).toBe('replacement');
});
it('rejects attachments naming another surface and never writes Codex metadata onto Pi', async () => {
  vi.mocked(bridge.attach).mockResolvedValue({ ...snapshot('live', 'wrong'), surfaceId: 'surf-other' });
  await refreshCodexMetadata(id); expect(saved().codexSessionId).toBe(session);
  await startNativeCodex(id, 'restore'); expect(bridge.start).not.toHaveBeenCalled();
  install({ type: 'pi' }); vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', 'wrong'));
  await refreshCodexMetadata(id); expect(saved().codexSessionId).toBe(session);
});
it('opens explicitly from terminal evidence and captures either native provider pinned target', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(undefined);
  vi.mocked(bridge.start).mockImplementation(async surfaceId => ({ ...snapshot(), surfaceId }));
  const piStart = vi.fn(async (surfaceId: string) => ({ ...snapshot(), surfaceId, projection: { entries: [], busy: false, dialogs: [] } }));
  Object.assign(window.wmux, { piNative: { attach: vi.fn(async () => undefined), start: piStart } });
  for (const active of [
    { type: 'terminal' as const, launchShell: 'wsl.exe -d Ubuntu', currentCwd: '/terminal' },
    { type: 'pi' as const, piTarget: { host: 'wsl' as const, distro: 'Debian', cwd: '/pinned-pi' } },
    { type: 'codex' as const, codexTarget: target },
  ]) {
    install({ codexSessionId: undefined, ...active });
    const created = openNativeCodex(ws, pane); expect(created).not.toBeNull(); presentations.add(created!);
    await flush();
    expect(bridge.start).toHaveBeenLastCalledWith(created, active.type === 'terminal'
      ? { host: 'context', shell: active.launchShell, cwd: active.currentCwd, originSurfaceId: id }
      : active.type === 'pi' ? active.piTarget : active.codexTarget, {});
  }
  install({ codexSessionId: undefined });
  const piId = openNativePi(ws, pane); expect(piId).not.toBeNull(); presentations.add(piId!); await flush();
  expect(piStart).toHaveBeenCalledWith(piId, target, {});
});
it('attaches read-only, replays in-flight events and reattaches gaps without regressing sequence', async () => {
  let complete!: (value: CodexSnapshot) => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const publish = vi.fn(), failure = vi.fn();
  const off = attachCodex(bridge, id, publish, failure); disposals.push(off);
  expect(bridge.onEvents).toHaveBeenCalledBefore(bridge.attach);
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 1, event: { type: 'state', patch: { notice: 'replayed' } } }] });
  complete(snapshot()); await flush();
  expect(publish.mock.lastCall?.[0]).toMatchObject({ seq: 1, projection: { notice: 'replayed' } });
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 1, event: { type: 'state', patch: { notice: 'stale' } } }] });
  expect(publish.mock.lastCall?.[0].projection.notice).toBe('replayed');
  vi.mocked(bridge.attach).mockResolvedValue(snapshot('live', session, 2));
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 3, event: { type: 'session_metadata', sessionId: 'resumed' } }] });
  await flush(); expect(publish.mock.lastCall?.[0]).toMatchObject({ seq: 3, sessionId: 'resumed' });
  expect(failure).not.toHaveBeenCalled(); expect(bridge.start).not.toHaveBeenCalled();
  off(); expect(bridge.stop).not.toHaveBeenCalled();
});
it('ignores retired generations and late attach completion after unmount', async () => {
  const publish = vi.fn(), failure = vi.fn();
  disposals.push(attachCodex(bridge, id, publish, failure)); await flush();
  vi.mocked(bridge.attach).mockResolvedValue({ ...snapshot(), generation: 'replacement' });
  listener({ surfaceId: id, generation: 'replacement', events: [{ seq: 1, event: { type: 'state', patch: { notice: 'replacement' } } }] });
  await flush(); const count = publish.mock.calls.length;
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 10, event: { type: 'state', patch: { notice: 'old' } } }] });
  await flush(); expect(publish).toHaveBeenCalledTimes(count);
  let complete!: (value: CodexSnapshot) => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const off = attachCodex(bridge, id, publish, failure); off(); complete(snapshot()); await flush();
  expect(publish).toHaveBeenCalledTimes(count); expect(failure).not.toHaveBeenCalled();
});
