// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NativePane from '../../src/renderer/components/NativeAgent/NativePane';
import { btwQuestion } from '../../src/renderer/components/NativeAgent/NativeBtw';
import type { NativeBtw } from '../../src/shared/native-agent';
import type { PiNativeBridge, PiNativeSnapshot } from '../../src/shared/pi-native-state';
import type { CodexBridge, CodexSnapshot } from '../../src/shared/codex-native-state';
import type { PaneId, SurfaceId, SurfaceRef, WorkspaceId, WorkspaceInfo } from '../../src/shared/types';
import { useStore } from '../../src/renderer/store';
import { findSurfaceOwner } from '../../src/renderer/store/split-utils';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';

const id = 'surf-btw-ui' as SurfaceId, paneId = 'pane-btw-ui' as PaneId, workspaceId = 'ws-btw-ui' as WorkspaceId;
const target = { host: 'darwin' as const, cwd: '/fixture' };
const completed = (): NativeBtw => ({ id: 'side', run: 'run-1', busy: false, movable: true, messages: [{ role: 'user', text: 'Side question' }, { role: 'assistant', text: '**Side** answer' }] });
let root: Root, container: HTMLDivElement, before: ReturnType<typeof useStore.getState>;
let provider: 'pi' | 'codex', surface: SurfaceRef, snapshot: PiNativeSnapshot | CodexSnapshot;
let bridge: PiNativeBridge & CodexBridge;
let publish: ((batch: unknown) => void) | undefined;
let seq: number;
const editor = () => container.querySelector<HTMLTextAreaElement>('.native-agent__composer textarea')!;
const drawer = () => container.querySelector('.native-btw');
async function mount() { await act(async () => root.render(React.createElement(NativePane, { surface, focused: true }))); }
async function input(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor(), text);
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(key: string) {
  await act(async () => editor().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}
async function submit(text: string) { await input(text); await key('Enter'); }
async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === label || button.textContent === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
}
async function changeBtw(btw?: NativeBtw) {
  snapshot = { ...snapshot, seq: ++seq, projection: { ...snapshot.projection, btw } } as typeof snapshot;
  const event = { type: 'btw', btw };
  await act(async () => publish?.({ surfaceId: id, generation: snapshot.generation, events: [{ seq, event }] }));
}
function setup(next: 'pi' | 'codex') {
  provider = next;
  surface = { id, type: provider, [provider === 'pi' ? 'piTarget' : 'codexTarget']: target };
  snapshot = provider === 'pi'
    ? { surfaceId: id, generation: 'generation', seq: 0, target, phase: 'live', projection: { entries: [{ id: 'main', complete: true, message: { role: 'assistant', content: 'Main answer' } }], busy: true, dialogs: [], conversation: 'main' } }
    : { surfaceId: id, generation: 'generation', seq: 0, target, phase: 'live', projection: { entries: [{ id: 'main', complete: true, message: { role: 'assistant', content: 'Main answer' } }], requests: [], subagents: [], threadId: 'main', turnId: 'turn' } };
  bridge = {
    attach: vi.fn(async () => snapshot), start: vi.fn(), stop: vi.fn(), prompt: vi.fn(), abort: vi.fn(),
    recent: vi.fn(async () => []), resumeRecent: vi.fn(), steer: vi.fn(async () => ({ written: true })),
    commands: vi.fn(async () => [{ name: 'btw', description: 'provider duplicate', source: 'extension' }]), command: vi.fn(), branch: vi.fn(),
    btw: vi.fn(async (_id, _context, request) => {
      if (request.op === 'ask') await changeBtw({ ...(snapshot.projection.btw ?? completed()), run: request.run ?? 'first-run', busy: true, movable: false });
      if (request.op === 'discard') await changeBtw();
      if (request.op === 'stop') await changeBtw({ ...snapshot.projection.btw!, busy: false });
    }),
    models: vi.fn(async () => []), setModel: vi.fn(), setThinking: vi.fn(), dialog: vi.fn(), answerQuestions: vi.fn(),
    configure: vi.fn(), respond: vi.fn(), switchThread: vi.fn(),
    inspectChild: vi.fn(async () => []), childAction: vi.fn(),
    modelPreferences: vi.fn(async () => ({ favorites: [], hidden: [], recent: [], remember: true, levels: {} })),
    onEvents: callback => { publish = callback as typeof publish; return () => { publish = undefined; }; },
  } as unknown as PiNativeBridge & CodexBridge;
  Object.defineProperty(window, 'wmux', { configurable: true, value: { piNative: bridge, codexNative: bridge } });
  useStore.setState({ workspaces: [{ id: workspaceId, splitTree: { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [surface] } } as WorkspaceInfo], activeWorkspaceId: workspaceId });
}
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  before = useStore.getState(); seq = 0;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  for (const workspace of useStore.getState().workspaces) {
    const visit = (node: WorkspaceInfo['splitTree']) => { if (node.type === 'leaf') node.surfaces.forEach(s => disposePiPresentation(s.id)); else node.children.forEach(visit); };
    visit(workspace.splitTree);
  }
  disposePiPresentation(id); useStore.setState(before, true); vi.restoreAllMocks();
});

