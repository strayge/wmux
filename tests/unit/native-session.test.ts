// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexBridge, CodexSnapshot } from '../../src/shared/codex-native-state';
import { nativeSurfaceFields, type NativeAgent, type NativeHistoryItem } from '../../src/shared/native-agent';
import type { PiNativeBridge, PiNativeSnapshot } from '../../src/shared/pi-native-state';
import type { PaneId, SurfaceId, SurfaceRef, WorkspaceId, WorkspaceInfo } from '../../src/shared/types';
import NativeSessionMenu from '../../src/renderer/components/NativeAgent/NativeSessionMenu';
import { changeNativeSession, nativeSessionFork, nativeSessionReady } from '../../src/renderer/components/NativeAgent/native-session';
import { resumeNative } from '../../src/renderer/components/NativeAgent/resume-native';
import { branchNative } from '../../src/renderer/components/NativeAgent/native-branch';
import { nativeContext, type SessionSnapshot } from '../../src/renderer/components/NativeAgent/native-context';
import { NativeSteers } from '../../src/renderer/components/NativeAgent/native-steers';
import { useStore } from '../../src/renderer/store';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';

vi.mock('../../src/renderer/components/NativeAgent/native-branch', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/renderer/components/NativeAgent/native-branch')>(), branchNative: vi.fn(async () => {}),
}));
const id = 'surf-session' as SurfaceId, workspaceId = 'ws-session' as WorkspaceId, paneId = 'pane-session' as PaneId;
const target = { host: 'darwin' as const, cwd: '/original' };
const item: NativeHistoryItem = { id: 'saved-other', title: 'Saved work', cwd: '/other', updatedAt: 12 };
const entries = [{ id: 'reply', complete: true, message: { role: 'assistant', content: 'Finished reply', stopReason: 'stop' } }];
let root: Root, host: HTMLDivElement;
let before: ReturnType<typeof useStore.getState>;
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

function fixture(provider: NativeAgent) {
  const fields = nativeSurfaceFields[provider];
  const surface: SurfaceRef = { id, type: provider, [fields.session]: 'saved-original', [fields.target]: target };
  useStore.setState({ workspaces: [{ id: workspaceId, splitTree: { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [surface] } } as WorkspaceInfo], activeWorkspaceId: workspaceId });
  let snapshot: SessionSnapshot = provider === 'pi'
    ? { surfaceId: id, generation: 'generation', seq: 0, phase: 'live', target, sessionFile: 'saved-original', projection: { busy: false, entries, dialogs: [], conversation: 'original' } }
    : { surfaceId: id, generation: 'generation', seq: 0, phase: 'live', target, sessionId: 'original', projection: { entries, requests: [], subagents: [], threadId: 'original' } };
  const replace = (session: string | null, cwd = target.cwd) => {
    snapshot = provider === 'pi'
      ? { ...snapshot as PiNativeSnapshot, generation: 'next', sessionFile: session, target: { ...target, cwd }, projection: { busy: false, entries: [], dialogs: [], conversation: 'next-conversation' } }
      : { ...snapshot as CodexSnapshot, generation: 'next', sessionId: session, target: { ...target, cwd }, projection: { entries: [], requests: [], subagents: [], threadId: session ?? 'next-conversation' } };
  };
  const bridge = {
    attach: vi.fn(async () => snapshot),
    resumeRecent: vi.fn(async (_id: string, _context: unknown, session: string, destination = id) => {
      replace(session, item.cwd); snapshot = { ...snapshot, surfaceId: destination };
    }),
    command: vi.fn(async () => { replace(null); }),
    switchThread: vi.fn(async (_id: string, _generation: string, action: string) => { replace(action === 'fork' ? 'forked' : null); }),
    start: vi.fn(), stop: vi.fn(),
  };
  return { provider, surface, bridge: bridge as unknown as PiNativeBridge & CodexBridge, mocks: bridge, current: () => snapshot, replace, fields };
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === label || button.getAttribute('aria-label') === label)!;
const click = (label: string) => act(async () => button(label).click());
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  before = useStore.getState();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  disposePiPresentation(id);
  useStore.setState(before, true);
  vi.restoreAllMocks();
});

