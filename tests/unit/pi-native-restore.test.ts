// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { useStore } from '../../src/renderer/store';
import { restoreNativePiSessions, startNativePi, subscribePiMetadata, refreshPiMetadata } from '../../src/renderer/components/PiNative/open-pi';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import { emptyPiProjection, type PiNativeBridge, type PiNativeSnapshot, type PiNativeBatch } from '../../src/shared/pi-native-state';
import type { WorkspaceId, PaneId, SurfaceId, SurfaceRef } from '../../src/shared/types';
const id = 'surf-restore' as SurfaceId, ws = 'ws-restore' as WorkspaceId, pane = 'pane-restore' as PaneId;
const target = { host: 'windows' as const, cwd: 'C:/work' };
const snap = (phase: PiNativeSnapshot['phase'] = 'live', file?: string | null): PiNativeSnapshot => ({ surfaceId: id, generation: 'g', seq: 0, target, phase, sessionFile: file, projection: emptyPiProjection() });
let bridge: PiNativeBridge;
let listener: (batch: PiNativeBatch) => void;
function install(patch: Partial<SurfaceRef> = {}) {
  useStore.setState({ workspaces: [{ id: ws, title: 'Restore', splitTree: { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [{ id, type: 'pi', piTarget: target, piSessionFile: 'C:/saved.jsonl', ...patch }] } }] });
}
function saved() { const tree = useStore.getState().workspaces[0].splitTree; return tree.type === 'leaf' ? tree.surfaces[0] : undefined; }
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
beforeEach(() => {
  disposePiPresentation(id); install();
  bridge = { setThinking: vi.fn(async () => {}), attach: vi.fn(async () => snap()), start: vi.fn(async () => snap()), stop: vi.fn(async () => {}), onEvents: vi.fn(cb => { listener = cb; return () => {}; }) } as unknown as PiNativeBridge;
  Object.assign(window, { wmux: { piNative: bridge } });
});
afterEach(() => disposePiPresentation(id));
it.each([target, { host: 'darwin' as const, cwd: '/Users/test/work' }, { host: 'wsl' as const, distro: 'Ubuntu', cwd: '/work' }])('restores saved %j independently of terminal preferences', async captured => {
  install({ piTarget: captured }); useStore.setState({ workspacePrefs: { ...useStore.getState().workspacePrefs, restorePiSessions: false } });
  restoreNativePiSessions(); await flush();
  expect(bridge.start).toHaveBeenCalledWith(id, captured, { sessionFile: 'C:/saved.jsonl' });
  await startNativePi(id, 'restore'); expect(bridge.stop).not.toHaveBeenCalled();
});
it('wires all three App replacement entrypoints without a terminal preference gate', () => {
  const source = readFileSync('src/renderer/App.tsx', 'utf8');
  expect(source.match(/replaceAllWorkspaces\([^;]+;\s*restoreNativePiSessions\(\);/g)).toHaveLength(3);
  expect(source).toMatch(/window\.wmux\?\.piNative/);
  expect(source).toMatch(/subscribePiMetadata\(\s*bridge\s*\)/);
});
it('keeps unused panes inactive and rejects invalid saved intent without fresh fallback', async () => {
  install({ piSessionFile: undefined }); restoreNativePiSessions(); await flush(); expect(bridge.start).not.toHaveBeenCalled();
  for (const patch of [{ piSessionFile: '' }, { piTarget: undefined }, { piTarget: { host: 'context', cwd: '/wrong' } as unknown as SurfaceRef['piTarget'] }, { piTarget: { host: 'wsl', cwd: '/work', distro: '' } as const }, { piSessionFile: null as unknown as string }]) {
    install(patch); restoreNativePiSessions(); await flush(); expect(piPresentation(id).startError).toContain('Invalid saved');
  }
  expect(bridge.start).not.toHaveBeenCalled();
  install(); vi.mocked(bridge.start).mockRejectedValue(Error('Missing or malformed file'));
  await startNativePi(id, 'restore'); expect(bridge.start).toHaveBeenCalledTimes(1); expect(bridge.stop).not.toHaveBeenCalled();
});
it('does not auto retry failed current lifetimes but joins stopped IDs before one restart', async () => {
  vi.mocked(bridge.start).mockResolvedValue(snap('failed')); await startNativePi(id, 'restore');
  expect(bridge.stop).not.toHaveBeenCalled(); expect(piPresentation(id).startError).toContain('restore failed');
  vi.mocked(bridge.start).mockClear().mockResolvedValueOnce(snap('stopped')).mockResolvedValueOnce(snap('stopped')).mockResolvedValue(snap());
  await startNativePi(id, 'restore'); expect(bridge.stop).toHaveBeenCalledOnce(); expect(bridge.start).toHaveBeenLastCalledWith(id, target, { sessionFile: 'C:/saved.jsonl', restart: true });
});
it('joins rejected initialization before cleanup/restart, and refuses uncertain cleanup', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(snap('failed'));
  vi.mocked(bridge.start).mockRejectedValueOnce(Error('old launch')).mockRejectedValueOnce(Error('unwound')).mockResolvedValue(snap());
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenCalledTimes(3); expect(piPresentation(id).startError).toBe('');
  vi.mocked(bridge.start).mockClear().mockResolvedValue(snap('failed'));
  vi.mocked(bridge.stop).mockRejectedValue(Error('uncertain cleanup'));
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenCalledTimes(1); expect(piPresentation(id).startError).toContain('uncertain cleanup');
});
it('cancels commands after destructive close during either attach or cleanup', async () => {
  let done!: () => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(resolve => { done = () => resolve(snap()); }));
  const pending = startNativePi(id, 'retry'); disposePiPresentation(id); done(); await pending; expect(bridge.start).not.toHaveBeenCalled();
  vi.mocked(bridge.attach).mockResolvedValue(snap('failed')); vi.mocked(bridge.start).mockResolvedValue(snap('failed'));
  vi.mocked(bridge.stop).mockImplementation(() => new Promise(resolve => { done = resolve; }));
  const retry = startNativePi(id, 'retry'); await flush(); disposePiPresentation(id); done(); await retry; expect(bridge.start).toHaveBeenCalledTimes(1);
});
it('preserves failed New metadata, clears only confirmed fresh metadata, and honors explicit null on Retry', async () => {
  vi.mocked(bridge.start).mockRejectedValueOnce(Error('unavailable')); vi.mocked(bridge.attach).mockRejectedValue(Error('none'));
  await startNativePi(id, 'new'); expect(saved()?.piSessionFile).toBe('C:/saved.jsonl');
  for (const failedFile of [null, '/failed-new.jsonl']) {
    vi.mocked(bridge.attach).mockResolvedValue(snap('failed', failedFile));
    await refreshPiMetadata(id, bridge);
    expect(saved()?.piSessionFile).toBe('C:/saved.jsonl');
  }
  vi.mocked(bridge.attach).mockResolvedValue(snap('live', null)); vi.mocked(bridge.start).mockResolvedValue(snap('live', null));
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenLastCalledWith(id, target, {}); expect(saved()?.piSessionFile).toBeUndefined();
});
it('updates hidden metadata only on metadata events, fences stale replies, and preserves undefined', async () => {
  const off = subscribePiMetadata(bridge);
  vi.mocked(bridge.attach).mockResolvedValue(snap('live', '/persisted'));
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 1, event: { type: 'session_metadata' } }] }); await flush(); expect(saved()?.piSessionFile).toBe('/persisted');
  const count = vi.mocked(bridge.attach).mock.calls.length;
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 2, event: { type: 'message_update' } }] }); await flush(); expect(bridge.attach).toHaveBeenCalledTimes(count);
  let resolve!: (s: PiNativeSnapshot) => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  const stale = refreshPiMetadata(id, bridge); await refreshPiMetadata(id, bridge); resolve(snap('live', '/stale')); await stale; expect(saved()?.piSessionFile).toBe('/persisted');
  vi.mocked(bridge.attach).mockResolvedValue(snap()); await refreshPiMetadata(id, bridge); expect(saved()?.piSessionFile).toBe('/persisted'); off();
});
it('retains the first persisted handle when the runtime exits before its metadata read completes', async () => {
  install({ piSessionFile: undefined });
  let current = snap('live', '/persisted-before-exit.jsonl');
  let complete!: () => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve(current); }));
  const off = subscribePiMetadata(bridge);
  listener({ surfaceId: id, generation: 'g', events: [{ seq: 1, event: { type: 'session_metadata', sessionFile: current.sessionFile } }] });
  expect(saved()?.piSessionFile).toBeUndefined();
  current = snap('failed', '/persisted-before-exit.jsonl');
  complete(); await flush();
  expect(saved()?.piSessionFile).toBe('/persisted-before-exit.jsonl');
  expect(bridge.start).not.toHaveBeenCalled(); expect(bridge.stop).not.toHaveBeenCalled();
  off();
});
it('serializes recovery across remount and waits for launch unwind after stop', async () => {
  vi.mocked(bridge.attach).mockResolvedValue(snap('stopped'));
  let unwind!: (s: PiNativeSnapshot) => void;
  vi.mocked(bridge.start).mockResolvedValueOnce(snap('stopped')).mockImplementationOnce(() => new Promise(resolve => { unwind = resolve; })).mockResolvedValue(snap('live', null));
  const pending = startNativePi(id, 'new'); await flush();
  expect(piPresentation(id).startPending).toBe(true);
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenCalledTimes(2);
  unwind(snap('stopped')); await pending;
  expect(bridge.start).toHaveBeenLastCalledWith(id, target, { restart: true }); expect(saved()?.piSessionFile).toBe('C:/saved.jsonl');
});
it('fences metadata replies across replacement and start completion reads authoritative state', async () => {
  let resolve!: (s: PiNativeSnapshot) => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  const stale = refreshPiMetadata(id, bridge);
  useStore.setState({ workspaces: useStore.getState().workspaces.map(w => ({ ...w, id: 'ws-replacement' as WorkspaceId })) });
  resolve(snap('live', '/old')); await stale; expect(saved()?.piSessionFile).toBe('C:/saved.jsonl');
  vi.mocked(bridge.start).mockResolvedValue({ ...snap('live', '/stale-start'), target: { host: 'windows', cwd: 'C:/stale' } });
  vi.mocked(bridge.attach).mockResolvedValue(snap('live', '/latest'));
  await startNativePi(id, 'retry'); expect(saved()?.piSessionFile).toBe('/latest'); expect(saved()?.piTarget).toEqual(target);
});
it('invalidates pending actions when a layout loads the same ID with unused intent', async () => {
  let resolve!: (s: PiNativeSnapshot) => void;
  vi.mocked(bridge.attach).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  const pending = startNativePi(id, 'retry');
  useStore.setState({ workspaces: [{ id: 'ws-loaded' as WorkspaceId, title: 'Loaded', splitTree: { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [{ id, type: 'pi', piTarget: target }] } }] });
  restoreNativePiSessions(); expect(piPresentation(id).startPending).toBe(false);
  resolve(snap()); await pending; expect(bridge.start).not.toHaveBeenCalled(); expect(saved()?.piSessionFile).toBeUndefined();
});
it.each(['live', 'stopping', 'stopped', 'failed'] as const)('reconciles unused hidden surfaces from %s runtimes attach-only, excluding stopped lifetimes', async phase => {
  install({ piTarget: undefined, piSessionFile: undefined });
  const tree = useStore.getState().workspaces[0].splitTree;
  if (tree.type !== 'leaf') throw Error('leaf');
  useStore.getState().updateSplitTree(ws, { ...tree, surfaces: [...tree.surfaces, { id: 'surf-hidden' as SurfaceId, type: 'pi' }] });
  vi.mocked(bridge.attach).mockImplementation(async surfaceId => ({ ...snap(phase, '/persisted'), surfaceId }));
  restoreNativePiSessions(); await flush();
  expect(bridge.start).not.toHaveBeenCalled(); expect(bridge.stop).not.toHaveBeenCalled();
  const hydrated = useStore.getState().workspaces[0].splitTree;
  if (hydrated.type !== 'leaf') throw Error('leaf');
  for (const surface of hydrated.surfaces) {
    const persistedRuntime = phase === 'live' || phase === 'failed';
    expect(surface.piSessionFile).toBe(persistedRuntime ? '/persisted' : undefined);
    expect(surface.piTarget).toEqual(persistedRuntime ? target : undefined);
  }
  disposePiPresentation('surf-hidden');
});
it('preserves unresolved SSH origin across retained-ID hydration, then adopts a canonical target', async () => {
  install({ piTarget: undefined, piSessionFile: undefined, shell: 'pwsh.exe', cwd: 'C:/different' });
  const origin = { host: 'context' as const, shell: 'pwsh.exe', cwd: 'C:/work', originSurfaceId: 'ssh-terminal' };
  vi.mocked(bridge.attach).mockRejectedValue(Error('none'));
  vi.mocked(bridge.start).mockRejectedValue(Error('SSH unsupported'));
  await startNativePi(id, 'new', origin);
  useStore.setState({ workspaces: useStore.getState().workspaces.map(w => ({ ...w, id: 'ws-loaded' as WorkspaceId })) });
  restoreNativePiSessions(); await flush(); await startNativePi(id, 'retry');
  expect(bridge.start).toHaveBeenLastCalledWith(id, origin, {});
  expect(piPresentation(id).requestTarget).toEqual(origin);
  vi.mocked(bridge.attach).mockResolvedValue(snap('failed'));
  vi.mocked(bridge.start).mockResolvedValue(snap());
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenLastCalledWith(id, target, {});
});
it.each([undefined, { host: 'wsl', cwd: '/work', distro: '' }, { host: 'context', cwd: 'C:/wrong' }])('refuses Retry of saved intent without canonical target: %j', async invalid => {
  install({ piTarget: invalid as SurfaceRef['piTarget'] });
  vi.mocked(bridge.attach).mockRejectedValue(Error('No runtime'));
  await startNativePi(id, 'retry');
  expect(bridge.start).not.toHaveBeenCalled(); expect(piPresentation(id).startError).toContain('Invalid saved');
  vi.mocked(bridge.attach).mockResolvedValue(snap('failed'));
  vi.mocked(bridge.start).mockResolvedValue(snap());
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenLastCalledWith(id, target, { sessionFile: 'C:/saved.jsonl' });
});
it('allows fresh context on explicit New and honors owned null instead of stale saved intent on Retry', async () => {
  install({ piTarget: undefined, shell: 'pwsh.exe', cwd: 'C:/fresh' });
  vi.mocked(bridge.attach).mockRejectedValue(Error('No runtime'));
  await startNativePi(id, 'new'); expect(bridge.start).toHaveBeenLastCalledWith(id, { host: 'context', shell: 'pwsh.exe', cwd: 'C:/fresh' }, {});
  vi.mocked(bridge.attach).mockResolvedValue({ ...snap('failed', null), target: undefined });
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenLastCalledWith(id, target, {});
});
it.each(['new', 'retry'] as const)('does not automatically relaunch a newly failed initial %s attempt', async mode => {
  install({ piSessionFile: undefined });
  let record: PiNativeSnapshot | undefined;
  let launches = 0;
  vi.mocked(bridge.attach).mockImplementation(async () => { if (!record) throw Error('No runtime'); return record; });
  vi.mocked(bridge.start).mockImplementation(async (_id, _target, options) => {
    if (!record || options?.restart) {
      launches++; record = { ...snap('failed'), generation: `attempt-${launches}`, error: 'Synthetic initial failure' };
      if (launches === 1) throw Error(record.error);
      record = { ...record, phase: 'live', error: undefined };
    }
    return record;
  });
  await startNativePi(id, mode);
  expect(launches).toBe(1); expect(bridge.start).toHaveBeenCalledTimes(1); expect(bridge.stop).not.toHaveBeenCalled();
  expect(piPresentation(id).startError).toContain('Synthetic initial failure');
  await startNativePi(id, 'retry');
  expect(launches).toBe(2); expect(bridge.start).toHaveBeenCalledTimes(4); expect(bridge.stop).toHaveBeenCalledOnce();
  expect(piPresentation(id).startError).toBe('');
});
it('refuses to recover a failure from a different, newly created generation', async () => {
  vi.mocked(bridge.attach).mockResolvedValueOnce(snap('stopped')).mockResolvedValue({ ...snap('failed'), generation: 'newly-created', error: 'new failure' });
  vi.mocked(bridge.start).mockRejectedValue(Error('new failure'));
  await startNativePi(id, 'new'); expect(bridge.start).toHaveBeenCalledOnce(); expect(bridge.stop).not.toHaveBeenCalled();
});
it('retains unresolved origin across Retry and prefers canonical main target once resolved', async () => {
  install({ piTarget: undefined, piSessionFile: undefined });
  const origin = { host: 'context' as const, originSurfaceId: 'ssh-terminal', cwd: '/remote' };
  vi.mocked(bridge.attach).mockRejectedValue(Error('none')); vi.mocked(bridge.start).mockRejectedValue(Error('SSH unsupported'));
  await startNativePi(id, 'new', origin); await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenLastCalledWith(id, origin, {});
  vi.mocked(bridge.attach).mockResolvedValue(snap()); vi.mocked(bridge.start).mockResolvedValue(snap());
  await startNativePi(id, 'retry'); expect(bridge.start).toHaveBeenLastCalledWith(id, target, {});
});
