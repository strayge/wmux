// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NativePane, { ZoomedOutAgents } from '../../src/renderer/components/NativeAgent/NativePane';
import { rawPiText } from '../../src/renderer/components/NativeAgent/NativeEntry';
import { resumedInputs } from '../../src/renderer/components/NativeAgent/native-input-history';
import type { CodexBatch, CodexBridge, CodexEvent, CodexSnapshot } from '../../src/shared/codex-native-state';
import type { PiNativeBridge, PiNativeSnapshot } from '../../src/shared/pi-native-state';
import type { PaneId, SurfaceId, SurfaceRef, WorkspaceId, WorkspaceInfo } from '../../src/shared/types';
import WorkspaceRow from '../../src/renderer/components/Sidebar/WorkspaceRow';
import { focusAgentTarget } from '../../src/renderer/store/focus-agent';
import { useStore } from '../../src/renderer/store';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';

const id = 'surf-shared-codex' as SurfaceId;
const surface: SurfaceRef = { id, type: 'codex' };
const initialDisplay = useStore.getState().nativeDisplayPrefs;
const initial = (): CodexSnapshot => ({ surfaceId: id, generation: 'generation', seq: 0, phase: 'live', target: { host: 'darwin', cwd: '/fixture' }, projection: { entries: [{ id: 'answer', complete: true, message: { role: 'assistant', content: '**Shared** [link](https://example.com)' } }], subagents: [], requests: [], threadId: 'thread', model: 'model', effort: 'high' } });
let root: Root;
let container: HTMLDivElement;
let bridge: CodexBridge;
let pi: PiNativeBridge;
let listeners: Set<(batch: CodexBatch) => void>;
let seq: number;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  listeners = new Set(); seq = 0;
  bridge = {
    recent: vi.fn(async () => []), resumeRecent: vi.fn(),
    steer: vi.fn(async () => ({ written: true })), commands: vi.fn(async () => []), command: vi.fn(), branch: vi.fn(),
    start: vi.fn(async () => initial()), attach: vi.fn(async () => initial()), stop: vi.fn(async () => {}),
    prompt: vi.fn(async () => {}), abort: vi.fn(async () => {}), respond: vi.fn(async () => {}),
    inspectChild: vi.fn(async () => []), childAction: vi.fn(async () => true),
    modelPreferences: vi.fn(async () => ({ favorites: [], hidden: [], recent: [], remember: true, levels: {} })),
    models: vi.fn(async () => []), configure: vi.fn(async () => {}), switchThread: vi.fn(async () => {}),
    onEvents: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
  };
  const piSnapshot: PiNativeSnapshot = { surfaceId: 'surf-shared-pi', generation: 'pi-generation', seq: 0, phase: 'live', projection: { busy: false, dialogs: [], entries: [{ id: 'pi-answer', complete: true, message: { role: 'assistant', content: 'Pi uses **shared** rows' } }] } };
  pi = {
    recent: vi.fn(async () => []), resumeRecent: vi.fn(),
    steer: vi.fn(async () => ({ written: true })), commands: vi.fn(async () => []), command: vi.fn(), branch: vi.fn(),
    start: vi.fn(async () => piSnapshot), attach: vi.fn(async () => piSnapshot), stop: vi.fn(async () => {}),
    prompt: vi.fn(async () => 'started' as const), answerQuestions: vi.fn(async () => 'started' as const), abort: vi.fn(async () => {}), dialog: vi.fn(async () => {}),
    modelPreferences: vi.fn(async () => ({ favorites: [], hidden: [], recent: [], remember: true, levels: {} })),
    models: vi.fn(async () => []), setModel: vi.fn(async () => ({ id: 'model', provider: 'provider' })), setThinking: vi.fn(async () => {}), onEvents: () => () => {},
  };
  Object.defineProperty(window, 'wmux', { configurable: true, value: { codexNative: bridge, piNative: pi } });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  useStore.setState({ nativeDisplayPrefs: initialDisplay });
  vi.useRealTimers(); vi.unstubAllGlobals();
  disposePiPresentation(id); disposePiPresentation('surf-shared-pi');
});
const mount = async (visible = true) => act(async () => root.render(React.createElement(NativePane, { surface, visible })));
function emit(event: CodexEvent) {
  const batch: CodexBatch = { surfaceId: id, generation: 'generation', events: [{ seq: ++seq, event }] };
  listeners.forEach(callback => callback(batch));
}
async function draft(text: string) {
  await act(async () => {
    const editor = container.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, text);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const editor = () => container.querySelector<HTMLElement>('.native-agent__composer :is(textarea,[role="textbox"])')!;
const enter = () => editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

async function quoteSelection(target: Element) {
  getSelection()!.selectAllChildren(target);
  await act(async () => target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  const quote = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === 'Quote');
  expect(quote).toBeDefined();
  getSelection()!.removeAllRanges();
  await act(async () => quote!.click());
}

function measureLog(log: HTMLElement) {
  Object.defineProperties(log, { clientHeight: { value: 100 }, scrollHeight: { get: () => log.querySelectorAll('[data-entry]').length * 20 + (log.querySelector('.native-agent__load-earlier') ? 20 : 0) } });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const index = [...log.querySelectorAll('[data-entry]')].indexOf(this);
    const top = index >= 0 ? index * 20 + (log.querySelector('.native-agent__load-earlier') ? 20 : 0) - log.scrollTop : 0;
    return { top, bottom: top + (index >= 0 ? 20 : 100), height: index >= 0 ? 20 : 100 } as DOMRect;
  });
}