describe.each(['pi', 'codex'] as const)('%s session parity', provider => {
  it('exposes an accessible explicit menu, restores focus on Escape and browses without starting a runtime', async () => {
    const f = fixture(provider), browse = vi.fn();
    await act(async () => root.render(React.createElement(NativeSessionMenu, {
      provider, bridge: f.bridge, snapshot: f.current(), visible: true, onBrowse: browse,
    })));
    expect(f.mocks.attach).not.toHaveBeenCalled(); expect(f.mocks.start).not.toHaveBeenCalled();
    const trigger = button('Session actions');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    await click('Session actions');
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(['New session', 'Resume conversation', 'Fork current session']);
    expect(document.activeElement).toBe(button('New session'));
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(document.activeElement).toBe(button('Resume conversation'));
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('[role="menu"]')).toBeNull(); expect(document.activeElement).toBe(trigger);
    await click('Session actions'); await click('Resume conversation');
    expect(browse).toHaveBeenCalledOnce(); expect(f.mocks.attach).not.toHaveBeenCalled();
    expect(f.mocks.command).not.toHaveBeenCalled(); expect(f.mocks.switchThread).not.toHaveBeenCalled();
  });

  it.each(['text', 'image'])('refuses New, Fork and occupied Resume without consuming a %s draft', async kind => {
    const f = fixture(provider), p = piPresentation(id);
    if (kind === 'text') p.draft = 'unsent';
    else p.screenshots = [{ file: new File(['image'], 'screenshot.png'), offset: 0 }];
    const screenshots = p.screenshots;
    await changeNativeSession(provider, f.bridge, id, f.current(), 'new');
    await changeNativeSession(provider, f.bridge, id, f.current(), 'fork');
    await resumeNative(provider, f.bridge, id, nativeContext(f.current()), item);
    expect(p.draft).toBe(kind === 'text' ? 'unsent' : ''); expect(p.screenshots).toBe(screenshots);
    expect(p.promptNotice).toEqual({ key: 'native.sessionDraft' });
    expect(f.mocks.command).not.toHaveBeenCalled(); expect(f.mocks.switchThread).not.toHaveBeenCalled();
    expect(branchNative).not.toHaveBeenCalled(); expect(f.mocks.resumeRecent).not.toHaveBeenCalled();
    expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [f.surface] });
  });

  it('replaces an occupied idle conversation in the same surface and pins only the confirmed session and folder', async () => {
    const f = fixture(provider), original = f.current();
    piPresentation(id).startError = 'Previous startup notice';
    await resumeNative(provider, f.bridge, id, nativeContext(original), item);
    expect(f.mocks.resumeRecent).toHaveBeenCalledExactlyOnceWith(id, nativeContext(original), item.id, id);
    const tree = useStore.getState().workspaces[0].splitTree;
    expect(tree).toMatchObject({ surfaces: [{ id, [f.fields.session]: item.id, [f.fields.target]: { ...target, cwd: item.cwd }, cwd: item.cwd }] });
    if (tree.type === 'leaf') expect(tree.surfaces).toHaveLength(1);
    expect(f.mocks.start).not.toHaveBeenCalled();
    expect(piPresentation(id)).toMatchObject({ startMode: 'restore', startPending: false, branching: false, startError: 'Previous startup notice' });
  });

  it('resumes into a sibling tab without consuming a draft in an empty tab', async () => {
    const f = fixture(provider), p = piPresentation(id);
    delete f.surface[f.fields.session]; f.replace(null);
    p.draft = 'keep this draft';
    p.screenshots = [{ file: new File(['image'], 'screenshot.png'), offset: 0 }];
    const screenshots = p.screenshots;
    await resumeNative(provider, f.bridge, id, nativeContext(f.current()), item);
    const tree = useStore.getState().workspaces[0].splitTree;
    expect(tree.type).toBe('leaf');
    if (tree.type !== 'leaf') throw Error('Expected sibling tabs');
    const destination = tree.surfaces.find(surface => surface.id !== id)!;
    expect(tree.surfaces).toHaveLength(2);
    expect(destination).toMatchObject({ type: provider, cwd: item.cwd, [f.fields.session]: item.id, [f.fields.target]: { ...target, cwd: item.cwd } });
    expect(p.draft).toBe('keep this draft'); expect(p.screenshots).toBe(screenshots);
    expect(p.startPending).toBeUndefined();
    disposePiPresentation(destination.id);
  });

  it('keeps the original handle and folder when resume fails and does not retry or create a fresh conversation', async () => {
    const f = fixture(provider);
    f.mocks.resumeRecent.mockRejectedValueOnce(Error('authorization changed'));
    await resumeNative(provider, f.bridge, id, nativeContext(f.current()), item);
    expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [f.surface] });
    expect(f.mocks.resumeRecent).toHaveBeenCalledTimes(1); expect(f.mocks.start).not.toHaveBeenCalled();
    expect(piPresentation(id).promptNotice).toEqual({ key: 'native.history.unavailable' });
  });

  it('rechecks draft and context after an asynchronous attachment, before issuing Resume', async () => {
    const f = fixture(provider), gate = deferred<SessionSnapshot>();
    f.mocks.attach.mockReturnValueOnce(gate.promise);
    const resume = resumeNative(provider, f.bridge, id, nativeContext(f.current()), item);
    piPresentation(id).draft = 'typed while attaching'; gate.resolve(f.current()); await resume;
    expect(f.mocks.resumeRecent).not.toHaveBeenCalled(); expect(piPresentation(id).draft).toBe('typed while attaching');
    piPresentation(id).draft = '';
    const old = nativeContext(f.current()); f.replace('changed');
    await resumeNative(provider, f.bridge, id, old, item);
    expect(f.mocks.resumeRecent).not.toHaveBeenCalled();
  });

  it('uses the existing explicit New API and releases the previous saved handle only after confirmation', async () => {
    const f = fixture(provider), original = f.current();
    f.surface.cwd = '/surface-folder'; piPresentation(id).startError = 'Previous startup notice';
    await changeNativeSession(provider, f.bridge, id, original, 'new');
    if (provider === 'pi') expect(f.mocks.command).toHaveBeenCalledExactlyOnceWith(id, nativeContext(original), '/new');
    else expect(f.mocks.switchThread).toHaveBeenCalledExactlyOnceWith(id, original.generation, 'new', undefined);
    expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [{ id, cwd: '/surface-folder', [f.fields.session]: undefined, [f.fields.target]: target }] });
    expect(piPresentation(id).startError).toBe('');
    expect(f.mocks.start).not.toHaveBeenCalled();
  });

  it('uses only supported complete-conversation forks and leaves existing entry forks separate', async () => {
    const f = fixture(provider), original = f.current();
    await changeNativeSession(provider, f.bridge, id, original, 'fork');
    if (provider === 'pi') expect(branchNative).toHaveBeenCalledExactlyOnceWith(provider, f.bridge, id, target, nativeContext(original), 'reply', false);
    else expect(f.mocks.switchThread).toHaveBeenCalledExactlyOnceWith(id, original.generation, 'fork', 'original');
    expect(f.mocks.resumeRecent).not.toHaveBeenCalled();
  });

  it('shares transition eligibility without treating unsent drafts as pending work', async () => {
    const f = fixture(provider), p = piPresentation(id), current = f.current();
    p.draft = 'unsent';
    expect(nativeSessionReady(current, p)).toBe(true);
    for (const key of ['promptPending', 'branching', 'startPending'] as const) {
      p[key] = true; expect(nativeSessionReady(current, p)).toBe(false); p[key] = false;
    }
    p.commandPending = { name: 'compact', generation: current.generation, draftEdited: false };
    expect(nativeSessionReady(current, p)).toBe(false); p.commandPending = undefined;
    p.dialogs.set('answer', { value: 'keep', pending: true }); expect(nativeSessionReady(current, p)).toBe(false); p.dialogs.clear();
    p.steers = new NativeSteers(id, p);
    const queued = { id: 1, draft: 'queued', due: 0 };
    p.steers.items.push(queued); expect(nativeSessionReady(current, p)).toBe(false); p.steers.items.length = 0;
    p.steers.editing = { item: queued, saved: { draft: 'unsent' } };
    expect(nativeSessionReady(current, p)).toBe(false); p.steers.editing = undefined;
    if ('busy' in current.projection) {
      current.projection.queuedMessages = ['queued by Pi'];
      expect(nativeSessionReady(current, p)).toBe(false); current.projection.queuedMessages = [];
    }
    for (const status of ['accepted', 'active'] as const) {
      current.projection.subagents = [{ id: 'child', status }];
      expect(nativeSessionReady(current, p)).toBe(false);
    }
    await changeNativeSession(provider, f.bridge, id, current, 'new');
    await resumeNative(provider, f.bridge, id, nativeContext(current), item);
    expect(f.mocks.command).not.toHaveBeenCalled(); expect(f.mocks.switchThread).not.toHaveBeenCalled();
    expect(f.mocks.resumeRecent).not.toHaveBeenCalled();
  });

  it('holds metadata and blocks duplicate actions until a transition settles', async () => {
    const f = fixture(provider), p = piPresentation(id), gate = deferred<void>();
    const settle = async () => { await gate.promise; f.replace(null); };
    if (provider === 'pi') f.mocks.command.mockImplementationOnce(settle);
    else f.mocks.switchThread.mockImplementationOnce(settle);
    p.metadataToken = 7;
    const change = changeNativeSession(provider, f.bridge, id, f.current(), 'new');
    expect(p).toMatchObject({ startPending: true, branching: true, startOwner: workspaceId, metadataToken: 8 });
    expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [f.surface] });
    await changeNativeSession(provider, f.bridge, id, f.current(), 'new');
    await resumeNative(provider, f.bridge, id, nativeContext(f.current()), item);
    gate.resolve(); await change;
    expect(f.mocks.command.mock.calls.length + f.mocks.switchThread.mock.calls.length).toBe(1);
    expect(f.mocks.resumeRecent).not.toHaveBeenCalled();
    expect(p).toMatchObject({ startPending: false, branching: false, startRevision: 1, startMode: 'new' });
  });

  it('reports confirmation failures before notifying the settled presentation', async () => {
    const f = fixture(provider), p = piPresentation(id), notices: unknown[] = [];
    p.onPromptSettled = () => notices.push(p.promptNotice);
    if (provider === 'pi') f.mocks.command.mockImplementationOnce(async () => {});
    else f.mocks.switchThread.mockImplementationOnce(async () => {});
    await changeNativeSession(provider, f.bridge, id, f.current(), 'new');
    expect(p.promptNotice).toBe('Error: Conversation did not change');
    expect(notices.at(-1)).toBe(p.promptNotice);
    expect(p).toMatchObject({ startPending: false, branching: false });
    expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [f.surface] });
  });

  it('does not pin a confirmed session into a replaced presentation', async () => {
    const f = fixture(provider), gate = deferred<SessionSnapshot>();
    f.mocks.attach.mockReturnValueOnce(gate.promise);
    const change = changeNativeSession(provider, f.bridge, id, f.current(), 'new');
    disposePiPresentation(id);
    const replacement = piPresentation(id);
    gate.resolve(f.current()); await change;
    expect(replacement.startMode).toBeUndefined();
    expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [f.surface] });
  });
});

it('does not present a Pi trailing prompt or incomplete/tool-call reply as a complete-conversation fork', () => {
  const f = fixture('pi'), snapshot = f.current();
  snapshot.projection.entries = [{ id: 'user', complete: true, message: { role: 'user', content: 'unanswered' } }];
  expect(nativeSessionFork(snapshot)).toBeUndefined();
  snapshot.projection.entries = [{ id: 'assistant', complete: false, message: { role: 'assistant', content: 'partial', stopReason: 'stop' } }];
  expect(nativeSessionFork(snapshot)).toBeUndefined();
});
