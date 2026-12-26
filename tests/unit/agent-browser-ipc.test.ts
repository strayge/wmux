import { describe, it, expect, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { create } from 'zustand';
import { createWorkspaceSlice, type WorkspaceSlice } from '../../src/renderer/store/workspace-slice';
import { createSurfaceSlice, type SurfaceSlice } from '../../src/renderer/store/surface-slice';
import { createLeaf } from '../../src/renderer/store/split-utils';
import type { PaneId, SurfaceId, WorkspaceId, SurfaceRef, SplitNode } from '../../src/shared/types';

const registeredIpc = vi.hoisted(() => ({ handles: new Map<string, Function>(), events: new Map<string, Function>() }));
const profiles = vi.hoisted(() => ({ retire: vi.fn() }));
const views = vi.hoisted(() => ({ mountView: vi.fn(), commandView: vi.fn(), layoutView: vi.fn(), hibernateView: vi.fn() }));
vi.mock('../../src/main/browser-views', () => ({ browserViews: views }));
vi.mock('../../src/main/browser-profiles', () => ({ browserProfiles: profiles }));
type TestStore = WorkspaceSlice & SurfaceSlice;
const makeStore = () => create<TestStore>()((...args) => ({ ...createWorkspaceSlice(...args), ...createSurfaceSlice(...args) }));
let store = makeStore();
vi.mock('../../src/renderer/store', () => ({ get useStore() { return store; } }));
vi.mock('../../src/renderer/hooks/useTerminal', () => ({ surfaceTerminalRegistry: new Map() }));
vi.mock('../../src/shared/instance', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAppDataDir: () => path.join(os.tmpdir(), 'wmux-agent-browser-ipc-test'),
}));
vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, handler: Function) => { registeredIpc.events.set(channel, handler); },
    handle: (channel: string, handler: Function) => { registeredIpc.handles.set(channel, handler); },
  },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null, getFocusedWindow: () => null },
  clipboard: { readText: () => '', writeText: () => {} }, shell: {}, dialog: {},
  app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0', on: vi.fn() },
  nativeTheme: { on: () => {} },
}));

import { initPipeBridge } from '../../src/renderer/pipe-bridge';
import { piNativeHost, codexNativeHost, registerIpcHandlers } from '../../src/main/ipc-handlers';
import { IPC_CHANNELS } from '../../src/shared/types';
import { NativeRpcRejection } from '../../src/main/native-host';

const WS = 'ws-1' as WorkspaceId;
const PANE = 'pane-1' as PaneId;
const SURF = 'surf-11111111-2222-3333-4444-555555555555' as SurfaceId;
function seed(surfaces: SurfaceRef[]): void {
  const splitTree: SplitNode = { ...createLeaf(PANE, 'browser'), surfaces };
  store = makeStore();
  store.setState({ workspaces: [{ id: WS, title: 'w', pinned: false, shell: 'pwsh', splitTree, unreadCount: 0 } as any], activeWorkspaceId: WS });
  (globalThis as Record<string, unknown>).window = {};
  initPipeBridge();
}
const surface = (id: string, extra: Partial<SurfaceRef> = {}): SurfaceRef => ({ id: id as SurfaceId, type: 'browser', ...extra }) as SurfaceRef;
function owner() {
  const frame = {};
  const sender = { id: 10, mainFrame: frame, isDestroyed: () => false, executeJavaScript: vi.fn(async (_script: string): Promise<any> => true) };
  const win = { webContents: sender, isDestroyed: () => false };
  const manager = { idForWebContents: () => 'win-owned', getWindow: () => win };
  return { event: { sender, senderFrame: frame }, manager, sender, win };
}