async function escape(target: Element, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

describe('shared native conversation pane', () => {
  it.each(['pi', 'codex'] as const)('pages retained %s parent history without moving the visible row', async provider => {
    const entries = Array.from({ length: 250 }, (_, i) => ({ id: `row-${i}`, complete: true, message: { role: 'assistant', content: `Message ${i}` } }));
    const selected = provider === 'pi' ? { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const } : surface;
    if (provider === 'pi') vi.mocked(pi.attach).mockResolvedValue({ surfaceId: selected.id, generation: 'pi-generation', seq: 0, phase: 'live', projection: { busy: false, dialogs: [], entries } });
    else { const snapshot = initial(); vi.mocked(bridge.attach).mockResolvedValue({ ...snapshot, projection: { ...snapshot.projection, entries } }); }
    const render = () => act(async () => root.render(React.createElement(NativePane, { surface: selected })));
    await render();
    const log = container.querySelector<HTMLElement>('.native-agent__log')!;
    measureLog(log);
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(100);
    expect(log.querySelector('[data-entry]')?.getAttribute('data-entry')).toBe('row-150');
    await act(async () => { log.scrollTop = 220; log.dispatchEvent(new Event('scroll')); });
    const anchor = log.querySelector<HTMLElement>('[data-entry="row-160"]')!;
    expect(anchor.getBoundingClientRect().top).toBe(0);
    await act(async () => log.querySelector<HTMLButtonElement>('.native-agent__load-earlier')!.click());
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(200);
    expect(anchor.getBoundingClientRect().top).toBe(0);
    expect(piPresentation(selected.id).follow).toBe(false);
    await act(async () => log.querySelector<HTMLButtonElement>('.native-agent__load-earlier')!.click());
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(250);
    expect(anchor.getBoundingClientRect().top).toBe(0);
    expect(log.querySelector('.native-agent__load-earlier')).toBeNull();
    if (provider === 'codex') {
      await act(async () => emit({ type: 'entry', entry: { id: 'newest', complete: true, message: { role: 'assistant', content: 'New output' } } }));
      expect(log.querySelectorAll('[data-entry]')).toHaveLength(251);
      expect(anchor.getBoundingClientRect().top).toBe(0);
    }
    await act(async () => root.render(null));
    await render();
    expect(container.querySelectorAll('[data-entry]')).toHaveLength(250);
    expect(container.querySelector('.native-agent__load-earlier')).toBeNull();
  });

  it('suppresses only the matching Pi tool call when its result arrives beyond the frozen page', async () => {
    const selected = { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const };
    const calls = ['matched', 'pending'].map(id => ({ type: 'toolCall', id, name: id, arguments: {} }));
    const entries = Array.from({ length: 100 }, (_, i) => ({ id: `row-${i}`, complete: true, message: { role: 'assistant', content: i ? `row ${i}` : calls } }));
    vi.mocked(pi.attach).mockResolvedValue({ surfaceId: selected.id, generation: 'g', seq: 0, phase: 'live', projection: { busy: false, dialogs: [], entries } });
    let publish!: Parameters<PiNativeBridge['onEvents']>[0];
    pi.onEvents = callback => { publish = callback; return () => {}; };
    await act(async () => root.render(React.createElement(NativePane, { surface: selected })));
    const log = container.querySelector<HTMLElement>('.native-agent__log')!;
    measureLog(log);
    await act(async () => { log.scrollTop = 5; log.dispatchEvent(new Event('scroll')); });
    expect(log.querySelectorAll('.native-agent__tool')).toHaveLength(2);
    await act(async () => publish({ surfaceId: selected.id, generation: 'g', events: [
      { seq: 1, event: { type: 'tool_execution_start', toolCallId: 'matched', toolName: 'matched' } },
    ] }));
    expect(log.querySelector('[data-entry="tool:matched"]')).toBeNull();
    expect(log.querySelectorAll('.native-agent__tool')).toHaveLength(1);
    expect(log.querySelector('.native-agent__tool strong')?.textContent).toBe('pending');
  });

  it('keeps the expanded visible window and anchor when retention prunes its first entry', async () => {
    const snapshot = initial();
    snapshot.projection.entries = Array.from({ length: 300 }, (_, i) => ({ id: `row-${i}`, complete: true, message: { role: 'assistant', content: String(i) } }));
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount();
    const log = container.querySelector<HTMLElement>('.native-agent__log')!;
    measureLog(log);
    for (let i = 0; i < 2; i++) await act(async () => log.querySelector<HTMLButtonElement>('.native-agent__load-earlier')!.click());
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(300);
    await act(async () => { log.scrollTop = 2400; log.dispatchEvent(new Event('scroll')); });
    const anchor = log.querySelector<HTMLElement>('[data-entry="row-120"]')!;
    expect(anchor.getBoundingClientRect().top).toBe(0);
    await act(async () => emit({ type: 'entry', removed: ['row-0'], entry: { id: 'image', complete: true, message: { role: 'user', content: [{ type: 'image' }] } } }));
    expect(log.querySelector('[data-entry="row-120"]')).toBe(anchor);
    expect(anchor.getBoundingClientRect().top).toBe(0);
    expect(log.querySelector('[data-entry]')?.getAttribute('data-entry')).toBe('row-1');
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(300);
  });

  it('keeps following when an image grows before the bottom scroll event arrives', async () => {
    await mount();
    const log = container.querySelector<HTMLElement>('.native-agent__log')!;
    let height = 800, top = 0;
    Object.defineProperties(log, {
      clientHeight: { value: 300 }, scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 300); } },
    });
    await act(async () => emit({ type: 'entry', entry: { id: 'preview', complete: true, message: { role: 'user', content: [{ type: 'image' }] } } }));
    expect(log.scrollTop).toBe(500);
    height += 200;
    await act(async () => log.dispatchEvent(new Event('scroll')));
    expect(container.querySelector('.native-agent__latest')).toBeNull();
    await act(async () => emit({ type: 'entry', entry: { id: 'next', complete: true, message: { role: 'assistant', content: 'Next' } } }));
    expect(log.scrollTop).toBe(700);
  });

  it('bounds fresh streaming while following and freezes the current window while scrolled up', async () => {
    const snapshot = initial();
    snapshot.projection.entries = Array.from({ length: 150 }, (_, i) => ({ id: `row-${i}`, complete: true, message: { role: 'assistant', content: String(i) } }));
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount();
    const log = container.querySelector<HTMLElement>('.native-agent__log')!;
    measureLog(log);
    const append = (start: number, end: number) => act(async () => {
      for (let i = start; i < end; i++) emit({ type: 'entry', entry: { id: `row-${i}`, complete: true, message: { role: 'assistant', content: String(i) } } });
    });
    await append(150, 270);
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(100);
    expect(log.querySelector('[data-entry]')?.getAttribute('data-entry')).toBe('row-170');
    await act(async () => { log.scrollTop = 220; log.dispatchEvent(new Event('scroll')); });
    const anchor = log.querySelector<HTMLElement>('[data-entry="row-180"]')!;
    await append(270, 370);
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(100);
    expect(log.querySelector('[data-entry="row-180"]')).toBe(anchor);
    expect(anchor.getBoundingClientRect().top).toBe(0);
    expect(log.querySelector('[data-entry="row-369"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__latest')!.click());
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(100);
    expect(log.querySelector('[data-entry="row-369"]')).not.toBeNull();
    expect(piPresentation(id).follow).toBe(true);

    await act(async () => { log.scrollTop = 320; log.dispatchEvent(new Event('scroll')); });
    await append(370, 500);
    const bottom = () => act(async () => { log.scrollTop = log.scrollHeight - log.clientHeight; log.dispatchEvent(new Event('scroll')); });
    await bottom();
    expect(log.querySelector('[data-entry="row-365"]')?.getBoundingClientRect().top).toBe(0);
    expect(log.querySelector('[data-entry="row-370"]')).not.toBeNull();
    expect(log.querySelector('[data-entry="row-499"]')).toBeNull();
    expect(log.querySelectorAll('[data-entry]')).toHaveLength(100);
    await bottom();
    expect(log.querySelector('[data-entry="row-460"]')?.getBoundingClientRect().top).toBe(0);
    expect(log.querySelector('[data-entry="row-499"]')).not.toBeNull();
    expect(piPresentation(id).follow).toBe(false);
    await bottom();
    expect(piPresentation(id).follow).toBe(true);
    await append(500, 501);
    expect(log.querySelector('[data-entry="row-500"]')).not.toBeNull();
  });

  it.each(['pi', 'codex'] as const)('uses the same inline image preview and full-size dialog for %s history', async provider => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe() {} disconnect() {}
    });
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const image = { type: 'image', mimeType: 'image/png', data };
    const entries = [
      { id: 'image-prompt', complete: true, message: { role: 'user', imageCount: 1, content: [{ type: 'text', text: 'look' }, image] } },
      { id: 'image-tool', complete: true, message: { role: 'toolResult', toolName: provider === 'pi' ? 'bash' : 'commandExecution', args: { command: 'render' }, content: [{ type: 'text', text: 'caption' }, image, { type: 'image' }] } },
    ];
    const selected = provider === 'pi' ? { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const } : surface;
    if (provider === 'pi') vi.mocked(pi.attach).mockResolvedValueOnce({ surfaceId: selected.id, generation: 'pi-generation', seq: 0, phase: 'live', projection: { busy: false, dialogs: [], entries } });
    else { const snapshot = initial(); vi.mocked(bridge.attach).mockResolvedValueOnce({ ...snapshot, projection: { ...snapshot.projection, entries } }); }
    await act(async () => root.render(React.createElement(NativePane, { surface: selected })));
    expect(rawPiText(entries[0])).toBe('look');
    expect(resumedInputs(provider, entries)).toEqual(['look']);
    expect(container.querySelectorAll('.native-agent__image-preview')).toHaveLength(2);
    expect(container.querySelector('[data-entry="image-tool"] .native-tool-output')?.textContent).toContain('caption');
    expect(container.querySelector('[data-entry="image-tool"] .native-agent__image-preview')?.closest('details')).toBeNull();
    await act(async () => container.querySelector('[data-entry="image-prompt"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === 'Copy Markdown')!.click());
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('look');
    expect(container.querySelector('[data-entry="image-prompt"]')?.textContent).not.toContain('Unsupported');
    expect(container.querySelector('[data-entry="image-tool"]')?.textContent).toContain('Unsupported image');
    const preview = container.querySelector<HTMLButtonElement>('.native-agent__image-preview')!;
    expect(preview.querySelector('img')?.src).toBe(`data:image/png;base64,${data}`);
    await act(async () => preview.click());
    const dialog = document.querySelector('dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('img')?.src).toBe(`data:image/png;base64,${data}`);
    const fullImage = dialog.querySelector('img')!;
    Object.defineProperties(fullImage, { naturalWidth: { value: 2000 }, naturalHeight: { value: 1000 }, clientWidth: { value: 400 }, clientHeight: { value: 200 } });
    await act(async () => observers.at(-1)!([], {} as ResizeObserver));
    const zoom = dialog.querySelector<HTMLButtonElement>('button.native-agent__image-zoom')!;
    expect(zoom.disabled).toBe(false);
    await act(async () => zoom.click());
    expect(zoom.getAttribute('aria-pressed')).toBe('true');
    await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
    await act(async () => preview.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(preview.disabled).toBe(true);
    expect(preview.textContent).toBe('Unsupported image');
  });

  it('routes both providers through shared transcript and composer without starting or stopping runtimes', async () => {
    await act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(NativePane, { surface: { id: 'surf-shared-pi' as SurfaceId, type: 'pi' } }),
      React.createElement(NativePane, { surface }))));
    expect(container.querySelectorAll('.native-agent__log')).toHaveLength(2);
    expect(container.querySelectorAll('.native-agent__composer')).toHaveLength(2);
    expect(container.querySelectorAll('.native-agent__markdown strong')).toHaveLength(2);
    expect(container.querySelector('[data-native-codex] [aria-label="Message Codex"]')).not.toBeNull();
    expect(container.querySelector('[data-native-pi] [aria-label="Message Pi"]')).not.toBeNull();
    const codex = container.querySelector('[data-native-codex]')!;
    expect(codex.querySelector('.native-agent__composer')!.compareDocumentPosition(codex.querySelector('.codex-native__controls')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bridge.start).not.toHaveBeenCalled(); expect(pi.start).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(bridge.stop).not.toHaveBeenCalled(); expect(pi.stop).not.toHaveBeenCalled();
  });

  it('returns ordinary transcript clicks to the owning composer, but ignores a late preview after switching panes', async () => {
    const current = initial();
    current.projection.entries[0].message.content = '**Shared** [readme](README.md)';
    vi.mocked(bridge.attach).mockResolvedValue(current);
    let resolve!: (value: { kind: string; content: string }) => void;
    const nativeFileLink = vi.fn(() => new Promise(done => { resolve = done; }));
    Object.assign(window.wmux, { explorer: { nativeFileLink } });
    const render = (focused: boolean) => act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(NativePane, { surface, focused }),
      React.createElement(NativePane, { surface: { id: 'surf-shared-pi' as SurfaceId, type: 'pi' }, focused: !focused }))));
    await render(true);
    const pointer = (selector: string) => act(async () => {
      const target = container.querySelector<HTMLElement>(selector)!;
      target.closest<HTMLElement>('a, article, [role="log"]')!.focus();
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    });
    await pointer('[data-native-codex] strong');
    expect(document.activeElement).toBe(editor());
    await pointer('[data-native-codex] a');
    expect(document.activeElement).toBe(container.querySelector('a'));
    expect(nativeFileLink).toHaveBeenCalledOnce();
    await render(false);
    await pointer('[data-native-pi] [role="log"]');
    const other = container.querySelector('[aria-label="Message Pi"]');
    expect(document.activeElement).toBe(other);
    await act(async () => resolve({ kind: 'markdown', content: 'late' }));
    expect(container.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(other);
  });

  it('folds a Codex diff from any row, keeping the visible header fixed or recovering it above the viewport', async () => {
    const current = initial();
    const content = Array.from({ length: 48 }, (_, index) => `+line ${index}`).join('\n');
    current.projection.entries = [{ id: 'patch', complete: true, message: { role: 'toolResult', toolName: 'fileChange', args: { paths: 'example' }, content } }];
    vi.mocked(bridge.attach).mockResolvedValue(current);
    await mount();
    const log = container.querySelector<HTMLElement>('.native-agent__log')!;
    const article = log.querySelector<HTMLElement>('[data-entry="patch"]')!;
    const header = article.querySelector('summary')!;
    const details = article.querySelector('details')!;
    const rows = log.firstElementChild as HTMLElement;
    let top = 200;
    Object.defineProperties(log, {
      clientHeight: { value: 300 },
      scrollHeight: { get: () => Math.max(details.open ? 1800 : 500, parseFloat(rows.style.minHeight) || 0) },
      scrollTop: { get: () => Math.min(top, log.scrollHeight - 300), set: (value: number) => { top = Math.min(value, log.scrollHeight - 300); } },
    });
    header.getBoundingClientRect = () => ({ top: 245 - log.scrollTop }) as DOMRect;
    article.getBoundingClientRect = () => ({ top: 240 - log.scrollTop, bottom: log.scrollHeight - log.scrollTop }) as DOMRect;
    expect(header.textContent).toContain('+42 lines');
    await act(async () => article.querySelector('pre')!.click());
    expect(article.querySelectorAll('.native-tool-output__line')).toHaveLength(48);
    expect(header.getBoundingClientRect().top).toBe(45);
    expect(piPresentation(id).follow).toBe(false);
    expect(container.querySelector('.native-agent__latest')).not.toBeNull();
    await act(async () => { log.scrollTop = 620; log.dispatchEvent(new Event('scroll')); });
    await act(async () => article.querySelector<HTMLElement>('.native-tool-output__line:last-child pre')!.click());
    expect(details.open).toBe(false);
    expect(header.getBoundingClientRect().top).toBe(0);
    expect(piPresentation(id).anchor).toEqual({ id: 'patch', offset: -5 });
    await act(async () => emit({ type: 'entry', entry: { id: 'next', complete: true, message: { role: 'assistant', content: 'next' } } }));
    expect(header.getBoundingClientRect().top).toBe(0);
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__latest')!.click());
    expect(rows.style.minHeight).toBe('');
    expect(piPresentation(id).follow).toBe(true);
  });

  it('appends multiline selections as separate Markdown quotes and sends only on Enter', async () => {
    const piId = 'surf-shared-pi' as SurfaceId;
    vi.mocked(pi.attach).mockResolvedValueOnce({ surfaceId: piId, generation: 'g', seq: 0, phase: 'live',
      projection: { busy: false, dialogs: [], entries: [{ id: 'answer', complete: true, message: { role: 'assistant', content: '```\nfirst\n\n  second\n```' } }] } });
    await act(async () => root.render(React.createElement(NativePane, { surface: { id: piId, type: 'pi' } })));
    await draft('Existing draft');
    const textarea = editor() as HTMLTextAreaElement;
    textarea.setSelectionRange(0, 3);
    const code = container.querySelector('.native-agent__entry pre code')!;
    await quoteSelection(code);
    const quote = '> first\n>\n>   second\n\n';
    expect(textarea.value).toBe(`Existing draft\n\n${quote}`);
    await quoteSelection(code);
    expect(textarea.value).toBe(`Existing draft\n\n${quote}${quote}`);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(textarea.value.length);
    expect(textarea.selectionEnd).toBe(textarea.value.length);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(pi.prompt).not.toHaveBeenCalled();
    await draft(textarea.value + 'My reply');
    await act(async () => { enter(); });
    expect(pi.prompt).toHaveBeenCalledExactlyOnceWith(piId, `Existing draft\n\n${quote}${quote}My reply`);
  });

  it('does not offer Quote for a selection outside the transcript', async () => {
    await mount();
    getSelection()!.selectAllChildren(container.querySelector('.native-agent__controls')!);
    await act(async () => container.querySelector('[data-entry]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    expect(document.querySelector('[role="menu"]')!.textContent).not.toContain('Quote');
  });

  it('ignores selection drags, selection-clearing clicks, context menus and copying inside tool output', async () => {
    const current = initial();
    current.projection.entries = [{ id: 'cmd', complete: true, message: { role: 'toolResult', toolName: 'commandExecution', args: { command: 'list' }, content: 'select me' } }];
    vi.mocked(bridge.attach).mockResolvedValue(current);
    await mount();
    const block = container.querySelector('details')!;
    const sample = container.querySelector('pre')!;
    const mouse = (type: string, x: number) => sample.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX: x }));
    const selection = window.getSelection()!;
    await act(async () => {
      mouse('mousedown', 10); selection.selectAllChildren(sample); mouse('click', 55);
    });
    expect(block.open).toBe(false);
    expect(document.activeElement).not.toBe(editor());
    await act(async () => mouse('contextmenu', 55));
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(b => b.textContent === 'Copy selection')!.click());
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('select me');
    expect(block.open).toBe(false);
    await act(async () => {
      selection.selectAllChildren(sample); mouse('mousedown', 10); selection.removeAllRanges(); mouse('click', 10);
    });
    expect(block.open).toBe(false);
    await act(async () => { mouse('mousedown', 10); mouse('click', 10); });
    expect(block.open).toBe(true);
    expect(document.activeElement).toBe(editor());
  });

  it('changes thinking visibility live without hiding adjacent content or changing effort', async () => {
    const snapshot = initial();
    const thinking = { type: 'thinking', thinking: 'Checking' };
    snapshot.projection.entries = [
      { id: 'only', complete: true, message: { role: 'assistant', content: [thinking] } },
      { id: 'mixed', complete: true, message: { role: 'assistant', content: [thinking, { type: 'text', text: 'Reply' }] } },
    ];
    vi.mocked(bridge.attach).mockResolvedValueOnce(snapshot);
    await mount();
    await draft('keep this');
    const visibility = (thinkingVisibility: typeof initialDisplay.thinkingVisibility) => act(async () => {
      useStore.setState({ nativeDisplayPrefs: { ...initialDisplay, thinkingVisibility } });
    });
    await visibility('expanded');
    expect(container.querySelectorAll('.native-agent__thinking[open]')).toHaveLength(2);
    await act(async () => container.querySelector('summary')!.click());
    expect(container.querySelectorAll('.native-agent__thinking[open]')).toHaveLength(1);
    await visibility('hidden');
    expect(container.querySelector('[data-entry="only"]')).toBeNull();
    expect(container.querySelector('[data-entry="mixed"]')!.textContent?.trim()).toBe('Reply');
    await visibility('collapsed');
    expect(container.querySelectorAll('.native-agent__thinking:not([open])')).toHaveLength(2);
    expect((editor() as HTMLTextAreaElement).value).toBe('keep this');
    expect(bridge.configure).not.toHaveBeenCalled();
  });

  it('summarizes Pi reads and writes without showing the source until expanded', async () => {
    const path = 'C:\\repo\\src\\sample.ts';
    const entries = [
      { id: 'read', complete: true, message: { role: 'toolResult', toolName: 'read', args: { path, offset: 41, limit: 2 }, content: 'first\nsecond\n' } },
      { id: 'write', complete: true, message: { role: 'toolResult', toolName: 'write', args: { path, content: 'const changed = true;\n' }, content: 'Written' } },
      { id: 'shell', complete: true, message: { role: 'bashExecution', command: 'pwd', output: '/repo', exitCode: 0, content: [] } },
    ];
    vi.mocked(pi.attach).mockResolvedValueOnce({ surfaceId: 'surf-shared-pi', generation: 'g', seq: 0, phase: 'live', projection: { busy: false, dialogs: [], entries } });
    useStore.setState({ nativeDisplayPrefs: { ...initialDisplay, toolDisplay: 'compact' } });
    await act(async () => root.render(React.createElement(NativePane, { surface: { id: 'surf-shared-pi' as SurfaceId, type: 'pi' } })));
    const log = container.querySelector('.native-agent__log')!;
    expect([...log.querySelectorAll('.native-agent__keyarg')].map(el => el.textContent)).toEqual(['sample.ts', 'sample.ts', '$ pwd']);
    expect([...log.querySelectorAll('.native-agent__tool-info')].map(el => el.textContent)).toEqual(['41–42', '1 line', 'Exit code: 0']);
    expect(log.querySelector('pre')).toBeNull();
    await act(async () => log.querySelector('[data-entry="write"] summary')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(log.textContent).toContain(path);
    expect(log.textContent).toContain('const changed = true;');
  });

  it('keeps calls, failed commands and tool images behind independently expandable compact rows', async () => {
    const snapshot = initial();
    snapshot.projection.entries = [
      { id: 'call', complete: false, message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: '/src/file.ts' } }] } },
      { id: 'command', complete: true, message: { role: 'toolResult', toolName: 'commandExecution', args: { command: 'npm test' },
        content: [{ type: 'text', text: 'test failed' }, { type: 'image' }], isError: true, exitCode: 1 } },
      { id: 'patch', complete: true, message: { role: 'toolResult', toolName: 'fileChange', args: { paths: 'src/main.ts' }, content: '@@ -1 +1 @@\n-old\n+new' } },
    ];
    vi.mocked(bridge.attach).mockResolvedValueOnce(snapshot);
    await mount();
    const log = container.querySelector('.native-agent__log')!;
    expect(log.querySelector('.native-agent__error-preview')).not.toBeNull();
    await act(async () => useStore.setState({ nativeDisplayPrefs: { ...initialDisplay, toolDisplay: 'compact' } }));
    expect(log.querySelector('.native-agent__error-preview, .native-tool-output__preview, pre')).toBeNull();
    expect(log.textContent).not.toMatch(/test failed|Unsupported image/);
    expect([...log.querySelectorAll('.native-agent__keyarg')].map(el => el.textContent)).toEqual(['file.ts', 'npm test', 'main.ts']);
    expect([...log.querySelectorAll('.native-agent__tool-info')].map(el => el.textContent)).toEqual(['Running', 'Exit code: 1', '+1 −1']);
    const command = log.querySelector('[data-entry="command"]')!;
    await act(async () => command.querySelector('summary')!.click());
    expect(command.textContent).toContain('test failed');
    expect(command.textContent).toContain('Unsupported image');
    await act(async () => useStore.setState({ nativeDisplayPrefs: initialDisplay }));
    expect(command.querySelector('details')!.open).toBe(true);
    expect(log.querySelector('.native-tool-output__preview')).not.toBeNull();
  });

  it('replaces the thinking label in place for both Pi and Codex', async () => {
    const entries = [{ id: 'thought', complete: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '**Checking**' }] } }];
    const codexSnapshot = initial();
    vi.mocked(pi.attach).mockResolvedValueOnce({ surfaceId: 'surf-shared-pi', generation: 'pi-generation', seq: 0, phase: 'live',
      projection: { busy: true, dialogs: [], thinkingLevel: 'high', entries } });
    vi.mocked(bridge.attach).mockResolvedValueOnce({ ...codexSnapshot, projection: { ...codexSnapshot.projection, turnId: 'turn', entries } });
    await act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(NativePane, { surface: { id: 'surf-shared-pi' as SurfaceId, type: 'pi' } }),
      React.createElement(NativePane, { surface }))));
    expect(container.querySelectorAll('[data-thinking="high"] .native-agent__composer .native-agent__busy')).toHaveLength(2);
    const blocks = container.querySelectorAll<HTMLDetailsElement>('.native-agent__thinking');
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block.textContent).toBe('Thinking…');
      await act(async () => { block.querySelector('summary')!.click(); block.dispatchEvent(new Event('toggle')); });
      expect(block.textContent?.trim()).toBe('Checking');
      expect(block.querySelector('summary strong')?.textContent).toBe('Checking');
    }
  });

  it('interrupts only the focused native run from the composer or transcript without closing the session', async () => {
    const piSurface = { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const };
    vi.mocked(pi.attach).mockResolvedValue({ surfaceId: piSurface.id, generation: 'g', seq: 0, phase: 'live',
      projection: { busy: true, dialogs: [], entries: [] } });
    const running = initial(); running.projection.turnId = 'turn';
    running.projection.entries[0].message.content = '<div role="menu" class="command-palette-overlay">Example</div>';
    vi.mocked(bridge.attach).mockResolvedValue(running);
    const render = (piFocused: boolean) => act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(NativePane, { surface: piSurface, focused: piFocused }),
      React.createElement(NativePane, { surface, focused: !piFocused }))));
    await render(true); await draft('keep my draft');
    for (const pane of container.querySelectorAll('.native-agent')) {
      expect(pane.querySelector('.native-agent__composer .native-agent__divider .native-agent__stop')?.textContent).toBe('Stop');
      expect(pane.querySelector('.native-agent__controls .native-agent__stop')).toBeNull();
    }
    const log = container.querySelector('[data-native-codex] .native-agent__log')!;
    expect(log.querySelector('[role="menu"]')).not.toBeNull();
    expect(await escape(log)).toBe(false);
    expect(await escape(editor())).toBe(true);
    expect(pi.abort).toHaveBeenCalledExactlyOnceWith(piSurface.id);
    expect(bridge.abort).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')?.value).toBe('keep my draft');
    await render(false);
    expect(await escape(log)).toBe(true);
    expect(bridge.abort).toHaveBeenCalledExactlyOnceWith(id, 'generation', 'turn');
    expect(pi.stop).not.toHaveBeenCalled(); expect(bridge.stop).not.toHaveBeenCalled();
  });

  it('leaves Escape to idle or hidden panes, IME, menus, and pending approvals', async () => {
    await mount();
    expect(await escape(editor())).toBe(false);
    await act(async () => emit({ type: 'state', patch: { turnId: 'running' } }));
    await mount(false); expect(await escape(editor())).toBe(false);
    await mount();
    for (const flags of [{ repeat: true }, { ctrlKey: true }, { shiftKey: true }, { isComposing: true }]) expect(await escape(editor(), flags)).toBe(false);
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    expect(await escape(editor())).toBe(false);
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    const menu = document.createElement('div'); menu.setAttribute('role', 'menu'); document.body.append(menu);
    try {
      expect(await escape(editor())).toBe(false);
      const panel = document.createElement('div'); container.append(panel); panel.append(menu);
      expect(await escape(editor())).toBe(false);
      panel.dataset.workspaceId = 'docked';
      expect(await escape(editor())).toBe(false);
    } finally { menu.remove(); }
    await act(async () => emit({ type: 'state', patch: { requests: [{ kind: 'command', token: 'request', threadId: 'thread', turnId: 'running', detail: 'test', canAllow: true }] } }));
    expect(await escape(editor())).toBe(false);
    expect(bridge.abort).not.toHaveBeenCalled(); expect(bridge.respond).not.toHaveBeenCalled();
  });

  it('does not present interrupted or unknown Codex tool results as successes', async () => {
    const snapshot = initial();
    snapshot.projection.entries = ['interrupted', 'unknown'].map(status => ({
      id: status, complete: true, message: { role: 'toolResult', toolName: 'commandExecution', status, content: '' },
    }));
    vi.mocked(bridge.attach).mockResolvedValueOnce(snapshot);
    await mount();
    expect([...container.querySelectorAll<HTMLElement>('[data-entry]')].map(row => row.dataset.tool)).toEqual(['interrupted', 'unknown']);
    expect([...container.querySelectorAll('.native-agent__glyph')].map(node => node.textContent)).toEqual(['◼', '?']);
  });

  it('uses the Codex thread identity to open the footer folder and copies only its path', async () => {
    const nativeFileLink = vi.fn(async () => ({ kind: 'revealed' }));
    Object.assign(window.wmux, { explorer: { nativeFileLink } });
    await mount();
    const folder = container.querySelector<HTMLButtonElement>('.native-agent__target > button')!;
    expect(folder.textContent).toBe('/fixture');
    await act(async () => folder.click());
    expect(nativeFileLink).toHaveBeenCalledExactlyOnceWith(id, 'codex', expect.objectContaining({ generation: 'generation', conversation: 'thread' }), '', 'open-root');
    await act(async () => folder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })));
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
    expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('/fixture');
    expect(nativeFileLink).toHaveBeenCalledOnce();
  });

  describe('Session commands and resume history', () => {
    const workspaceId = 'ws-test' as WorkspaceId, paneId = 'pane-test' as PaneId;
    const row = { id: 'existing', title: 'Recent work', cwd: '/other', updatedAt: 30 };
    const context = { generation: 'generation', conversation: 'thread', turnId: undefined };
    const pick = () => act(async () => container.querySelector<HTMLButtonElement>('.native-history__item')!.click());
    let before: ReturnType<typeof useStore.getState>;
    beforeEach(() => {
      before = useStore.getState();
      useStore.setState({ workspaces: [{ id: workspaceId, title: 'Test', shell: 'pwsh', pinned: false, unreadCount: 0, shellState: 'idle',
        splitTree: { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [surface] } }], activeWorkspaceId: workspaceId });
      const empty = initial(); empty.projection.entries = [];
      vi.mocked(bridge.attach).mockResolvedValue(empty);
      vi.mocked(bridge.recent).mockResolvedValue([row]);
      vi.mocked(bridge.resumeRecent).mockImplementation(async (_source, _context, sessionId, destination) => {
        const resumed = { ...initial(), surfaceId: destination, generation: 'resumed', sessionId, target: { host: 'darwin' as const, cwd: row.cwd } };
        vi.mocked(bridge.attach).mockImplementation(async surface => surface === destination ? resumed : empty);
      });
    });
    afterEach(() => useStore.setState({ workspaces: before.workspaces, activeWorkspaceId: before.activeWorkspaceId }));
    it.each(['pi', 'codex'] as const)('offers one local %s session command per action and opens history only on submit', async provider => {
      const selected = provider === 'pi' ? { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const } : surface;
      const api = provider === 'pi' ? pi : bridge;
      vi.mocked(bridge.attach).mockResolvedValue(initial());
      const names = ['new', 'resume', 'fork'];
      if (provider === 'pi') vi.mocked(pi.commands).mockResolvedValue(names.map(name => ({ name, source: 'extension', description: 'shadow' })));
      else vi.mocked(bridge.commands).mockRejectedValue(Error('Skills unavailable'));
      await act(async () => root.render(React.createElement(NativePane, { surface: selected, focused: true })));
      expect(container.querySelector('.native-agent__controls')?.textContent).not.toContain('⋯');
      await draft('/');
      const rows = [...container.querySelectorAll<HTMLButtonElement>('.native-commands button')];
      for (const name of names) expect(rows.filter(row => row.querySelector('strong')?.textContent === `/${name}`)).toHaveLength(1);
      expect(container.textContent).not.toContain('shadow');
      await act(async () => rows.find(row => row.querySelector('strong')?.textContent === '/resume')!.click());
      expect(container.querySelector('textarea')?.value).toBe('/resume ');
      expect(api.recent).not.toHaveBeenCalled();
      await act(async () => { enter(); });
      expect(api.recent).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(container.querySelector('.native-history input'));
      expect(container.querySelector('textarea')?.value).toBe('');
      await act(async () => container.querySelector<HTMLButtonElement>('.native-history > button')!.click());
      expect(document.activeElement).toBe(editor());
      expect(api.command).not.toHaveBeenCalled(); expect(api.prompt).not.toHaveBeenCalled(); expect(api.steer).not.toHaveBeenCalled();
    });
    it.each(['new', 'fork'] as const)('routes /%s through the existing Codex thread transition', async command => {
      const original = { ...initial(), sessionId: 'thread' };
      vi.mocked(bridge.attach).mockResolvedValue(original);
      vi.mocked(bridge.switchThread).mockImplementationOnce(async () => {
        vi.mocked(bridge.attach).mockResolvedValue({ ...original, generation: 'next', sessionId: 'next', projection: { ...original.projection, threadId: 'next' } });
      });
      await mount(); await draft(`/${command} `); await act(async () => { enter(); });
      expect(bridge.switchThread).toHaveBeenCalledExactlyOnceWith(id, 'generation', command, command === 'fork' ? 'thread' : undefined);
      expect(bridge.command).not.toHaveBeenCalled(); expect(bridge.prompt).not.toHaveBeenCalled();
      expect(container.querySelector('textarea')?.value).toBe('');
      expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [{ id, codexSessionId: 'next' }] });
    });
    it('routes Pi /fork to the completed reply in the same pane, not to an extension or a sibling', async () => {
      const selected = { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const };
      useStore.setState({ workspaces: [{ id: workspaceId, splitTree: { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [selected] } } as WorkspaceInfo] });
      const original = (await pi.attach(selected.id))!;
      original.sessionFile = 'old.jsonl'; original.target = initial().target;
      original.projection.entries[0].message.stopReason = 'stop';
      vi.mocked(pi.attach).mockResolvedValue(original);
      vi.mocked(pi.branch).mockImplementationOnce(async () => {
        vi.mocked(pi.attach).mockResolvedValue({ ...original, generation: 'next', sessionFile: 'fork.jsonl' });
        return { generation: 'next', conversation: 'next' };
      });
      await act(async () => root.render(React.createElement(NativePane, { surface: selected })));
      await draft('/fork'); await act(async () => { enter(); });
      expect(pi.branch).toHaveBeenCalledExactlyOnceWith(selected.id, { generation: 'pi-generation', conversation: 'pi-generation', entryId: 'pi-answer', destination: selected.id });
      expect(pi.command).not.toHaveBeenCalled(); expect(pi.prompt).not.toHaveBeenCalled();
      expect(container.querySelector('textarea')?.value).toBe('');
      expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [{ id: selected.id, piSessionFile: 'fork.jsonl' }] });
    });
    it('keeps invalid or stale session commands in the editor without invoking a provider', async () => {
      await mount();
      for (const text of ['/resume extra', '/new\nkeep me', '/fork']) {
        await draft(text); await act(async () => { enter(); });
        expect(container.querySelector('textarea')?.value).toBe(text);
        expect(container.textContent).toContain(text === '/fork' ? 'can’t be forked' : 'Usage:');
      }
      await draft('/new');
      await act(async () => { React.startTransition(() => emit({ type: 'state', patch: { turnId: 'busy' } })); enter(); });
      expect(container.querySelector('textarea')?.value).toBe('/new');
      expect(bridge.switchThread).not.toHaveBeenCalled(); expect(bridge.command).not.toHaveBeenCalled();
      expect(bridge.prompt).not.toHaveBeenCalled(); expect(bridge.steer).not.toHaveBeenCalled();
    });
    it('keeps the composer focused, skips hidden tabs, and pins the confirmed session in the same empty tab', async () => {
      await mount(false); expect(bridge.recent).not.toHaveBeenCalled();
      await act(async () => root.render(React.createElement(NativePane, { surface, visible: true, focused: true })));
      expect(document.activeElement).toBe(editor());
      await draft('/resume '); await act(async () => { enter(); });
      expect(document.activeElement).toBe(container.querySelector('.native-history input'));
      expect(bridge.recent).toHaveBeenCalledExactlyOnceWith(id, context, false);
      await pick();
      expect(bridge.resumeRecent).toHaveBeenCalledExactlyOnceWith(id, context, row.id, id);
      expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ surfaces: [{ id, codexTarget: { cwd: row.cwd }, codexSessionId: row.id }] });
      expect(container.querySelector('.native-history')).toBeNull();
      expect(bridge.prompt).not.toHaveBeenCalled(); expect(bridge.start).not.toHaveBeenCalled();
    });
    it.each(['text', 'attachment'])('leaves the %s draft in its original tab and opens a sibling', async kind => {
      const p = piPresentation(id);
      const file = new File(['image'], 'image.png', { type: 'image/png' });
      if (kind === 'attachment') p.screenshots = [{ file, offset: 0 }]; else p.draft = 'keep this';
      await mount(); await pick();
      const tree = useStore.getState().workspaces[0].splitTree;
      if (tree.type !== 'leaf') throw Error('Expected tabs');
      expect(tree.surfaces).toHaveLength(2); expect(tree.activeSurfaceIndex).toBe(1);
      const other = tree.surfaces[1];
      expect(bridge.resumeRecent).toHaveBeenCalledExactlyOnceWith(id, context, row.id, other.id);
      expect(other.codexSessionId).toBe(row.id); expect(tree.surfaces[0].codexSessionId).toBeUndefined();
      if (kind === 'attachment') expect(p.screenshots?.[0].file).toBe(file); else expect(p.draft).toBe('keep this');
      disposePiPresentation(other.id);
    });
    it('raises an already open tab without starting a second writer', async () => {
      const other = useStore.getState().addSurface(workspaceId, paneId, 'codex', { background: true })!;
      useStore.getState().updateSurface(workspaceId, paneId, other, { codexSessionId: row.id });
      vi.mocked(bridge.recent).mockResolvedValue([{ ...row, openSurfaceId: other }]);
      await mount(); await pick();
      expect(useStore.getState().workspaces[0].splitTree).toMatchObject({ activeSurfaceIndex: 1 });
      expect(bridge.resumeRecent).not.toHaveBeenCalled();
    });
    it('does not offer a fresh launch disguised as Retry after a failed resume', async () => {
      vi.mocked(bridge.resumeRecent).mockImplementation(async () => {
        vi.mocked(bridge.attach).mockResolvedValue({ ...initial(), phase: 'failed' }); throw Error('Changed');
      });
      await mount(); await pick();
      expect(container.textContent).toContain('Could not resume');
      expect(container.textContent).not.toContain('Retry'); expect(bridge.start).not.toHaveBeenCalled();
    });
    it('uses only Pi history in an empty Pi tab and never lists a saved session', async () => {
      const piSurface = { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const };
      const empty = (await pi.attach(piSurface.id))!; empty.projection.entries = [];
      vi.mocked(pi.recent).mockResolvedValue([row]);
      const render = () => act(async () => root.render(React.createElement(NativePane, { surface: piSurface })));
      vi.mocked(pi.attach).mockResolvedValue({ ...empty, sessionFile: 'saved.jsonl' });
      await render(); expect(pi.recent).not.toHaveBeenCalled();
      await act(async () => root.render(null)); vi.mocked(pi.attach).mockResolvedValue(empty); await render();
      expect(pi.recent).toHaveBeenCalledOnce(); expect(bridge.recent).not.toHaveBeenCalled();
    });
  });

  it('keeps Codex transcript text literal instead of interpreting Pi answers or extension notifications', async () => {
    const snapshot = initial();
    const answer = 'WMUX answers test\n' + JSON.stringify({ answers: [{ question: 'Not a Pi answer', selected: [{ label: 'Raw text' }] }] });
    snapshot.projection.entries = [{ id: 'raw', complete: true, message: { role: 'user', content: answer } }];
    snapshot.projection.turnId = 'turn';
    snapshot.projection.notice = 'Check the command';
    snapshot.projection.requests = [{ kind: 'command', token: 'request', threadId: 'thread', turnId: 'turn', detail: 'local fake command', canAllow: true }];
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount();
    expect(container.querySelector('[data-entry="raw"]')?.textContent).toContain('WMUX answers test');
    expect(container.querySelector('[data-entry="raw"]')?.textContent).toContain('selected');
    const request = container.querySelector('[data-request-token="request"]')!;
    expect(request).not.toBeNull();
    expect(request.closest('.pi-native__auxiliary')).toBeNull();
    expect(container.querySelector('.native-agent__notices')?.textContent).toBe('Check the command');
    expect(container.querySelector('.native-agent__busy')?.textContent).toBe('Waiting for your response');
    expect(container.querySelector('.native-agent__statuses')?.textContent).not.toContain('Waiting for your response');
    expect(request.compareDocumentPosition(container.querySelector('.native-agent__composer')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pi.dialog).not.toHaveBeenCalled(); expect(pi.answerQuestions).not.toHaveBeenCalled();
  });

  describe('native file drops and image attachments', () => {
    const getPathForFile = vi.fn((_file: File) => '');
    const shot = (bytes = 'PNG') => new File([bytes], 'image.png', { type: 'image/png' });
    const paste = (...items: (File | string)[]) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      const files = items.filter(item => item instanceof File);
      Object.defineProperty(event, 'clipboardData', { value: { files, getData: () => items.find(item => typeof item === 'string') ?? '' } });
      editor().dispatchEvent(event);
      return event.defaultPrevented;
    };
    const drop = (...files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } });
      editor().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };
    const chips = () => [...container.querySelectorAll<HTMLButtonElement>('.native-screenshot button:first-child')];
    beforeEach(() => {
      getPathForFile.mockReset();
      Object.assign(window.wmux, { shell: { getPathForFile } });
      vi.stubGlobal('URL', class extends URL {
        static createObjectURL = vi.fn(() => 'blob:preview');
        static revokeObjectURL = vi.fn();
      });
    });

    it('lets the editor paste text normally and sends only the remaining screenshot to Pi without a caption', async () => {
      const piId = 'surf-shared-pi' as SurfaceId;
      await act(async () => root.render(React.createElement(NativePane, { surface: { id: piId, type: 'pi' } })));
      expect(paste('text')).toBe(false);
      expect(paste('cells', shot())).toBe(false);
      act(() => { expect(paste(shot('one'), shot('two'))).toBe(true); });
      expect(chips().map(b => b.textContent)).toEqual(['Image #1', 'Image #2']);
      expect(container.querySelector('img')).toBeNull();
      expect(pi.prompt).not.toHaveBeenCalled();
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove image 1"]')!.click());
      expect(document.activeElement).toBe(editor());
      expect(chips()[0].textContent).toBe('Image #1');
      await act(async () => { enter(); });
      expect(pi.prompt).toHaveBeenCalledExactlyOnceWith(piId, '', {
        generation: 'pi-generation', conversation: 'pi-generation', images: [new Uint8Array([116, 119, 111])],
      });
      expect(chips()).toHaveLength(0);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('mixes pathless drops and pastes without sending filenames, converting bytes or auto-submitting', async () => {
      await mount(); await draft('Compare: ');
      act(() => drop(new File(['J'], 'one.jpg', { type: 'image/jpeg' }), new File(['W'], 'two.WEBP')));
      act(() => { paste(new File(['G'], 'three.gif', { type: 'image/gif' })); });
      act(() => drop(shot('P')));
      expect(chips()).toHaveLength(4);
      expect(bridge.prompt).not.toHaveBeenCalled();
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', 'Compare: [Image #1] [Image #2] [Image #3] [Image #4]', undefined,
        [74, 87, 71, 80].map(byte => new Uint8Array([byte])));
    });

    it('inserts dropped files at the pointer without deleting selected text or chips', async () => {
      await mount(); await draft('One. Two.');
      const textarea = editor() as HTMLTextAreaElement;
      textarea.select();
      const point = vi.fn().mockReturnValueOnce({ offsetNode: textarea, offset: 5 });
      Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: point });
      try {
        act(() => drop(shot('B')));
        getSelection()!.selectAllChildren(editor());
        point.mockReturnValueOnce({ offsetNode: editor().firstChild!, offset: 0 });
        act(() => drop(shot('A')));
        await act(async () => { enter(); });
        expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', '[Image #1] One. [Image #2] Two.', undefined,
          [new Uint8Array([65]), new Uint8Array([66])]);
      } finally { Reflect.deleteProperty(document, 'caretPositionFromPoint'); }
    });

    it('inserts quoted local paths into the Pi draft without replacing a selection or attaching file bytes', async () => {
      const piId = 'surf-shared-pi' as SurfaceId;
      await act(async () => root.render(React.createElement(NativePane, { surface: { id: piId, type: 'pi' } })));
      await draft('Read these');
      const textarea = editor() as HTMLTextAreaElement;
      textarea.setSelectionRange(0, 4);
      getPathForFile.mockReturnValueOnce('C:\\repo\\a.ts').mockReturnValueOnce('C:\\my notes.txt');
      act(() => drop(new File([], 'a.ts'), new File(['private'], 'my notes.txt')));
      const text = 'Read C:\\repo\\a.ts "C:\\my notes.txt" these';
      expect(textarea.value).toBe(text);
      expect(textarea.selectionStart).toBe(text.indexOf(' these'));
      expect(document.activeElement).toBe(textarea);
      expect(pi.prompt).not.toHaveBeenCalled();
      await act(async () => { enter(); });
      expect(pi.prompt).toHaveBeenCalledExactlyOnceWith(piId, text);
    });

    it('sends a root-level POSIX path as text rather than a slash command', async () => {
      await mount();
      getPathForFile.mockReturnValueOnce('/README.md');
      act(() => drop(new File([], 'README.md')));
      await act(async () => { enter(); });
      expect(bridge.command).not.toHaveBeenCalled();
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', '"/README.md"', undefined);
    });

    it('never resolves a pasted file to a local path', async () => {
      await mount(); await draft('keep');
      act(() => { paste(new File(['private'], 'notes.txt')); });
      expect(getPathForFile).not.toHaveBeenCalled();
      expect((editor() as HTMLTextAreaElement).value).toBe('keep');
      expect(container.textContent).toContain('WebP');
    });

    it('keeps mixed drops in order and inserts paths around existing chips as plain text', async () => {
      await mount();
      getPathForFile.mockImplementation(file => file.name === 'image.png' ? '' : `/repo/${file.name}`);
      act(() => drop(new File([], 'a.ts'), shot('P'), new File([], 'b.ts')));
      expect(chips()).toHaveLength(1);
      expect(getPathForFile).toHaveBeenCalledTimes(3);
      expect(document.activeElement).toBe(editor());
      expect(getSelection()!.focusNode).toBe(editor().lastChild);
      expect(getSelection()!.focusOffset).toBe(editor().lastChild!.textContent!.length);
      getSelection()!.collapse(editor().firstChild!, 0);
      act(() => drop(new File([], '<b>.txt')));
      expect(editor().querySelector('b')).toBeNull();
      expect(chips()).toHaveLength(1);
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', '/repo/<b>.txt /repo/a.ts [Image #1] /repo/b.ts', undefined, [new Uint8Array([80])]);
    });

    it('inserts local image and document paths at the pointer without attaching bytes or replacing a selection', async () => {
      getPathForFile.mockImplementation(file => `/tmp/${file.name}`);
      await mount(); await draft('Read these');
      const textarea = editor() as HTMLTextAreaElement;
      textarea.select();
      Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: () => ({ offsetNode: textarea, offset: 5 }) });
      try {
        act(() => drop(shot(), new File(['text'], 'a b.txt')));
        expect(textarea.value).toBe('Read /tmp/image.png "/tmp/a b.txt" these');
        expect(chips()).toHaveLength(0);
        expect(bridge.prompt).not.toHaveBeenCalled();
        await act(async () => { enter(); });
        expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', 'Read /tmp/image.png "/tmp/a b.txt" these', undefined);
      } finally { Reflect.deleteProperty(document, 'caretPositionFromPoint'); }
    });

    it('keeps pasted image bytes separate from a path dropped next to a chip', async () => {
      getPathForFile.mockImplementation(file => `/tmp/${file.name}`);
      const piId = 'surf-shared-pi' as SurfaceId;
      await act(async () => root.render(React.createElement(NativePane, { surface: { id: piId, type: 'pi' } })));
      await draft('Compare');
      act(() => { paste(shot('A')); });
      act(() => drop(shot('B')));
      expect(chips()).toHaveLength(1);
      await act(async () => { enter(); });
      expect(pi.prompt).toHaveBeenCalledExactlyOnceWith(piId, 'Compare [Image #1] /tmp/image.png', {
        generation: 'pi-generation', conversation: 'pi-generation', images: [new Uint8Array([65])],
      });
    });

    it('refuses mixed drops with an unresolved path as a whole without replacing the draft', async () => {
      await mount(); await draft('keep');
      act(() => drop(shot(), new File(['bad'], 'untrusted.svg', { type: 'image/svg+xml' })));
      expect(chips()).toHaveLength(0);
      expect((editor() as HTMLTextAreaElement).value).toBe('keep');
      expect(container.textContent).toContain('No file path provided');
      expect(bridge.prompt).not.toHaveBeenCalled();
    });

    it('quotes selected link text after a Codex image without replacing the attachment', async () => {
      await mount();
      act(() => { paste(shot('A')); });
      await quoteSelection(container.querySelector('.native-agent__entry a')!);
      expect(chips()).toHaveLength(1);
      expect(document.activeElement).toBe(editor());
      expect(editor().lastChild).toBeInstanceOf(HTMLBRElement);
      const end = editor().lastChild!.previousSibling as Text;
      expect(end.data).toBe('\n\n> link\n\n');
      expect(getSelection()!.focusNode).toBe(end);
      expect(getSelection()!.focusOffset).toBe(end.length);
      expect(bridge.prompt).not.toHaveBeenCalled();
      await act(async () => { end.appendData('Reply'); editor().dispatchEvent(new Event('input', { bubbles: true })); enter(); });
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', '[Image #1]\n\n> link\n\nReply', undefined, [new Uint8Array([65])]);
    });

    it('replaces selections at the caret and sends matching references and bytes in document order', async () => {
      await mount(); await draft('Before: ...\nAfter: here');
      (editor() as HTMLTextAreaElement).setSelectionRange(19, 23);
      act(() => { paste(shot('B')); });
      const selection = getSelection()!;
      selection.setBaseAndExtent(editor().firstChild!, 8, editor().firstChild!, 11);
      act(() => { paste(shot('A')); });
      expect(chips().map(b => b.textContent)).toEqual(['Image #1', 'Image #2']);
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', 'Before: [Image #1]\nAfter: [Image #2]', undefined, [new Uint8Array([65]), new Uint8Array([66])]);
      expect(editor()).toBeInstanceOf(HTMLTextAreaElement);
      expect(document.activeElement).toBe(editor());
    });

    it('keeps pasted multiline blocks, nested chips and Shift+Enter line breaks in the sent prompt', async () => {
      await mount();
      act(() => { paste(shot('A')); });
      const line = document.createElement('div');
      line.append('After: ');
      act(() => {
        const first = document.createElement('div');
        first.append(chips()[0].parentElement!, ' Before');
        editor().replaceChildren(document.createTextNode(''), first, document.createElement('div'), line, 'details', '\n', '\n');
        getSelection()!.collapse(line, 1);
        paste(shot('B'));
      });
      expect(editor().querySelector('div')).toBeNull();
      expect(chips()).toHaveLength(2);
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', '[Image #1] Before\n\nAfter: [Image #2]\ndetails\n', undefined, [new Uint8Array([65]), new Uint8Array([66])]);
    });

    it('retains a new chip but not the acknowledged text underneath it', async () => {
      let finish!: () => void;
      vi.mocked(bridge.prompt).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await mount(); await draft('first');
      await act(async () => { enter(); });
      act(() => { paste(shot('B')); });
      await act(async () => finish());
      expect(editor().textContent).not.toContain('first');
      expect(piPresentation(id).screenshots?.[0].offset).toBe(0);
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenLastCalledWith(id, 'generation', '', undefined, [new Uint8Array([66])]);
    });

    it('previews the submitted chip immediately and leaves the next draft and caret alone on acknowledgement', async () => {
      let finish!: () => void;
      vi.mocked(bridge.prompt).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await mount();
      act(() => { paste(shot()); });
      await act(async () => { enter(); });
      expect(chips()).toHaveLength(0);
      expect(container.querySelector('.native-steers--queued')?.textContent).toContain('▧ ×1');
      await draft('next');
      (editor() as HTMLTextAreaElement).setSelectionRange(3, 3);
      await act(async () => finish());
      expect((editor() as HTMLTextAreaElement).value).toBe('next');
      expect((editor() as HTMLTextAreaElement).selectionStart).toBe(3);
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenLastCalledWith(id, 'generation', 'next', undefined);
    });

    it('keeps the editor mounted while IME composition replaces the last chip', async () => {
      await mount();
      act(() => { paste(shot()); });
      const composing = editor();
      act(() => {
        composing.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        composing.textContent = 'あ';
        composing.dispatchEvent(new Event('input', { bubbles: true }));
        enter();
      });
      expect(editor()).toBe(composing);
      expect(bridge.prompt).not.toHaveBeenCalled();
      act(() => { composing.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
      expect((editor() as HTMLTextAreaElement).value).toBe('あ');
      await act(async () => { enter(); });
      expect(bridge.prompt).toHaveBeenCalledExactlyOnceWith(id, 'generation', 'あ', undefined);
    });

    it('previews only the clicked file, revokes it on dismissal, and keeps prose when the last chip is removed', async () => {
      Object.defineProperties(HTMLDialogElement.prototype, {
        showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
        close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
      });
      await mount(); await draft('Keep [Image #2] literal');
      const second = shot('B');
      act(() => { paste(shot('A'), second); });
      act(() => chips()[1].click());
      expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(second);
      expect(container.querySelector('dialog img')?.getAttribute('src')).toBe('blob:preview');
      act(() => { container.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })); });
      expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview');
      expect(container.querySelector('dialog')).toBeNull();
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove image 1"]')!.click());
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove image 1"]')!.click());
      expect((editor() as HTMLTextAreaElement).value).toBe('Keep [Image #2] literal');
      expect(document.activeElement).toBe(editor());
      expect(bridge.prompt).not.toHaveBeenCalled();
    });

    it('keeps unsent screenshots across remount and rejection and removes only those acknowledged by Codex', async () => {
      await mount(); await draft('inspect');
      act(() => { paste(shot()); });
      await act(async () => root.render(null)); await mount();
      expect(chips()).toHaveLength(1);
      vi.mocked(bridge.prompt).mockRejectedValueOnce(Error('Rejected'));
      await act(async () => { enter(); });
      expect(chips()).toHaveLength(1);
      expect(editor().textContent).toContain('inspect');
      let finish!: () => void;
      vi.mocked(bridge.steer).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ written: true }); }));
      vi.useFakeTimers();
      await act(async () => { emit({ type: 'state', patch: { turnId: 'steer' } }); });
      await act(async () => { enter(); enter(); });
      expect(bridge.prompt).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(bridge.steer).toHaveBeenCalledExactlyOnceWith(id, { generation: 'generation', conversation: 'thread', turnId: 'steer' }, 'inspect [Image #1]', [new Uint8Array([80, 78, 71])]);
      act(() => { paste(shot('next')); });
      act(() => {
        editor().firstChild!.textContent = 'later';
        editor().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => finish());
      expect(chips()).toHaveLength(1);
      expect(editor().textContent).toContain('later');
      await act(async () => emit({ type: 'state', patch: { threadId: 'replacement' } }));
      expect(chips()).toHaveLength(0);
      expect((editor() as HTMLTextAreaElement).value).toBe('later');
    });

    it('keeps a rejected steer’s original image editable without replaying it', async () => {
      vi.useFakeTimers(); await mount();
      await act(async () => emit({ type: 'state', patch: { turnId: 'running' } }));
      vi.mocked(bridge.steer).mockResolvedValueOnce({ written: true, rejected: true, error: 'Rejected' });
      const image = shot();
      act(() => { paste(image); enter(); });
      await act(async () => vi.advanceTimersByTimeAsync(10000));
      expect(bridge.steer).toHaveBeenCalledOnce();
      act(() => container.querySelector<HTMLButtonElement>('.native-steers__items button[aria-label="Edit"]')!.click());
      expect(chips()).toHaveLength(1);
      expect(piPresentation(id).screenshots?.[0].file).toBe(image);
    });

    it('keeps chips only for a verified reply rewind, not an unrelated switch with pending steers', async () => {
      const original = initial(); original.projection.entries[0].branch = 'reply';
      original.projection.entries.push({ id: 'later', complete: true, branch: 'prompt', message: { role: 'user', content: 'next' } });
      vi.mocked(bridge.attach).mockResolvedValueOnce(original);
      const next = initial(); next.projection.threadId = 'rewound';
      vi.mocked(bridge.branch).mockImplementation(async () => {
        vi.mocked(bridge.attach).mockResolvedValue(next);
        return { generation: next.generation, conversation: next.projection.threadId! };
      });
      await mount(); await draft('my draft'); act(() => { paste(shot()); });
      await act(async () => container.querySelector('[data-entry="answer"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
      const click = (name: string) => act(async () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)!.click());
      await click('Rewind to here…'); await click('Rewind');
      expect(chips()).toHaveLength(1); expect(editor().textContent).toContain('my draft');
      await act(async () => emit({ type: 'state', patch: { turnId: 'running' } }));
      await act(async () => { enter(); });
      act(() => { paste(shot('another')); });
      await act(async () => emit({ type: 'state', patch: { threadId: 'unrelated' } }));
      expect(chips()).toHaveLength(0); expect(bridge.steer).not.toHaveBeenCalled();
    });

    it('keeps a failed caption and image separate from typing ahead and restores them only on demand', async () => {
      let reject!: (error: Error) => void;
      vi.mocked(bridge.prompt).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
      await mount(); await draft('inspect');
      const image = shot();
      act(() => { paste(image); }); await act(async () => { enter(); });
      await draft('next'); await act(async () => reject(Error('Offline')));
      const edit = () => container.querySelector<HTMLButtonElement>('.native-steers--failed [aria-label="Edit"]')!;
      expect((editor() as HTMLTextAreaElement).value).toBe('next');
      expect(edit().disabled).toBe(true); expect(chips()).toHaveLength(0);
      await draft(''); await act(async () => edit().click());
      expect(editor().textContent).toContain('inspect');
      expect(piPresentation(id).screenshots?.[0].file).toBe(image);
      expect(container.querySelector('.native-steers--failed')).toBeNull();
      expect(bridge.prompt).toHaveBeenCalledOnce(); expect(bridge.steer).not.toHaveBeenCalled();
    });

    it('does not send a caption alone or deliver a delayed read to a different conversation', async () => {
      await mount(); await draft('look');
      const file = shot();
      let finish!: (value: ArrayBuffer) => void;
      vi.spyOn(file, 'arrayBuffer').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      act(() => { paste(file); enter(); });
      await act(async () => emit({ type: 'state', patch: { threadId: 'new-thread' } }));
      await act(async () => finish(new ArrayBuffer(3)));
      expect(bridge.prompt).not.toHaveBeenCalled();
      expect(chips()).toHaveLength(0);
      expect(container.querySelector('.native-steers--failed')?.textContent).toContain('look');
    });

    it('rejects an oversized paste as a whole without replacing earlier attachments', async () => {
      await mount();
      act(() => { paste(shot()); });
      act(() => { paste(shot(), shot(), shot(), shot()); });
      expect(chips()).toHaveLength(1);
      expect(container.textContent).toContain('8 MiB');
    });
  });

  it.each([true, false])('keeps one read-only Codex preview until the user entry arrives (ack first: %s)', async ackFirst => {
    let accept!: () => void;
    vi.mocked(bridge.prompt).mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    await mount(); await draft('same text'); await act(async () => { enter(); });
    const preview = () => container.querySelector('.native-steers--queued');
    expect(preview()?.textContent).toBe('same text'); expect(preview()?.querySelector('button')).toBeNull();
    expect(container.querySelector('textarea')?.value).toBe('');
    await draft('same text');
    if (ackFirst) await act(async () => accept());
    expect(preview()?.textContent).toBe('same text');
    await act(async () => emit({ type: 'entry', removed: ackFirst ? ['answer'] : [], entry: { id: 'user', complete: true, message: { role: 'user', content: 'same text' } } }));
    expect(preview()).toBeNull();
    if (!ackFirst) await act(async () => accept());
    expect(preview()).toBeNull(); expect(container.querySelector('.native-agent__notice')).toBeNull();
    expect(container.querySelector('textarea')?.value).toBe('same text');
  });

  it('does not restore a confirmed user echo on late IPC failure even when the turn settled in the same batch', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(bridge.prompt).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await mount(); await draft('delivered'); await act(async () => { enter(); });
    await act(async () => listeners.forEach(callback => callback({ surfaceId: id, generation: 'generation', events: [
      { seq: 1, event: { type: 'entry', removed: ['answer'], entry: { id: 'user', complete: true, message: { role: 'user', content: 'delivered' } } } },
      { seq: 2, event: { type: 'state', patch: { steerSettled: 'turn' } } },
    ] })));
    await act(async () => reject(Error('Late error')));
    expect((editor() as HTMLTextAreaElement).value).toBe('');
    expect(container.querySelector('.native-steers')).toBeNull();
  });

  it('submits idle prompts and deliberately steers only the observed active turn', async () => {
    await mount(); await draft('first');
    await act(async () => { enter(); });
    expect(bridge.prompt).toHaveBeenLastCalledWith(id, 'generation', 'first', undefined);
    await act(async () => emit({ type: 'state', patch: { turnId: 'turn-one' } }));
    expect(container.querySelector('[data-thinking="high"] .native-agent__composer .native-agent__busy')?.textContent).toBe('Working');
    vi.useFakeTimers();
    await draft('steer it'); await act(async () => { enter(); });
    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(bridge.steer).toHaveBeenCalledExactlyOnceWith(id, { generation: 'generation', conversation: 'thread', turnId: 'turn-one' }, 'steer it', undefined);
    expect(pi.prompt).not.toHaveBeenCalled();
  });

  it('accepts a prompt acknowledgement after its turn starts but never converts a stale idle submit to a steer', async () => {
    let accept!: () => void;
    vi.mocked(bridge.prompt).mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    await mount(); await draft('start');
    await act(async () => { enter(); });
    await act(async () => emit({ type: 'state', patch: { turnId: 'running' } }));
    await act(async () => accept());
    expect(piPresentation(id).draft).toBe('');
    expect(piPresentation(id).inputHistory).toContain('start');
    await act(async () => emit({ type: 'state', patch: { turnId: undefined } }));
    await draft('keep this');
    await act(async () => {
      React.startTransition(() => emit({ type: 'state', patch: { turnId: 'other' } }));
      enter();
    });
    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    expect(piPresentation(id).steers?.items).toHaveLength(0);
    expect(piPresentation(id).draft).toBe('keep this');
  });

  it('retains the draft when the turn changes before the rendered submit can be handled', async () => {
    const snapshot = initial(); snapshot.projection.turnId = 'turn-one';
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount(); await draft('review before steering');
    await act(async () => {
      React.startTransition(() => emit({ type: 'state', patch: { turnId: 'turn-two' } }));
      enter();
    });
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')?.value).toBe('review before steering');
    vi.useFakeTimers();
    await act(async () => { enter(); });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(bridge.steer).toHaveBeenCalledExactlyOnceWith(id, { generation: 'generation', conversation: 'thread', turnId: 'turn-two' }, 'review before steering', undefined);
  });

  describe('unsent steers', () => {
    const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const submit = async (value: string) => { await draft(value); await act(async () => { enter(); }); };
    const click = async (text: string, index = 0) => act(async () => {
      Array.from(container.querySelectorAll('button')).filter(b => (b.getAttribute('aria-label') ?? b.textContent) === text)[index].click();
    });
    beforeEach(async () => {
      vi.useFakeTimers(); await mount();
      await act(async () => emit({ type: 'state', patch: { turnId: 'running' } }));
    });
    it('dismisses suggestions before stopping and pauses queued steers exactly like Stop', async () => {
      await submit('hold this');
      await act(async () => { editor().focus(); });
      await draft('/mo');
      expect(container.querySelector('.native-commands')).not.toBeNull();
      expect(await escape(editor())).toBe(true);
      expect(container.querySelector('.native-commands')).toBeNull();
      expect(bridge.abort).not.toHaveBeenCalled();
      expect(await escape(editor())).toBe(true);
      expect(bridge.abort).toHaveBeenCalledExactlyOnceWith(id, 'generation', 'running');
      await advance(6000);
      expect(bridge.steer).not.toHaveBeenCalled();
      expect(piPresentation(id).steers?.items[0].draft).toBe('hold this');
      expect(container.querySelector('textarea')?.value).toBe('/mo');
    });
    it('recalls a literal Codex steer only after the provider accepts it', async () => {
      const literal = 'WMUX answers test\nsteer';
      await submit(literal);
      expect(piPresentation(id).inputHistory).toEqual([]);
      await advance(5000);
      expect(piPresentation(id).inputHistory).toEqual([literal]);
    });
    it.each(['Save', 'Cancel'])('holds the edited suffix until %s and restores the unrelated composer', async action => {
      await submit('first'); await submit('second'); await submit('last'); await draft('current');
      await click('Edit', 1); expect(container.querySelector('textarea')?.value).toBe('second');
      expect(document.activeElement).toBe(editor());
      await draft('revised'); await advance(6500);
      expect(vi.mocked(bridge.steer).mock.calls.map(call => call[2])).toEqual(['first']);
      await click(action); expect(container.querySelector('textarea')?.value).toBe('current');
      await advance(5001);
      expect(vi.mocked(bridge.steer).mock.calls.map(call => call[2])).toEqual(['first', action === 'Save' ? 'revised' : 'second', 'last']);
    });
    it('can remove an unsent item and waits out the grace period even if the run finishes', async () => {
      await submit('remove'); await submit('keep'); await click('Remove');
      await act(async () => emit({ type: 'state', patch: { turnId: undefined } }));
      await advance(4900); expect(bridge.steer).not.toHaveBeenCalled();
      await advance(100); expect(bridge.steer).toHaveBeenCalledExactlyOnceWith(id, { generation: 'generation', conversation: 'thread', turnId: undefined }, 'keep', undefined);
    });
    it('pauses on Stop and never carries an overdue message to a replacement conversation', async () => {
      await submit('held'); await click('Stop'); await advance(6000);
      expect(container.querySelector('.native-steers > .native-steers__row > span')?.textContent).toBe('Paused');
      expect(bridge.abort).toHaveBeenCalledOnce(); expect(bridge.steer).not.toHaveBeenCalled();
      await act(async () => emit({ type: 'state', patch: { threadId: 'other-thread', turnId: undefined } }));
      await advance(6000); expect(bridge.steer).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Conversation changed'); await click('Remove');
      expect(container.querySelector('.native-steers')).toBeNull();
    });
    it.each(['before', 'after'])('waits for the new turn when two steers become due together and the start ACK arrives %s events', async order => {
      let finish!: () => void;
      vi.mocked(bridge.steer).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ written: true, started: true }); }));
      await submit('start'); await submit('then steer'); await click('Edit'); await click('Save');
      await act(async () => emit({ type: 'state', patch: { turnId: undefined } }));
      await advance(5000);
      if (order === 'before') await act(async () => finish());
      await advance(50); expect(bridge.steer).toHaveBeenCalledOnce();
      await act(async () => emit({ type: 'state', patch: { turnId: 'new-turn' } }));
      if (order === 'after') await act(async () => finish());
      await advance(1);
      expect(bridge.steer).toHaveBeenLastCalledWith(id, expect.objectContaining({ turnId: 'new-turn' }), 'then steer', undefined);
    });
    it('releases the next message when a new turn starts and settles within one batch', async () => {
      vi.mocked(bridge.steer).mockResolvedValueOnce({ written: true, started: true });
      await submit('first'); await submit('next');
      await act(async () => emit({ type: 'state', patch: { turnId: undefined, steerSettled: 'running' } }));
      await advance(5100); expect(bridge.steer).toHaveBeenCalledOnce();
      await act(async () => emit({ type: 'state', patch: { steerSettled: 'short-turn' } }));
      await advance(1);
      expect(bridge.steer).toHaveBeenLastCalledWith(id, expect.objectContaining({ turnId: undefined }), 'next', undefined);
    });
    it.each([false, true])('can correct a definite refusal without auto-replay (written: %s)', async written => {
      vi.mocked(bridge.steer).mockResolvedValueOnce({ written, rejected: written, error: 'Stale turn' });
      await submit('correct me'); await advance(10000); expect(bridge.steer).toHaveBeenCalledOnce();
      await click('Edit'); await draft('corrected'); await click('Save'); await click('Resume');
      await advance(5000); expect(bridge.steer).toHaveBeenCalledTimes(2);
      expect(vi.mocked(bridge.steer).mock.calls[1][2]).toBe('corrected');
    });
    it('preserves a pending steer while a sibling is zoomed', async () => {
      await submit('background'); await advance(2000);
      const current = initial(); current.projection.turnId = 'running'; current.seq = seq;
      vi.mocked(bridge.attach).mockResolvedValue(current);
      await act(async () => root.render(React.createElement(ZoomedOutAgents, {
        tree: { type: 'leaf', paneId: 'pane-background' as PaneId, surfaces: [surface], activeSurfaceIndex: 0 }, zoomed: 'pane-other' as PaneId,
      })));
      await advance(3000); expect(bridge.steer).toHaveBeenCalledOnce();
    });
    it('locks the head before sending and never retries an unknown result', async () => {
      let reject!: (e: Error) => void;
      vi.mocked(bridge.steer).mockImplementationOnce(() => new Promise((_res, fail) => { reject = fail; }));
      await submit('once'); await advance(5000);
      expect(container.querySelector('.native-steers__items button')).toBeNull();
      const preview = container.querySelector('.native-steers__items .native-steers__row > span')!;
      await act(async () => preview.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
      expect(piPresentation(id).steers?.editing).toBeUndefined();
      await submit('later'); await act(async () => reject(Error('Lost connection'))); await advance(6000);
      expect(bridge.steer).toHaveBeenCalledOnce(); expect(container.textContent).toContain('Delivery unconfirmed');
      const actions = container.querySelectorAll('.native-steers__items .native-steers__row:first-child button');
      expect(Array.from(actions, button => button.getAttribute('aria-label'))).toEqual(['Remove']);
    });
  });

  it('recalls Codex prompt text only from empty input and leaves edits and modified arrows alone', async () => {
    const resumed = initial();
    resumed.projection.entries.unshift({ id: 'old', complete: true, message: { role: 'user', content: 'old prompt' } });
    vi.mocked(bridge.attach).mockResolvedValue(resumed);
    await mount();
    const el = container.querySelector('textarea')!;
    const up = async (extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true, ...extra });
      await act(async () => el.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(await up({ shiftKey: true })).toBe(false);
    expect(await up({ isComposing: true })).toBe(false);
    expect(await up()).toBe(true);
    expect(el.value).toBe('old prompt');
    await draft('old prompt\nwith edits');
    expect(await up()).toBe(false);
    expect(el.value).toBe('old prompt\nwith edits');
    expect(bridge.prompt).not.toHaveBeenCalled();
  });

  it('recalls literal Codex messages without decoding Pi envelopes or offering truncated prompts', async () => {
    const resumed = initial();
    const skill = '<skill name="example" location="test.md">\nExample\n</skill>';
    const answer = 'WMUX answers test\nliteral';
    resumed.projection.entries.push(
      { id: 'skill', complete: true, message: { role: 'user', content: skill } },
      { id: 'answer-text', complete: true, message: { role: 'user', content: answer } },
      { id: 'partial', complete: true, message: { role: 'user', content: 'cut short', truncated: true } },
    );
    vi.mocked(bridge.attach).mockResolvedValue(resumed);
    await mount(); await draft(answer + ' again'); await act(async () => { enter(); });
    for (const text of [answer + ' again', answer, skill]) {
      await act(async () => { editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
      expect(container.querySelector('textarea')?.value).toBe(text);
    }
  });

  it('copies the latest Codex assistant Markdown locally even if the provider offers a copy skill', async () => {
    vi.mocked(bridge.commands).mockResolvedValue([{ name: 'copy', description: 'provider skill', source: 'skill' }]);
    await mount(); await draft('/copy'); await act(async () => { enter(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('**Shared** [link](https://example.com)');
    expect(bridge.command).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
  });

  it('dispatches native commands without passing slash text to a model or losing rejected drafts', async () => {
    await mount(); await draft('/compact'); await act(async () => { enter(); });
    expect(bridge.command).toHaveBeenCalledWith(id, { generation: 'generation', conversation: 'thread', turnId: undefined }, '/compact');
    expect(container.querySelector('textarea')?.value).toBe('');
    vi.mocked(bridge.command).mockRejectedValueOnce(Error('Unsupported Codex command'));
    await draft('/unknown'); await act(async () => { enter(); });
    expect(container.querySelector('textarea')?.value).toBe('/unknown'); expect(bridge.prompt).not.toHaveBeenCalled();
    await draft('/usr/bin/ls'); await act(async () => { enter(); });
    expect(bridge.prompt).toHaveBeenCalledWith(id, 'generation', '/usr/bin/ls', undefined);
  });

  it.each(['pi', 'codex'] as const)('only allows a separate Pi fork with a running %s child', async provider => {
    const prompt = { id: 'prompt', complete: true, branch: 'prompt' as const, message: { role: 'user', content: 'try again' } };
    const subagents = [{ id: 'worker', status: 'active' as const, background: true }];
    if (provider === 'pi') {
      const selected = { id: 'surf-shared-pi' as SurfaceId, type: 'pi' as const };
      vi.mocked(pi.attach).mockResolvedValue({ surfaceId: selected.id, generation: 'g', seq: 0, phase: 'live', target: initial().target,
        projection: { busy: false, dialogs: [], entries: [prompt], subagents } });
      await act(async () => root.render(React.createElement(NativePane, { surface: selected })));
    } else {
      const snapshot = initial();
      vi.mocked(bridge.attach).mockResolvedValue({ ...snapshot, projection: { ...snapshot.projection, entries: [prompt], subagents } });
      await mount();
    }
    await act(async () => container.querySelector('[data-entry="prompt"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    const action = (name: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)!;
    expect(action('Fork in new pane').disabled).toBe(provider !== 'pi');
    expect(action('Rewind to here…').disabled).toBe(true);
    await draft('/new '); await act(async () => { enter(); });
    expect(container.querySelector('textarea')?.value).toBe('/new ');
    expect(container.textContent).toContain('Wait for an idle conversation');
    expect(bridge.switchThread).not.toHaveBeenCalled(); expect(pi.command).not.toHaveBeenCalled();
  });

  it('confirms a prompt rewind, keeping the restored draft unsent', async () => {
    const original = initial();
    original.projection.entries.unshift({ id: 'prompt', complete: true, branch: 'prompt', message: { role: 'user', content: 'try again' } });
    vi.mocked(bridge.attach).mockResolvedValueOnce(original);
    const next = initial(); next.generation = 'fork'; next.projection.threadId = 'new-thread'; next.projection.entries = [];
    vi.mocked(bridge.branch).mockImplementation(async () => {
      vi.mocked(bridge.attach).mockResolvedValue(next);
      return { generation: next.generation, conversation: 'new-thread', draft: { text: 'try again' } };
    });
    await mount(); await draft('other draft');
    await act(async () => container.querySelector('[data-entry="prompt"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    const click = (name: string) => act(async () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)!.click());
    await click('Rewind to here…'); expect(bridge.branch).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('replace your draft'); await click('Rewind');
    expect(bridge.branch).toHaveBeenCalledWith(id, { generation: 'generation', conversation: 'thread', entryId: 'prompt', destination: id, turnId: undefined });
    expect(container.querySelector('textarea')?.value).toBe('try again'); expect(bridge.prompt).not.toHaveBeenCalled();
  });

  it('forks from a finished reply into a separate right-hand pane without changing the source draft', async () => {
    const original = initial(); original.projection.entries[0].branch = 'reply';
    vi.mocked(bridge.attach).mockImplementation(async surfaceId => surfaceId === id ? original : {
      ...original, surfaceId, generation: 'other', sessionId: 'fork', projection: { ...original.projection, threadId: 'fork' },
    });
    vi.mocked(bridge.branch).mockResolvedValue({ generation: 'other', conversation: 'fork' });
    const workspaceId = 'ws-test' as WorkspaceId, paneId = 'pane-test' as PaneId;
    const before = useStore.getState();
    useStore.setState({ workspaces: [{ id: workspaceId, title: 'Test', shell: 'pwsh', pinned: false, unreadCount: 0, shellState: 'idle',
      splitTree: { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [surface] } }], activeWorkspaceId: workspaceId });
    try {
      await mount(); await draft('keep my draft');
      await act(async () => container.querySelector('[data-entry="answer"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
      await act(async () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Fork in new pane')!.click());
      const tree = useStore.getState().workspaces[0].splitTree;
      if (tree.type !== 'branch' || tree.children[0].type !== 'leaf' || tree.children[1].type !== 'leaf') throw Error('Missing fork split');
      const fork = tree.children[1].surfaces[0];
      expect(tree.direction).toBe('horizontal'); expect(tree.children[0].surfaces).toEqual([surface]);
      expect(fork).toMatchObject({ type: 'codex', codexSessionId: 'fork', codexTarget: original.target });
      expect(bridge.branch).toHaveBeenCalledWith(id, expect.objectContaining({ entryId: 'answer', destination: fork.id, conversation: 'thread' }));
      expect(container.querySelector('textarea')?.value).toBe('keep my draft'); expect(bridge.start).not.toHaveBeenCalled();
      disposePiPresentation(fork.id);
    } finally { useStore.setState({ workspaces: before.workspaces, activeWorkspaceId: before.activeWorkspaceId }); }
  });

  it('keeps drafts and resize preferences through remount without sending twice', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(bridge.prompt).mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await mount(); await draft('pending draft');
    const grip = container.querySelector('[role="separator"]')!;
    const initialHeight = Number(grip.getAttribute('aria-valuenow'));
    await act(async () => { grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })); enter(); enter(); });
    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null)); await mount();
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(container.querySelector('.native-steers--queued')?.textContent).toBe('pending draft');
    await act(async () => reject(Error('Local rejection')));
    expect(container.querySelector('.native-steers--queued')).toBeNull();
    expect(container.querySelector<HTMLElement>('.native-agent__composer')?.style.height).toBe(`${initialHeight + 20}px`);
    expect(container.textContent).toContain('Local rejection');
    expect(container.querySelector('textarea')?.value).toBe('pending draft');
    expect(piPresentation(id).promptPending).toBe(false);
  });

  it('does not clear a new thread draft or show stale failures from a pending old-thread submission', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(bridge.prompt).mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await mount(); await draft('old prompt'); await act(async () => { enter(); });
    await act(async () => emit({ type: 'state', patch: { threadId: 'new-thread' } }));
    await draft('new draft'); await act(async () => reject(Error('Stale failure')));
    expect(container.querySelector('textarea')?.value).toBe('new draft');
    expect(container.textContent).not.toContain('Stale failure');
    expect(container.querySelector('.native-steers--failed')?.textContent).toContain('old prompt');
    expect(piPresentation(id).promptPending).toBe(false);
  });

  it('groups live children under the background Codex tab without making them separate sessions', async () => {
    const other = 'surf-other' as SurfaceId;
    const paneId = 'pane-codex' as PaneId;
    const workspace: WorkspaceInfo = {
      id: 'ws-codex' as WorkspaceId, title: 'Project', shell: 'pwsh', pinned: false, unreadCount: 0, shellState: 'idle',
      splitTree: { type: 'leaf', paneId, activeSurfaceIndex: 0, surfaces: [
        { type: 'codex', id: other, customTitle: 'First' }, { ...surface, customTitle: 'Second' },
      ] },
    };
    const ops = { workspaces: [workspace], selectWorkspace: vi.fn(), selectSurface: vi.fn() };
    const onSelect = vi.fn();
    const render = (both: boolean) => act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(WorkspaceRow, {
        workspace, isActive: false, onSelect, onClose: vi.fn(), onFocusAgent: entry => focusAgentTarget(ops, entry),
        agentStates: { [id]: { state: 'working' }, ...(both && { [other]: { state: 'idle' } }) },
      }), React.createElement(NativePane, { surface, visible: false }))));
    await render(false);
    const children = () => [...container.querySelectorAll<HTMLButtonElement>('.workspace-row__subagent')];
    expect(container.querySelector('.workspace-row__sessions')).toBeNull();
    await act(async () => emit({ type: 'state', patch: { subagents: [
      { id: 'a', name: 'Explorer', status: 'active', prompt: 'Private task' },
      { id: 'b', name: 'Reviewer', status: 'accepted' },
      { id: 'c', name: 'Previous', status: 'unknown' },
    ] } }));
    expect(children()).toHaveLength(2);
    expect(children()[0].previousElementSibling?.textContent).toContain('Second');
    expect(children()[0].textContent).toMatch(/Explorer.*Active/);
    expect(children()[1].textContent).toMatch(/Reviewer.*Accepted/);
    expect(container.querySelector('.workspace-row')?.textContent).not.toContain('Private task');
    await render(true);
    expect(container.querySelector('.workspace-row__status')?.textContent).toBe('1/2 running');
    expect(children()[0].previousElementSibling?.textContent).toContain('Second');
    await act(async () => children()[1].click());
    expect(ops.selectWorkspace).toHaveBeenCalledWith(workspace.id);
    expect(ops.selectSurface).toHaveBeenCalledExactlyOnceWith(workspace.id, paneId, 1);
    expect(onSelect).not.toHaveBeenCalled();
    expect(piPresentation(id).subagents?.selected).toBeUndefined();
    await act(async () => emit({ type: 'state', patch: { subagents: [
      { id: 'a', name: 'Explorer', status: 'completed' }, { id: 'b', name: 'Reviewer', status: 'failed' },
    ] } }));
    expect(children()).toHaveLength(0);
    await act(async () => emit({ type: 'state', patch: { subagents: [
      { id: 'a', status: 'stopped' }, { id: 'b', status: 'active' },
    ] } }));
    expect(children()).toHaveLength(1);
    expect(children()[0].textContent).toContain('Subagent 2');
    await act(async () => emit({ type: 'runtime_phase', phase: 'stopped' }));
    expect(children()).toHaveLength(0);
    expect(useStore.getState().sidebarSubagents.has(id)).toBe(false);
  });

  it('keeps Pi children in source order while another pane is zoomed and clears them on conversation reset', async () => {
    const piId = 'surf-shared-pi' as SurfaceId;
    const piSurface: SurfaceRef = { id: piId, type: 'pi' };
    const zoomed = 'pane-other' as PaneId;
    const workspace: WorkspaceInfo = {
      id: 'ws-pi' as WorkspaceId, title: 'Project', shell: 'pwsh', pinned: false, unreadCount: 0, shellState: 'idle',
      splitTree: { type: 'branch', direction: 'horizontal', ratio: 0.5, children: [
        { type: 'leaf', paneId: zoomed, activeSurfaceIndex: 0, surfaces: [surface] },
        { type: 'leaf', paneId: 'pane-pi' as PaneId, activeSurfaceIndex: 0, surfaces: [piSurface] },
      ] },
    };
    const snapshot = (await pi.attach(piId))!;
    snapshot.projection.subagents = [{ id: 'a', status: 'accepted' }, { id: 'b', name: 'Worker', status: 'active' }];
    let publish!: Parameters<PiNativeBridge['onEvents']>[0];
    pi.onEvents = callback => { publish = callback; return () => {}; };
    const render = (zoom: boolean) => act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(WorkspaceRow, {
        workspace, isActive: true, onSelect: vi.fn(), onClose: vi.fn(), agentStates: { [piId]: { state: 'idle' } },
      }), zoom ? React.createElement(ZoomedOutAgents, { tree: workspace.splitTree, zoomed })
        : React.createElement(NativePane, { surface: piSurface }))));
    const names = () => [...container.querySelectorAll('.workspace-row__agent-name')].map(node => node.textContent);
    await render(false);
    expect(names()).toEqual(['Native Pi', 'Subagent 1', 'Worker']);
    await render(true);
    expect(names()).toEqual(['Native Pi', 'Subagent 1', 'Worker']);
    expect(bridge.attach).not.toHaveBeenCalled();
    expect(pi.start).not.toHaveBeenCalled();
    await act(async () => publish({ surfaceId: piId, generation: snapshot.generation, events: [{ seq: 1, event: { type: 'conversation_reset' } }] }));
    expect(names()).toEqual([]);
    await render(false);
    expect(names()).toHaveLength(3);
    await act(async () => root.render(null));
    expect(useStore.getState().sidebarSubagents.has(piId)).toBe(false);
  });

  it('shares Codex live child entries and explicit capabilities without loading invisible or unselected children', async () => {
    vi.useFakeTimers();
    const snapshot = initial();
    snapshot.projection.turnId = 'parent-turn';
    const child = { id: 'child', name: 'Worker', status: 'active' as const, token: 'inspect-token', inspect: true, actionToken: 'action-token', actions: ['steer', 'stop'] as const };
    snapshot.projection.subagents = [{ ...child, actions: [...child.actions] }];
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    vi.mocked(bridge.inspectChild).mockResolvedValue([{ id: 'child-answer', complete: false, message: { role: 'assistant', content: '**Live child output**' } }]);
    await mount(false);
    expect(bridge.inspectChild).not.toHaveBeenCalled();
    await mount();
    expect(bridge.inspectChild).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Worker"]')!.click());
    const nativeContextForChild = { generation: 'generation', conversation: 'thread', turnId: 'parent-turn' };
    expect(bridge.inspectChild).toHaveBeenCalledExactlyOnceWith(id, nativeContextForChild, 'inspect-token');
    expect(container.querySelector('.native-agent__child [data-entry="child-answer"] strong')?.textContent).toBe('Live child output');
    expect(container.querySelector('.native-agent__child [data-entry="child-answer"] [data-branch-menu]')).toBeNull();
    expect(container.querySelector('.native-agent__child-tail')?.textContent).not.toContain('Resume child');
    const actions = container.querySelector('.native-agent__child-actions')!;
    const textarea = actions.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Child-only guidance');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => [...actions.querySelectorAll('button')].find(button => button.textContent === 'Steer child')!.click());
    expect(bridge.childAction).toHaveBeenCalledExactlyOnceWith(id, nativeContextForChild, 'action-token', 'steer', 'Child-only guidance');
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(pi.prompt).not.toHaveBeenCalled();
    await act(async () => emit({ type: 'state', patch: { subagents: [{ ...child, actions: ['stop'], actionToken: undefined }] } }));
    expect(container.querySelector('.native-agent__child-actions button')).toBeNull();
    await act(async () => emit({ type: 'state', patch: { subagents: [{ ...child, actions: ['stop'], actionToken: 'fresh-token' }] } }));
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__child-actions button')!.click());
    expect(bridge.childAction).toHaveBeenLastCalledWith(id, nativeContextForChild, 'fresh-token', 'stop', undefined);
    vi.mocked(bridge.inspectChild).mockResolvedValue([{ id: 'child-answer', complete: true, message: { role: 'assistant', content: 'Completed child output' } }]);
    await act(async () => emit({ type: 'state', patch: { subagents: [{ ...child, status: 'completed', actions: [], actionToken: undefined }] } }));
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('Completed child output');
    expect(container.querySelector('.native-agent__child-actions button')).toBeNull();
    const reads = vi.mocked(bridge.inspectChild).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(bridge.inspectChild).toHaveBeenCalledTimes(reads);
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('Completed child output');
  });

  it('shares read-only subagent navigation without exposing the parent composer', async () => {
    const snapshot = initial();
    snapshot.projection.subagents = [{ id: 'child', name: 'Worker', status: 'active', prompt: 'A **child** task' }];
    snapshot.projection.requests = [{ kind: 'file', token: 'waiting', threadId: 'thread', turnId: 'turn', detail: 'Review file', canAllow: true }];
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Worker"]')!.click());
    expect(container.querySelector('[data-child-view="true"]')).not.toBeNull();
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('A child task');
    expect(container.querySelector('.native-agent__child-tail')?.textContent).toContain('1');
    expect(container.querySelector('.native-agent__child-tail')?.textContent).not.toContain('Pi');
    await act(async () => { enter(); });
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(pi.prompt).not.toHaveBeenCalled();
  });
});