describe.each(['pi', 'codex'] as const)('%s temporary BTW drawer', next => {
  beforeEach(() => setup(next));
  it('routes explicit /btw before a busy steer, never records parent input and fences follow-ups', async () => {
    await mount(); await submit('/btw Why?');
    expect(drawer()).toBeTruthy(); expect(bridge.btw).toHaveBeenCalledWith(id, expect.objectContaining({ conversation: 'main' }), { op: 'ask', text: 'Why?' });
    expect(bridge.prompt).not.toHaveBeenCalled(); expect(bridge.command).not.toHaveBeenCalled(); expect(bridge.steer).not.toHaveBeenCalled();
    expect(piPresentation(id).inputHistory).toBeUndefined(); expect(piPresentation(id).steers?.items).toHaveLength(0);
    await changeBtw(completed()); await submit('And then?');
    expect(bridge.btw).toHaveBeenLastCalledWith(id, expect.anything(), { op: 'ask', id: 'side', run: 'run-1', text: 'And then?' });
    expect(container.querySelector('.native-btw strong')?.textContent).toBe('BTW');
    expect(container.querySelector('.native-btw .native-agent__markdown strong')?.textContent).toBe('Side');
  });
  it('opens empty locally, preserves both drafts and minimizes with Escape rather than aborting Main', async () => {
    await mount(); await submit('/btw ');
    expect(drawer()).toBeTruthy(); expect(bridge.btw).not.toHaveBeenCalled();
    await input('Unsent side'); await key('Escape');
    expect(drawer()).toBeNull(); expect(container.querySelector('.native-btw__chip')).toBeTruthy();
    await input('Unsent main');
    await act(async () => container.querySelector<HTMLButtonElement>('.native-btw__chip')!.click());
    expect(editor().value).toBe('Unsent side'); expect(document.activeElement).toBe(editor());
    await key('Escape'); expect(editor().value).toBe('Unsent main');
    expect(bridge.abort).not.toHaveBeenCalled(); expect(bridge.stop).not.toHaveBeenCalled();
  });
  it('provides local completion while the provider catalog hangs, wins exact duplicates and stays explicit', async () => {
    vi.mocked(bridge.commands).mockImplementationOnce(() => new Promise(() => {}));
    await mount(); await act(async () => editor().focus()); await input('/bt');
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(container.querySelector('[role="option"]')?.textContent).toContain('/btw');
    await key('Enter'); expect(editor().value).toBe('/btw '); expect(drawer()).toBeNull();
    await key('Enter'); expect(drawer()).toBeTruthy(); expect(bridge.btw).not.toHaveBeenCalled();
    await key('Escape'); await act(async () => editor().focus()); await input('/bt');
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(container.querySelector('[role="option"]')?.textContent).not.toContain('provider duplicate');
    await key('Escape'); await input(''); vi.mocked(bridge.commands).mockRejectedValueOnce(Error('offline'));
    await input('/bt'); expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
  });
  it('never sends slash commands or images to the side or parent and keeps failed asks editable', async () => {
    await mount(); await submit('/btw '); await submit('/compact');
    expect(bridge.btw).not.toHaveBeenCalled(); expect(bridge.command).not.toHaveBeenCalled(); expect(bridge.prompt).not.toHaveBeenCalled();
    expect(editor().value).toBe('/compact'); expect(container.textContent).toContain('Slash commands are not available in BTW.');
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['image'], 'capture.png', { type: 'image/png' })], getData: () => '' } });
    await act(async () => editor().dispatchEvent(paste));
    expect(container.querySelector('.native-screenshot')).toBeNull(); expect(container.textContent).toContain('BTW accepts text only.');
    vi.mocked(bridge.btw).mockRejectedValueOnce(Error('Side unavailable'));
    await submit('Try once'); expect(editor().value).toBe('Try once'); expect(container.textContent).toContain('Side unavailable');
    expect(bridge.btw).toHaveBeenCalledTimes(1); expect(piPresentation(id).inputHistory).toBeUndefined();
  });
  it('retains a slash-shaped command question locally instead of losing it or forwarding it', async () => {
    await mount(); await submit('/btw /compact');
    expect(drawer()).toBeTruthy(); expect(editor().value).toBe('/compact');
    expect(bridge.btw).not.toHaveBeenCalled(); expect(bridge.command).not.toHaveBeenCalled(); expect(bridge.prompt).not.toHaveBeenCalled();
    expect(piPresentation(id).inputHistory).toBeUndefined();
  });
  it('keeps command questions in the side draft on refusal, without losing an earlier side draft', async () => {
    await mount(); await submit('/btw '); await input('Earlier draft'); await key('Escape');
    vi.mocked(bridge.btw).mockRejectedValueOnce(Error('No side'));
    await submit('/btw New question');
    expect(editor().value).toBe('New question\nEarlier draft'); expect(piPresentation(id).draft).toBe('');
    expect(piPresentation(id).inputHistory).toBeUndefined();
  });
  it('independently stops, expands, restores and explicitly discards the observed run', async () => {
    await mount(); await submit('/btw Ask');
    await click('Stop BTW'); expect(bridge.btw).toHaveBeenLastCalledWith(id, expect.anything(), { op: 'stop', id: 'side', run: 'first-run' });
    expect(bridge.abort).not.toHaveBeenCalled(); expect(drawer()).toBeTruthy();
    await click('Expand'); expect(container.querySelector('[data-btw-expanded]')).toBeTruthy();
    await click('Restore'); expect(container.querySelector('[data-btw-expanded]')).toBeNull();
    if (provider === 'codex') expect(container.querySelector('[aria-label="Move to new pane"]')).toBeNull();
    await click('Discard this temporary conversation');
    expect(bridge.btw).toHaveBeenLastCalledWith(id, expect.anything(), { op: 'discard', id: 'side', run: 'first-run' });
    expect(drawer()).toBeNull(); expect(container.querySelector('.native-btw__chip')).toBeNull();
  });
  it('keeps main image drafts and steer edits untouched when /btw cannot consume them', async () => {
    await mount();
    const p = piPresentation(id), images = [{ file: new File(['image'], 'main.png', { type: 'image/png' }), offset: 0 }];
    p.draft = '/btw Image question'; p.screenshots = images;
    await mount();
    await act(async () => container.querySelector('[role="textbox"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(p.screenshots).toBe(images); expect(p.draft).toBe('/btw Image question'); expect(drawer()).toBeNull();
    p.screenshots = undefined; p.draft = ''; await mount();
    await submit('Queued');
    const queue = p.steers!;
    await act(async () => queue.edit(queue.items[0]));
    const editing = queue.editing;
    await submit('/btw Side while editing');
    expect(queue.editing).toBe(editing); expect(queue.items[0].draft).toBe('Queued'); expect(p.draft).toBe('/btw Side while editing');
    expect(bridge.btw).not.toHaveBeenCalled(); expect(bridge.prompt).not.toHaveBeenCalled(); expect(bridge.command).not.toHaveBeenCalled();
  });
  it('does not steal focus from another pane when a side ask is acknowledged', async () => {
    let accept!: () => void;
    vi.mocked(bridge.btw).mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve(); }));
    await mount(); await submit('/btw Ask');
    const other = document.body.appendChild(document.createElement('textarea'));
    other.focus();
    await act(async () => accept());
    expect(document.activeElement).toBe(other);
    other.remove();
  });
  it('restores Main without stealing focus after a delayed discard', async () => {
    await mount(); await submit('/btw Ask'); await changeBtw(completed());
    let accept!: () => void;
    vi.mocked(bridge.btw).mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve(); }));
    await click('Discard this temporary conversation');
    const other = document.body.appendChild(document.createElement('textarea'));
    other.focus();
    await act(async () => root.render(React.createElement(NativePane, { surface, visible: true, focused: false })));
    await act(async () => accept());
    expect(drawer()).toBeNull();
    expect(document.activeElement).toBe(other);
    other.remove();
  });
  it('can stop an observed side run before its ask acknowledgement without clearing the stop lock', async () => {
    let accept!: () => void, stop!: () => void;
    vi.mocked(bridge.btw).mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve(); }));
    await mount(); await submit('/btw Ask');
    await changeBtw({ ...completed(), busy: true });
    vi.mocked(bridge.btw).mockImplementationOnce(() => new Promise(resolve => { stop = () => resolve(); }));
    await click('Stop BTW');
    await act(async () => accept());
    expect(piPresentation(id).btw?.pending).toBe('stop');
    await act(async () => stop()); expect(piPresentation(id).btw?.pending).toBeUndefined();
    expect(bridge.abort).not.toHaveBeenCalled();
  });
  it('survives remount with separate scroll, editor selection and drafts', async () => {
    await mount(); await submit('/btw Ask'); await changeBtw(completed()); await input('Keep side draft');
    editor().focus(); editor().setSelectionRange(3, 7);
    const state = piPresentation(id).btw!; state.chat.follow = false; state.chat.top = 47;
    piPresentation(id).draft = 'Keep main draft'; piPresentation(id).follow = false; piPresentation(id).top = 122;
    await act(async () => root.render(null));
    expect(state.chat.editorSelection).toMatchObject({ start: 3, end: 7 });
    expect(state.chat.editorFocused).toBe(true);
    await mount();
    expect(editor().value).toBe('Keep side draft'); expect(editor().selectionStart).toBe(3); expect(editor().selectionEnd).toBe(7);
    expect(document.activeElement).toBe(editor());
    expect(state.chat.top).toBe(47); expect(piPresentation(id).top).toBe(122);
    await key('Escape'); expect(editor().value).toBe('Keep main draft');
    expect(bridge.btw).toHaveBeenCalledTimes(1);
  });
  it('minimizes for Main questions, cannot reopen into approval ownership and discards on session change', async () => {
    await mount(); await submit('/btw Ask'); await input('Side remains');
    // Reattachment exercises the same authoritative priority state without provider actions.
    snapshot = { ...snapshot, seq: ++seq, projection: { ...snapshot.projection, ...(provider === 'pi'
      ? { dialogs: [{ id: 'dialog', kind: 'confirm', title: 'Main question?', message: 'Continue?' }] }
      : { requests: [{ kind: 'command', token: 'approval', threadId: 'main', turnId: 'turn', title: 'Run', summary: 'run', detail: 'details', choices: ['accept'] }] }) } } as typeof snapshot;
    await act(async () => root.render(null)); await mount();
    expect(drawer()).toBeNull(); expect(container.querySelector<HTMLButtonElement>('.native-btw__chip')?.disabled).toBe(true);
    expect(container.querySelector('.native-btw__chip')?.textContent).toContain('Main · Busy');
    expect(piPresentation(id).btw?.chat.draft).toBe('Side remains');
    snapshot = { ...snapshot, generation: 'other', seq: 0 } as typeof snapshot;
    await act(async () => root.render(null)); await mount();
    expect(piPresentation(id).btw).toBeUndefined(); expect(container.querySelector('.native-btw__chip')).toBeNull();
    expect(bridge.abort).not.toHaveBeenCalled();
  });
});

