// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NativePane from '../../src/renderer/components/NativeAgent/NativePane';
import type { CodexBatch, CodexBridge, CodexEvent, CodexSnapshot } from '../../src/shared/codex-native-state';
import type { PiNativeBridge, PiNativeSnapshot } from '../../src/shared/pi-native-state';
import type { SurfaceId, SurfaceRef } from '../../src/shared/types';
import { disposePiPresentation, piPresentation } from '../../src/renderer/utils/pi-native-presentation';

const id = 'surf-shared-codex' as SurfaceId;
const surface: SurfaceRef = { id, type: 'codex' };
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
    start: vi.fn(async () => initial()), attach: vi.fn(async () => initial()), stop: vi.fn(async () => {}),
    prompt: vi.fn(async () => {}), abort: vi.fn(async () => {}), respond: vi.fn(async () => {}),
    models: vi.fn(async () => []), threads: vi.fn(async () => []), configure: vi.fn(async () => {}), switchThread: vi.fn(async () => {}),
    onEvents: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
  };
  const piSnapshot: PiNativeSnapshot = { surfaceId: 'surf-shared-pi', generation: 'pi-generation', seq: 0, phase: 'live', projection: { busy: false, dialogs: [], entries: [{ id: 'pi-answer', complete: true, message: { role: 'assistant', content: 'Pi uses **shared** rows' } }] } };
  pi = {
    start: vi.fn(async () => piSnapshot), attach: vi.fn(async () => piSnapshot), stop: vi.fn(async () => {}),
    prompt: vi.fn(async () => 'started' as const), answerQuestions: vi.fn(async () => 'started' as const), abort: vi.fn(async () => {}), dialog: vi.fn(async () => {}),
    models: vi.fn(async () => []), setModel: vi.fn(async () => ({ id: 'model', provider: 'provider' })), setThinking: vi.fn(async () => {}), onEvents: () => () => {},
  };
  Object.defineProperty(window, 'wmux', { configurable: true, value: { codexNative: bridge, piNative: pi } });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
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
const enter = () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

describe('shared native conversation pane', () => {
  it('routes both providers through shared transcript and composer without starting or stopping runtimes', async () => {
    await act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(NativePane, { surface: { id: 'surf-shared-pi' as SurfaceId, type: 'pi' } }),
      React.createElement(NativePane, { surface }))));
    expect(container.querySelectorAll('.pi-native__log')).toHaveLength(2);
    expect(container.querySelectorAll('.pi-native__composer')).toHaveLength(2);
    expect(container.querySelectorAll('.pi-native__markdown strong')).toHaveLength(2);
    expect(container.querySelector('[data-native-codex] [aria-label="Message Codex"]')).not.toBeNull();
    expect(container.querySelector('[data-native-pi] [aria-label="Message Pi"]')).not.toBeNull();
    const codex = container.querySelector('[data-native-codex]')!;
    expect(codex.querySelector('.pi-native__composer')!.compareDocumentPosition(codex.querySelector('.codex-native__controls')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bridge.start).not.toHaveBeenCalled(); expect(pi.start).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(bridge.stop).not.toHaveBeenCalled(); expect(pi.stop).not.toHaveBeenCalled();
  });

  it('keeps Codex transcript text literal instead of interpreting Pi answers or extension notifications', async () => {
    const snapshot = initial();
    const answer = 'WMUX answers test\n' + JSON.stringify({ answers: [{ question: 'Not a Pi answer', selected: [{ label: 'Raw text' }] }] });
    snapshot.projection.entries = [{ id: 'raw', complete: true, message: { role: 'user', content: answer } }];
    snapshot.projection.requests = [{ kind: 'command', token: 'request', threadId: 'thread', turnId: 'turn', detail: 'local fake command', canAllow: true }];
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount();
    expect(container.querySelector('[data-entry="raw"]')?.textContent).toContain('WMUX answers test');
    expect(container.querySelector('[data-entry="raw"]')?.textContent).toContain('selected');
    const request = container.querySelector('[data-request-token="request"]')!;
    expect(request).not.toBeNull();
    expect(request.closest('.pi-native__auxiliary')).toBeNull();
    expect(request.compareDocumentPosition(container.querySelector('.pi-native__composer')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pi.dialog).not.toHaveBeenCalled(); expect(pi.answerQuestions).not.toHaveBeenCalled();
  });

  it('submits idle prompts and deliberately steers only the observed active turn', async () => {
    await mount(); await draft('first');
    await act(async () => { enter(); });
    expect(bridge.prompt).toHaveBeenLastCalledWith(id, 'generation', 'first', undefined);
    await act(async () => emit({ type: 'state', patch: { turnId: 'turn-one' } }));
    expect(container.querySelector('.pi-native__busy')?.textContent).toContain('steer');
    await draft('steer it'); await act(async () => { enter(); });
    expect(bridge.prompt).toHaveBeenLastCalledWith(id, 'generation', 'steer it', 'turn-one');
    expect(pi.prompt).not.toHaveBeenCalled();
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
    await act(async () => { enter(); });
    expect(bridge.prompt).toHaveBeenCalledWith(id, 'generation', 'review before steering', 'turn-two');
  });

  it('keeps drafts and resize preferences through remount without sending twice', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(bridge.prompt).mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await mount(); await draft('pending draft');
    const grip = container.querySelector('[role="separator"]')!;
    await act(async () => { grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })); enter(); enter(); });
    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    const height = piPresentation(id).editorHeight;
    expect(height).toBeGreaterThan(58);
    await act(async () => root.render(null)); await mount();
    expect(container.querySelector('textarea')?.value).toBe('pending draft');
    expect(container.querySelector<HTMLElement>('.pi-native__composer')?.style.height).toBe(`${height}px`);
    await act(async () => reject(Error('Local rejection')));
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
    expect(piPresentation(id).promptPending).toBe(false);
  });

  it('shares read-only subagent navigation without exposing the parent composer', async () => {
    const snapshot = initial();
    snapshot.projection.subagents = [{ id: 'child', name: 'Worker', status: 'active', prompt: 'A **child** task' }];
    snapshot.projection.requests = [{ kind: 'file', token: 'waiting', threadId: 'thread', turnId: 'turn', detail: 'Review file', canAllow: true }];
    vi.mocked(bridge.attach).mockResolvedValue(snapshot);
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.pi-native__subagent-summary')!.click());
    await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === 'Open')!.click());
    expect(container.querySelector('[data-child-view="true"]')).not.toBeNull();
    expect(container.querySelector('.pi-native__child')?.textContent).toContain('A child task');
    expect(container.querySelector('.pi-native__child-tail')?.textContent).toContain('1');
    expect(container.querySelector('.pi-native__child-tail')?.textContent).not.toContain('Pi');
    await act(async () => { enter(); });
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(pi.prompt).not.toHaveBeenCalled();
  });
});
