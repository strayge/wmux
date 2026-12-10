// @vitest-environment jsdom
import React, { act } from 'react';
import { crc32, deflateSync } from 'node:zlib';
import CommandPalette from '../../src/renderer/components/CommandPalette/CommandPalette';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PiNativePane, { piImageSource } from '../../src/renderer/components/PiNative/PiNativePane';
import { attachPi } from '../../src/renderer/components/PiNative/attach-pi';
import { openNativePi, pinPiTarget, startNativePi } from '../../src/renderer/components/PiNative/open-pi';
import { useStore } from '../../src/renderer/store';
import { piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import { killSurfacePty } from '../../src/renderer/store/pty-teardown';
import { isEditableTarget } from '../../src/renderer/hooks/shortcut-target';
import type { PiNativeBatch, PiNativeBridge, PiNativeSnapshot } from '../../src/shared/pi-native-state';
import type { PaneId, SurfaceId, WorkspaceId, SurfaceRef } from '../../src/shared/types';

const ws = 'ws-test' as WorkspaceId;
const pane = 'pane-test' as PaneId;
const surface = (id = 'surf-pi'): SurfaceRef => ({ id: id as SurfaceId, type: 'pi' });
const snapshot = (id = 'surf-pi', seq = 0): PiNativeSnapshot => ({ surfaceId: id, generation: 'g', seq, phase: 'live', projection: { busy: true, entries: [{ id: 'm', complete: true, message: { role: 'assistant', content: '**original** [link](https://example.com) <script>bad()</script> ![no](file:///secret)' } }], dialogs: [] } });
function fake() {
  const listeners = new Set<(b: PiNativeBatch) => void>();
  const bridge: PiNativeBridge = {
    start: vi.fn(async id => snapshot(id)), attach: vi.fn(async id => snapshot(id)),
    prompt: vi.fn(async () => 'queued' as const), abort: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    models: vi.fn(async () => [{ id: 'model', provider: 'provider' }]), setModel: vi.fn(async () => ({ id: 'model', provider: 'provider' })),
    dialog: vi.fn(async () => {}), onEvents: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { bridge, listeners, emit: (b: PiNativeBatch) => listeners.forEach(l => l(b)) };
}
let root: Root;
let container: HTMLDivElement;
let rpc: ReturnType<typeof fake>;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  rpc = fake();
  (window as any).wmux = { piNative: rpc.bridge };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  useStore.setState({ workspaces: [{ id: ws, title: 'Test', splitTree: { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [{ id: 'surf-terminal' as SurfaceId, type: 'terminal', launchShell: 'wsl.exe -d Ubuntu', currentCwd: '/work' }] } }], activeWorkspaceId: ws });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); killSurfacePty(surface()); });