describe('desktop IPC ownership', () => {
  it('limits model preferences to desktop main frames and known agent namespaces', () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const handle = registeredIpc.handles.get(IPC_CHANNELS.NATIVE_MODEL_PREFERENCES)!;
    expect(() => handle({ ...h.event, senderFrame: {} }, 'pi')).toThrow('Unauthorized');
    expect(() => handle(h.event, '__proto__')).toThrow('Unauthorized');
    expect(handle(h.event, 'codex')).toHaveProperty('favorites');
    expect(() => handle(h.event, 'pi', { kind: 'remember', enabled: 1 })).toThrow('Invalid');
  });
  it('native start checks the exact desktop main frame before reserving a launch', () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const start = vi.spyOn(piNativeHost, 'start');
    try {
      const handle = registeredIpc.handles.get(IPC_CHANNELS.PI_NATIVE_START)!;
      expect(() => handle({ ...h.event, senderFrame: {} }, SURF, {})).toThrow('Unauthorized');
      const foreign = { ...h.sender, id: 99 };
      expect(() => handle({ sender: foreign, senderFrame: foreign.mainFrame }, SURF, {})).toThrow('Unauthorized');
      expect(start).not.toHaveBeenCalled();
    } finally { start.mockRestore(); }
  });

  it('native authorization composes both tree lookups in one call and rechecks after await', async () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    seed([surface(SURF, { type: 'pi' })]);
    const start = vi.spyOn(piNativeHost, 'start').mockImplementation(async (_id, _owner, _target, authorize) => { await authorize(); return {} as any; });
    try {
      const handle = registeredIpc.handles.get(IPC_CHANNELS.PI_NATIVE_START)!;
      h.sender.executeJavaScript.mockImplementation(async (script: string) => (0, eval)(script));
      await handle(h.event, SURF, { host: 'windows', cwd: 'C:\\work' });
      expect(h.sender.executeJavaScript).toHaveBeenCalledTimes(1);
      seed([surface(SURF, { type: 'terminal' })]);
      await expect(handle(h.event, SURF, {})).rejects.toThrow('Unauthorized');
      h.sender.executeJavaScript.mockImplementation(async () => { h.event.senderFrame = {}; return true; });
      await expect(handle(h.event, SURF, {})).rejects.toThrow('Unauthorized');
    } finally { start.mockRestore(); delete (globalThis as any).window; }
  });

  it('requires an actual Codex surface for launch and an owned desktop frame for responses', async () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const start = vi.spyOn(codexNativeHost, 'start').mockImplementation(async (_id, _owner, _target, authorize) => { await authorize(); return {} as any; });
    try {
      const handle = registeredIpc.handles.get(IPC_CHANNELS.CODEX_NATIVE_START)!;
      const respond = registeredIpc.handles.get(IPC_CHANNELS.CODEX_NATIVE_RESPOND)!;
      expect(() => respond({ ...h.event, senderFrame: {} }, SURF, 'g', 'token', { decision: 'allow' })).toThrow('Unauthorized');
      h.sender.executeJavaScript.mockImplementation(async (script: string) => (0, eval)(script));
      seed([surface(SURF, { type: 'pi' })]);
      await expect(handle(h.event, SURF, {})).rejects.toThrow('Unauthorized');
      seed([surface(SURF, { type: 'codex' })]);
      await expect(handle(h.event, SURF, { host: 'darwin', cwd: '/tmp' })).resolves.toEqual({});
    } finally { start.mockRestore(); delete (globalThis as any).window; }
  });

  it('distinguishes refusals from lost acknowledgments and rechecks the owner at steer handoff', async () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const steer = registeredIpc.handles.get(IPC_CHANNELS.NATIVE_STEER)!;
    const context = { generation: 'g', conversation: 'session' };
    const prompt = vi.spyOn(piNativeHost, 'prompt').mockImplementation(async (_id, _owner, _text, _images, _context, claim) => {
      claim!(); throw Error('Lost reply');
    });
    try {
      expect(await steer(h.event, 'pi', SURF, context, 'text')).toMatchObject({ written: true, error: 'Error: Lost reply' });
      prompt.mockImplementationOnce(async (_id, _owner, _text, _images, _context, claim) => {
        claim!(); throw new NativeRpcRejection('Rejected');
      });
      expect(await steer(h.event, 'pi', SURF, context, 'text')).toMatchObject({ written: true, rejected: true });
      prompt.mockImplementationOnce(async (_id, _owner, _text, _images, _context, claim) => {
        h.event.senderFrame = {}; claim!(); return 'queued';
      });
      expect(await steer(h.event, 'pi', SURF, context, 'text')).toMatchObject({ written: false, error: expect.stringContaining('Unauthorized') });
      expect(() => registeredIpc.handles.get(IPC_CHANNELS.NATIVE_COMMAND)!(h.event, 'pi', SURF, context, '/compact')).toThrow('Unauthorized');
    } finally { prompt.mockRestore(); }
  });

  it('fences recent conversations by frame, scope, provider and destination', async () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const destination = 'surf-99999999-2222-3333-4444-555555555555';
    const recent = registeredIpc.handles.get(IPC_CHANNELS.NATIVE_RECENT)!;
    const resume = registeredIpc.handles.get(IPC_CHANNELS.NATIVE_RESUME_RECENT)!;
    const context = { generation: 'g', conversation: 'session' };
    const load = vi.spyOn(piNativeHost, 'recent').mockResolvedValue([]);
    const open = vi.spyOn(piNativeHost, 'resumeRecent').mockImplementation(async (_id, _owner, _context, _session, authorize) => authorize());
    try {
      await expect(recent({ ...h.event, senderFrame: {} }, 'pi', SURF, context, false)).rejects.toThrow('Unauthorized');
      await expect(recent(h.event, 'pi', SURF, context, 'true')).rejects.toThrow('scope');
      expect(load).not.toHaveBeenCalled();
      await expect(recent(h.event, 'pi', SURF, context, false)).resolves.toEqual([]);
      h.sender.executeJavaScript.mockImplementation(async (script: string) => (0, eval)(script));
      const invoke = () => resume(h.event, 'pi', SURF, context, 'selected', destination);
      seed([surface(SURF, { type: 'pi' }), surface(destination, { type: 'codex' })]);
      await expect(invoke()).rejects.toThrow('Unauthorized');
      seed([surface(SURF, { type: 'pi' }), surface(destination, { type: 'pi' })]);
      await expect(invoke()).resolves.toBeUndefined();
    } finally { load.mockRestore(); open.mockRestore(); delete (globalThis as any).window; }
  });

  it('checks the destination provider in the desktop tree before an adjacent branch', async () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const destination = 'surf-99999999-2222-3333-4444-555555555555';
    const branch = vi.spyOn(codexNativeHost, 'branch').mockImplementation(async (_id, _owner, _request, authorize) => {
      await authorize(); return { generation: 'new', conversation: 'branch' };
    });
    try {
      const invoke = () => registeredIpc.handles.get(IPC_CHANNELS.NATIVE_BRANCH)!(h.event, 'codex', SURF, { destination, entryId: 'message' });
      h.sender.executeJavaScript.mockImplementation(async (script: string) => (0, eval)(script));
      seed([surface(SURF, { type: 'codex' }), surface(destination, { type: 'pi' })]);
      await expect(invoke()).rejects.toThrow('Unauthorized');
      seed([surface(SURF, { type: 'codex' }), surface(destination, { type: 'codex' })]);
      await expect(invoke()).resolves.toMatchObject({ conversation: 'branch' });
    } finally { branch.mockRestore(); delete (globalThis as any).window; }
  });

  it('rejects a foreign captured origin without consulting it for saved targets', async () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const start = vi.spyOn(piNativeHost, 'start').mockImplementation(async (_id, _owner, _target, authorize) => { await authorize(); return {} as any; });
    try {
      const handle = registeredIpc.handles.get(IPC_CHANNELS.PI_NATIVE_START)!;
      await expect(handle(h.event, SURF, { host: 'context', shell: 'pwsh', originSurfaceId: 'surf-99999999-2222-3333-4444-555555555555' })).rejects.toThrow('Unauthorized native Pi origin');
      await expect(handle(h.event, SURF, { host: 'windows', cwd: 'C:\\work' })).resolves.toEqual({});
    } finally { start.mockRestore(); }
  });

  it.each([
    [IPC_CHANNELS.BROWSER_VIEW_MOUNT, views.mountView, ['slot', 'https://example.test/', undefined]],
    [IPC_CHANNELS.BROWSER_VIEW_COMMAND, views.commandView, ['slot', { type: 'reload' }]],
    [IPC_CHANNELS.BROWSER_VIEW_LAYOUT, views.layoutView, ['slot', { mode: 'hidden' }]],
    [IPC_CHANNELS.BROWSER_VIEW_HIBERNATE, views.hibernateView, []],
    [IPC_CHANNELS.BROWSER_RETIRE_PROFILE, profiles.retire, []],
  ] as const)('gates %s on the exact desktop main frame', async (channel, operation, args) => {
    operation.mockClear();
    const h = owner(); registerIpcHandlers(h.manager as any);
    const handle = registeredIpc.handles.get(channel)!;
    expect(() => handle({ ...h.event, senderFrame: {} }, SURF)).toThrow('Unauthorized browser owner');
    const foreign = { ...h.sender, id: 99 };
    expect(() => handle({ sender: foreign, senderFrame: foreign.mainFrame }, SURF)).toThrow('Unauthorized browser owner');
    expect(() => handle(h.event, 42)).toThrow('Unauthorized browser owner');
    expect(operation).not.toHaveBeenCalled();
    await handle(h.event, SURF, ...args);
    expect(operation).toHaveBeenCalledExactlyOnceWith(h.sender, SURF, ...args);
    h.sender.isDestroyed = () => true;
    expect(() => handle(h.event, SURF)).toThrow('Unauthorized browser owner');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('does not register streamed Chrome or viewer IPC', () => {
    const h = owner(); registerIpcHandlers(h.manager as any);
    const channels = [...registeredIpc.handles.keys(), ...registeredIpc.events.keys()];
    expect(channels.filter((channel) => /^agent-(?:browser|viewer):/.test(channel))).toEqual([]);
  });
});