describe('Pi BTW Move', () => {
  beforeEach(() => setup('pi'));
  it('uses the right-hand native split, carries the side draft and leaves Main running', async () => {
    await mount(); await submit('/btw Ask'); await changeBtw(completed()); await input('Continue in new pane');
    piPresentation(id).draft = 'Main stays';
    vi.mocked(bridge.btw).mockImplementationOnce(async (_id, _context, request) => {
      expect(request.op).toBe('move');
      const owner = request.op === 'move' && findSurfaceOwner(useStore.getState().workspaces, request.destination as SurfaceId);
      expect(owner && owner.paneId).not.toBe(paneId);
      vi.mocked(bridge.attach).mockImplementation(async destination => destination === id ? snapshot as PiNativeSnapshot : {
        surfaceId: destination, generation: 'moved-generation', seq: 0, target, phase: 'live',
        projection: { busy: false, dialogs: [], entries: [], conversation: 'moved-conversation' },
      });
      return { generation: 'moved-generation', conversation: 'moved-conversation' };
    });
    await click('Move to new pane');
    const request = vi.mocked(bridge.btw).mock.calls.at(-1)![2];
    expect(request).toMatchObject({ op: 'move', id: 'side', run: 'run-1' });
    if (request.op !== 'move') throw Error('Expected Move');
    expect(piPresentation(request.destination).branchDraft?.draft?.text).toBe('Continue in new pane');
    expect(piPresentation(request.destination).startRevision).toBe(1);
    expect(piPresentation(request.destination).startError).toBeUndefined();
    expect(piPresentation(id).draft).toBe('Main stays'); expect(piPresentation(id).btw).toBeUndefined();
    const tree = useStore.getState().workspaces[0].splitTree;
    expect(tree.type).toBe('branch'); if (tree.type === 'branch') expect(tree.direction).toBe('horizontal');
    expect(bridge.abort).not.toHaveBeenCalled(); expect(bridge.stop).not.toHaveBeenCalled(); expect(bridge.prompt).not.toHaveBeenCalled();
  });
  it.each(['Move to new pane', 'Discard this temporary conversation'])('keeps new Main input while %s is pending', async label => {
    await mount(); await submit('/btw Ask'); await changeBtw(completed()); await input('Existing draft');
    let reject!: () => void;
    vi.mocked(bridge.btw).mockImplementationOnce(() => new Promise((_, fail) => { reject = () => fail(Error('Cancelled')); }));
    await click(label);
    expect(editor().closest('[inert]')).toBeTruthy();
    await click('Minimize (Esc)'); await submit('/btw more');
    expect(editor().value).toBe('/btw more'); expect(drawer()).toBeNull();
    expect(piPresentation(id).btw?.chat.draft).toBe('Existing draft');
    await act(async () => reject());
    expect(editor().value).toBe('/btw more');
  });
  it('retains the drawer and draft on a failed move and removes only its empty destination', async () => {
    await mount(); await submit('/btw Ask'); await changeBtw(completed()); await input('Do not lose');
    vi.mocked(bridge.btw).mockRejectedValueOnce(Error('Cannot move'));
    await click('Move to new pane');
    expect(drawer()).toBeTruthy(); expect(editor().value).toBe('Do not lose'); expect(container.textContent).toContain('Cannot move');
    expect(useStore.getState().workspaces[0].splitTree.type).toBe('leaf');
    expect(snapshot.projection.btw?.id).toBe('side');
  });
});

it('recognizes only the local exact /btw command boundary', () => {
  expect(btwQuestion('/btw')).toBe(''); expect(btwQuestion('/BTW Why?')).toBe('Why?');
  for (const text of ['/btween', 'hello /btw', '/usr/bin/btw', ' /btw']) expect(btwQuestion(text)).toBeUndefined();
});