const mount = async (id = 'surf-pi') => act(async () => root.render(React.createElement(PiNativePane, { surface: surface(id), bridge: rpc.bridge })));
const button = (text: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === text)!;
const click = async (text: string) => act(async () => button(text).click());
async function draft(value: string) {
  await act(async () => {
    const el = container.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('native Pi surface', () => {
  it.each(['select', 'confirm', 'input', 'editor'])('routes inline %s answers to the owning pane without focus theft', async method => {
    vi.mocked(rpc.bridge.attach).mockImplementation(async id => ({ ...snapshot(id), projection: { ...snapshot(id).projection, busy: false, dialogs: [{ type: 'extension_ui_request', id: 'question', method, title: '<script>Question</script>', message: 'Confirm?', options: ['First', 'Second'], prefill: 'line one\nline two' }] } }));
    const focus = document.createElement('input'); document.body.append(focus); focus.focus();
    await act(async () => root.render(React.createElement(React.Fragment, null, React.createElement(PiNativePane, { surface: surface(), bridge: rpc.bridge }), React.createElement(PiNativePane, { surface: surface('surf-other'), bridge: rpc.bridge }))));
    expect(document.activeElement).toBe(focus); expect(container.querySelector('dialog')).toBeNull(); expect(container.querySelector('script')).toBeNull();
    expect(button('Stop').disabled).toBe(false);
    if (method === 'editor') {
      const editor = container.querySelector<HTMLTextAreaElement>('[aria-label="Edit answer"]')!;
      expect(editor.value).toBe('line one\nline two');
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); editor.dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
    }
    await click(method === 'confirm' ? 'Yes' : 'Submit');
    expect(rpc.bridge.dialog).toHaveBeenCalledExactlyOnceWith('surf-pi', 'g', 'question', method === 'confirm' ? { confirmed: true } : { value: method === 'select' ? 'First' : method === 'editor' ? 'line one\nline two' : '' });
    expect(container.textContent).toContain('consumption is not acknowledged');
    focus.remove(); killSurfacePty(surface('surf-other'));
  });
  it('Stop aborts a question outside a run; local notices neither answer nor overwrite the composer', async () => {
    const initial = snapshot(); initial.projection.busy = false; initial.projection.dialogs = [{ type: 'extension_ui_request', id: 'q', method: 'input' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount(); await draft('human draft');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'extension_ui_request', method: 'notify', message: '<script>private notification</script>' } },
      { seq: 2, event: { type: 'extension_ui_request', method: 'setStatus', statusKey: 'key', statusText: '<b>plain status</b>' } },
      { seq: 3, event: { type: 'extension_ui_request', method: 'set_editor_text', text: 'overwrite' } },
    ] }));
    expect(container.textContent).toContain('<script>private notification</script>'); expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('<b>plain status</b>'); expect(piPresentation('surf-pi').draft).toBe('human draft');
    expect(rpc.bridge.dialog).not.toHaveBeenCalled(); await click('Stop');
    expect(rpc.bridge.abort).toHaveBeenCalledWith('surf-pi'); expect(rpc.bridge.stop).not.toHaveBeenCalled();
  });
  it('keeps partial dialog edits on remount and cancels explicitly without approval', async () => {
    const initial = snapshot(); initial.projection.dialogs = [{ type: 'extension_ui_request', id: 'q', method: 'editor', prefill: 'initial' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    piPresentation('surf-pi').dialogs.get('g:q')!.value = 'partial\nedit';
    await act(async () => root.render(null)); await mount();
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit answer"]')!.value).toBe('partial\nedit');
    await click('Cancel'); expect(rpc.bridge.dialog).toHaveBeenCalledWith('surf-pi', 'g', 'q', { cancelled: true });
  });
  it('only explicit open launches; generic duplicate/reopen preserves target but no process/handle', async () => {
    const id = openNativePi(ws, pane)!;
    await act(async () => {});
    expect(rpc.bridge.start).toHaveBeenCalledWith(id, { host: 'context', shell: 'wsl.exe -d Ubuntu', cwd: '/work', originSurfaceId: 'surf-terminal' }, {});
    pinPiTarget({ ...snapshot(id), target: { host: 'wsl', distro: 'Ubuntu', cwd: '/work' } });
    useStore.getState().updateSurface(ws, pane, id, { piSessionFile: '/old/session' });
    const duplicate = useStore.getState().duplicateSurface(ws, pane, id)!;
    const tree = useStore.getState().workspaces[0].splitTree;
    if (tree.type !== 'leaf') throw Error('leaf');
    expect(tree.surfaces.find(s => s.id === duplicate)).toMatchObject({ piTarget: { host: 'wsl', distro: 'Ubuntu', cwd: '/work' } });
    expect(tree.surfaces.find(s => s.id === duplicate)?.piSessionFile).toBeUndefined();
    useStore.getState().closeSurface(ws, pane, duplicate);
    useStore.getState().reopenClosedSurface(ws, pane);
    expect(rpc.bridge.start).toHaveBeenCalledTimes(1);
  });
  it('refuses locked and vanished destinations without launching', () => {
    useStore.getState().setPaneLocked(ws, pane, true);
    expect(openNativePi(ws, pane)).toBeNull();
    expect(openNativePi(ws, 'missing' as PaneId)).toBeNull();
    expect(rpc.bridge.start).not.toHaveBeenCalled();
  });
  it('pins late target at the current location and retains presentation until destructive close', () => {
    const id = useStore.getState().addSurface(ws, pane, 'pi')!;
    const state = piPresentation(id); state.draft = 'keep'; state.follow = false; state.top = 120; state.expanded.add('thinking');
    const tree = useStore.getState().workspaces[0].splitTree;
    if (tree.type !== 'leaf') throw Error('leaf');
    useStore.getState().updateSplitTree(ws, { ...tree, paneId: 'pane-moved' as PaneId });
    pinPiTarget({ ...snapshot(id), target: { host: 'windows', cwd: 'C:/work' } });
    const moved = useStore.getState().workspaces[0].splitTree;
    expect(moved.type === 'leaf' && moved.surfaces.find(s => s.id === id)?.piTarget).toEqual({ host: 'windows', cwd: 'C:/work' });
    expect(piPresentation(id)).toBe(state);
    killSurfacePty({ id, type: 'pi' }); expect(piPresentation(id).draft).toBe('');
  });
  it('buffers initial events, discards covered sequences, reattaches gaps and cleans listeners', async () => {
    let resolve!: (s: PiNativeSnapshot) => void;
    vi.mocked(rpc.bridge.attach).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const publish = vi.fn(); const off = attachPi(rpc.bridge, 'surf-pi', publish, vi.fn());
    rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'agent_settled' } }] });
    resolve(snapshot()); await Promise.resolve();
    expect(publish.mock.lastCall?.[0].seq).toBe(1);
    expect(publish.mock.lastCall?.[0].projection.busy).toBe(false);
    vi.mocked(rpc.bridge.attach).mockResolvedValue(snapshot('surf-pi', 3));
    rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 3, event: { type: 'agent_settled' } }] });
    await Promise.resolve(); expect(publish.mock.lastCall?.[0].seq).toBe(3);
    off(); expect(rpc.listeners.size).toBe(0); expect(rpc.bridge.stop).not.toHaveBeenCalled();
  });
  it('isolates two actual documents; unmount only unsubscribes; remount keeps draft/expansion', async () => {
    await act(async () => root.render(React.createElement(React.Fragment, null, ...['surf-pi', 'surf-other'].map(id => React.createElement(PiNativePane, { key: id, surface: surface(id), bridge: rpc.bridge })))));
    expect(rpc.listeners.size).toBe(2);
    await act(async () => rpc.emit({ surfaceId: 'surf-other', generation: 'g', events: [{ seq: 1, event: { type: 'message_start', message: { role: 'user', content: 'other only' } } }] }));
    const sections = container.querySelectorAll('section');
    expect(sections[0].textContent).not.toContain('other only'); expect(sections[1].textContent).toContain('other only');
    await act(async () => root.render(null)); expect(rpc.listeners.size).toBe(0); expect(rpc.bridge.stop).not.toHaveBeenCalled();
    piPresentation('surf-pi').draft = 'retained'; await mount(); expect(container.querySelector('textarea')?.value).toBe('retained');
  });
  it('copies original Markdown, sanitizes completed output and restricts images', async () => {
    const unsafe = snapshot();
    unsafe.projection.entries.push({ id: 'unsafe', complete: true, message: { role: 'assistant', content: '[file](file:///secret) [script](javascript:alert(1)) <img src="https://tracker.test/x" onerror="bad()">' } });
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(unsafe);
    await mount(); await click('Copy Markdown');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(snapshot().projection.entries[0].message.content);
    expect(container.querySelector('script,img')).toBeNull();
    expect(container.querySelector('a[href^="file:"],a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(container.querySelector('.pi-native__markdown strong')?.textContent).toBe('original');
    expect(piImageSource({ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' })).toBeUndefined();
    expect(piImageSource({ type: 'image', mimeType: 'image/png', data: 'AAAA' })).toBe('data:image/png;base64,AAAA');
    expect(piImageSource({ type: 'image', mimeType: 'image/png', data: 'bad<script>' })).toBeUndefined();
  });
  it('sends steering, handles acceptance/rejection without losing draft, aborts not stops, selects models', async () => {
    await mount(); await draft('steer'); await click('Send');
    expect(rpc.bridge.prompt).toHaveBeenCalledWith('surf-pi', 'steer'); expect(container.textContent).toContain('Accepted: queued');
    expect(container.querySelector('textarea')?.value).toBe('');
    vi.mocked(rpc.bridge.prompt).mockRejectedValueOnce(Error('rejected')); await draft('keep'); await click('Send');
    expect(container.querySelector('textarea')?.value).toBe('keep'); expect(container.textContent).toContain('rejected');
    vi.mocked(rpc.bridge.prompt).mockResolvedValueOnce('handled'); await click('Send'); expect(container.textContent).toContain('Accepted: handled');
    await click('Stop'); expect(rpc.bridge.abort).toHaveBeenCalledWith('surf-pi'); expect(rpc.bridge.stop).not.toHaveBeenCalled();
    await click('Models');
    await act(async () => { const select = container.querySelector('select')!; select.value = 'provider/model'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(rpc.bridge.setModel).toHaveBeenCalledWith('surf-pi', 'provider', 'model');
  });
  it('retains model-action errors across unrelated streamed output', async () => {
    await mount(); await click('Models');
    vi.mocked(rpc.bridge.setModel).mockRejectedValueOnce(Error('Model selection failed'));
    await act(async () => {
      const select = container.querySelector('select')!;
      select.value = 'provider/model'; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('Model selection failed');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_start', message: { role: 'assistant', content: [] } } },
      { seq: 2, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Unrelated output' } } },
    ] }));
    expect(container.textContent).toContain('Unrelated output'); expect(container.textContent).toContain('Model selection failed');
    piPresentation('surf-pi').startRevision = (piPresentation('surf-pi').startRevision ?? 0) + 1;
    await mount(); expect(container.textContent).not.toContain('Model selection failed');
  });
  it('updates one stable tool result and keeps thinking collapsed', async () => {
    await mount();
    const events = [
      { type: 'message_start', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'reasoning' }, { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'file.ts' } }] } },
      { type: 'tool_execution_start', toolCallId: 'call', toolName: 'read', args: { path: 'file.ts' } },
      { type: 'tool_execution_update', toolCallId: 'call', partialResult: { content: [{ type: 'text', text: 'partial' }] } },
      { type: 'tool_execution_end', toolCallId: 'call', result: { content: [{ type: 'text', text: 'complete' }] } },
      { type: 'message_end', message: { role: 'toolResult', toolCallId: 'call', content: [{ type: 'text', text: 'complete' }] } },
    ];
    for (let i = 0; i < events.length; i++) await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: i + 1, event: events[i] }] }));
    expect(container.querySelectorAll('[data-entry="tool:call"]')).toHaveLength(1);
    expect(container.querySelector('[data-entry="tool:call"]')?.textContent).toContain('complete');
    expect(container.querySelector('details')?.open).toBe(false);
    expect(container.textContent).toContain('file.ts');
  });
  it('unfollows on upward scroll, ignores hidden measurements and jumps to latest', async () => {
    await mount();
    const el = container.querySelector('.pi-native__log') as HTMLElement;
    Object.defineProperties(el, { clientHeight: { configurable: true, value: 300 }, scrollHeight: { configurable: true, value: 2000 } });
    await act(async () => { el.scrollTop = 100; el.dispatchEvent(new Event('scroll', { bubbles: true })); });
    expect(piPresentation('surf-pi').follow).toBe(false); expect(button('Jump to latest')).toBeTruthy();
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 0 });
    await act(async () => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll', { bubbles: true })); });
    expect(piPresentation('surf-pi').top).toBe(100);
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 300 });
    await click('Jump to latest'); expect(el.scrollTop).toBe(2000); expect(piPresentation('surf-pi').follow).toBe(true);
  });
  it('serializes prompt acceptance and does not erase edits made while awaiting it', async () => {
    await mount();
    let resolve!: (value: 'started') => void;
    vi.mocked(rpc.bridge.prompt).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await draft('first'); await click('Send');
    await act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(rpc.bridge.prompt).toHaveBeenCalledTimes(1);
    await draft('new draft');
    await act(async () => resolve('started'));
    expect(container.querySelector('textarea')?.value).toBe('new draft');
    expect(container.textContent).toContain('Accepted: started');
  });
  it('keeps unused recreated surfaces inactive and uses an explicit start', async () => {
    useStore.getState().updateSplitTree(ws, { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [surface()] });
    vi.mocked(rpc.bridge.attach).mockRejectedValueOnce(Error('No runtime'));
    await mount(); expect(rpc.bridge.start).not.toHaveBeenCalled();
    await click('Start Native Pi'); expect(rpc.bridge.start).toHaveBeenCalledWith('surf-pi', { host: 'context', shell: undefined }, {});
  });
  it('keeps startup pending/errors across remount and recovers without stale notices', async () => {
    useStore.getState().updateSplitTree(ws, { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [surface()] });
    vi.mocked(rpc.bridge.attach).mockRejectedValue(Error('No runtime'));
    await mount();
    let reject!: (e: Error) => void;
    vi.mocked(rpc.bridge.start).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    await click('Start Native Pi');
    await act(async () => root.render(null)); await mount();
    expect(button('Start Native Pi').disabled).toBe(true);
    await act(async () => reject(Error('Synthetic startup error')));
    await act(async () => root.render(null)); await mount();
    expect(container.textContent).toContain('Synthetic startup error'); expect(button('Retry')).toBeTruthy(); expect(button('Start new')).toBeTruthy();
    vi.mocked(rpc.bridge.start).mockResolvedValue(snapshot()); vi.mocked(rpc.bridge.attach).mockResolvedValue(snapshot());
    await click('Start new'); expect(container.textContent).not.toContain('Synthetic startup error'); expect(button('Send').disabled).toBe(true);
  });
  it('ignores a late start after destructive disposal without touching its replacement', async () => {
    useStore.getState().updateSplitTree(ws, { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [surface()] });
    let resolve!: (s: PiNativeSnapshot) => void;
    vi.mocked(rpc.bridge.start).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    let pending!: Promise<void>;
    await act(async () => { pending = startNativePi('surf-pi', 'new', undefined, rpc.bridge); });
    killSurfacePty(surface()); const replacement = piPresentation('surf-pi'); replacement.startError = 'replacement';
    await act(async () => { resolve({ ...snapshot(), target: { host: 'windows', cwd: 'C:/late' }, sessionFile: null }); await pending; });
    expect(replacement.startError).toBe('replacement'); expect(rpc.bridge.stop).toHaveBeenCalledTimes(1);
  });
  it.each(['success', 'rejection', 'edited'] as const)('reconciles deferred acceptance after remount: %s', async outcome => {
    await mount();
    let resolve!: (value: 'started') => void;
    let reject!: (error: Error) => void;
    vi.mocked(rpc.bridge.prompt).mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
    await draft('pending draft');
    await click('Send');
    await act(async () => root.render(null));
    await mount();
    expect(button('Send').disabled).toBe(true);
    await click('Send');
    await act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(rpc.bridge.prompt).toHaveBeenCalledTimes(1);
    if (outcome === 'edited') await draft('new edit');
    await act(async () => { if (outcome === 'rejection') reject(Error('provider rejected')); else resolve('started'); });
    expect(container.querySelector('textarea')?.value).toBe(outcome === 'success' ? '' : outcome === 'edited' ? 'new edit' : 'pending draft');
    expect(container.textContent).toContain(outcome === 'rejection' ? 'provider rejected' : 'Accepted: started');
    expect(piPresentation('surf-pi').promptPending).toBe(false);
    if (outcome !== 'success') expect(button('Send').disabled).toBe(false);
  });
  it('does not resurrect a destructively closed presentation on late acceptance', async () => {
    await mount();
    let resolve!: (value: 'started') => void;
    vi.mocked(rpc.bridge.prompt).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await draft('pending'); await click('Send');
    const old = piPresentation('surf-pi');
    await act(async () => root.render(null));
    killSurfacePty(surface());
    await act(async () => resolve('started'));
    const fresh = piPresentation('surf-pi');
    expect(fresh).not.toBe(old);
    expect(fresh.promptNotice).toBeUndefined();
    expect(fresh.draft).toBe('');
  });
  it('renders empty assistant failures and aborts as escaped text without disabling Stop', async () => {
    const failed = snapshot();
    failed.projection.entries = [
      { id: 'error', complete: true, message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Auth failed <img src=x>' } },
      { id: 'abort', complete: true, message: { role: 'assistant', content: [], stopReason: 'aborted' } },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(failed);
    await mount();
    expect(container.textContent).toContain('Assistant error: Auth failed <img src=x>');
    expect(container.textContent).toContain('Aborted');
    expect(container.querySelector('img')).toBeNull();
    await click('Stop');
    expect(rpc.bridge.abort).toHaveBeenCalledWith('surf-pi');
  });
  it('removes remote and file automatic-fetch backgrounds while preserving links and code', async () => {
    const unsafe = snapshot();
    unsafe.projection.entries[0].message.content = '<table background="https://tracker.invalid/x"><tr><td>remote</td></tr></table> <table background="file:///C:/secret"><tr><td>local</td></tr></table>\n\n[explicit](https://example.com)\n\n`background="https://tracker.invalid/x"`';
    vi.mocked(rpc.bridge.attach).mockResolvedValue(unsafe);
    await mount();
    expect(container.querySelector('[background],[src],[poster],[srcset]')).toBeNull();
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(container.querySelector('code')?.textContent).toContain('background="https://tracker.invalid/x"');
  });
  it('opens a large validated image full-size and closes on Escape, hide and unmount', async () => {
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
      const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(body));
      return Buffer.concat([size, body, checksum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(2048); header.writeUInt32BE(1200, 4); header[8] = 8; header[9] = 6;
    const data = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc((2048 * 4 + 1) * 1200))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
    const image = snapshot();
    image.projection.entries[0].message.content = [{ type: 'image', mimeType: 'image/png', data }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(image);
    const show = vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    const close = vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; });
    await mount();
    await click('View full-size image');
    expect(show).toHaveBeenCalledOnce();
    expect(container.querySelector('dialog img')?.getAttribute('src')).toBe(`data:image/png;base64,${data}`);
    await act(async () => container.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(container.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(button('View full-size image'));
    await click('View full-size image');
    await act(async () => root.render(React.createElement(PiNativePane, { surface: surface(), bridge: rpc.bridge, visible: false })));
    expect(container.querySelector('dialog')).toBeNull();
    await mount();
    expect(container.querySelector('dialog')).toBeNull();
    await click('View full-size image');
    await act(async () => root.render(null));
    expect(close).toHaveBeenCalledTimes(3);
    show.mockRestore(); close.mockRestore();
  });
  it('opens from the focused right WSL pane and falls back when locked or invalid', async () => {
    const right = 'pane-right' as PaneId;
    useStore.getState().updateSplitTree(ws, { type: 'branch', direction: 'horizontal', ratio: .5, children: [
      { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [{ id: 'left-terminal' as SurfaceId, type: 'terminal', shell: 'pwsh.exe', currentCwd: 'C:/left-project' }] },
      { type: 'leaf', paneId: right, activeSurfaceIndex: 0, surfaces: [{ id: 'right-terminal' as SurfaceId, type: 'terminal', shell: 'wsl.exe -d Ubuntu', currentCwd: '/right-project' }] },
    ] });
    const palette = async (focusedPaneId: PaneId) => {
      await act(async () => root.render(React.createElement(CommandPalette, { focusedPaneId, onClose: vi.fn(), onAction: vi.fn() })));
      const item = Array.from(container.querySelectorAll('[role="option"],button, .command-palette__item')).find(el => el.textContent?.includes('New Native Pi')) as HTMLElement;
      expect(item).toBeTruthy();
      await act(async () => item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    };
    await palette(right);
    expect(rpc.bridge.start).toHaveBeenLastCalledWith(expect.any(String), { host: 'context', shell: 'wsl.exe -d Ubuntu', cwd: '/right-project', originSurfaceId: 'right-terminal' }, {});
    useStore.getState().setPaneLocked(ws, right, true);
    await palette(right);
    expect(rpc.bridge.start).toHaveBeenLastCalledWith(expect.any(String), { host: 'context', shell: 'pwsh.exe', cwd: 'C:/left-project', originSurfaceId: 'left-terminal' }, {});
    await palette('missing' as PaneId);
    expect(rpc.bridge.start).toHaveBeenCalledTimes(3);
  });
  it('leaves Shift+Enter, composition, copy and browser editing keys intact', async () => {
    await mount(); await draft('hello');
    const el = container.querySelector('textarea')!;
    for (const init of [{ key: 'Enter', shiftKey: true }, { key: 'Enter', isComposing: true }, { key: 'c', ctrlKey: true }, { key: 'ArrowLeft' }, { key: 'Tab' }]) {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      await act(async () => el.dispatchEvent(event)); expect(event.defaultPrevented).toBe(false);
    }
    expect(isEditableTarget(container.querySelector('.pi-native__log'))).toBe(true);
    await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(rpc.bridge.prompt).toHaveBeenCalledTimes(1);
  });
});
