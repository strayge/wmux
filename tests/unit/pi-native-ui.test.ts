// @vitest-environment jsdom
import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import hljs from 'highlight.js/lib/core';
import { crc32, deflateSync } from 'node:zlib';
import CommandPalette from '../../src/renderer/components/CommandPalette/CommandPalette';
import { useKeyboardShortcuts } from '../../src/renderer/hooks/useKeyboardShortcuts';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NativePopup from '../../src/renderer/components/NativeAgent/NativePopup';
import PiNativePane, { piImageSource, rawPiText } from '../../src/renderer/components/PiNative/PiNativePane';
import { attachPi } from '../../src/renderer/components/PiNative/attach-pi';
import { openNativePi, pinPiTarget, startNativePi } from '../../src/renderer/components/PiNative/open-pi';
import { useStore } from '../../src/renderer/store';
import * as browser from '../../src/renderer/utils/open-in-browser';
import { piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import { killSurfacePty } from '../../src/renderer/store/pty-teardown';
import { isEditableTarget } from '../../src/renderer/hooks/shortcut-target';
import { applyPiNativeBatch, type PiNativeBatch, type PiNativeBridge, type PiNativeSnapshot, type PiRecord } from '../../src/shared/pi-native-state';
import type { PaneId, SurfaceId, WorkspaceId, SurfaceRef } from '../../src/shared/types';

const ws = 'ws-test' as WorkspaceId;
const pane = 'pane-test' as PaneId;
const surface = (id = 'surf-pi'): SurfaceRef => ({ id: id as SurfaceId, type: 'pi' });
const snapshot = (id = 'surf-pi', seq = 0): PiNativeSnapshot => ({ surfaceId: id, generation: 'g', seq, phase: 'live', projection: { busy: false, entries: [{ id: 'm', complete: true, message: { role: 'assistant', content: '**original** [link](https://example.com) <script>bad()</script> ![no](file:///secret)' } }], dialogs: [] } });
function fake() {
  const listeners = new Set<(b: PiNativeBatch) => void>();
  const bridge: PiNativeBridge = {
    start: vi.fn(async id => snapshot(id)), attach: vi.fn(async id => snapshot(id)),
    steer: vi.fn(async () => ({ written: true })), command: vi.fn(async () => {}), commands: vi.fn(async () => []), branch: vi.fn(),
    answerQuestions: vi.fn(async () => 'queued' as const),
    prompt: vi.fn(async () => 'queued' as const), abort: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    childAction: vi.fn(async () => true),
    inspectChild: vi.fn(async () => 'User: child task'),
    setThinking: vi.fn(async () => {}),
    modelPreferences: vi.fn(async () => ({ favorites: [], hidden: [], recent: [], remember: true, levels: {} })),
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
const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === text || b.getAttribute('aria-label') === text)!;
const enter = async () => act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
const click = async (text: string) => {
  if (text === 'Send') { await enter(); return; }
  if (text === 'Back') return act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-row.is-selected')!.click());
  if (text === 'Open') return act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-row')!.click());
  if (text === 'Completed') return act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-completed')!.click());
  if (text === 'Models') { await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Select model"]')!.click()); return; }
  if (text === 'Copy Markdown') await act(async () => container.querySelector('[data-entry]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })));
  await act(async () => button(text).click());
};
const expandProvider = async () => act(async () => document.querySelector<HTMLButtonElement>('.native-models__provider')!.click());
const chooseModel = async () => {
  await expandProvider();
  await act(async () => document.querySelector<HTMLButtonElement>('.native-models__select')!.click());
};
async function draft(value: string) {
  await act(async () => {
    const el = container.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('native Pi surface', () => {
  it('renders persisted bash, summaries and malformed custom content without losing the pane', async () => {
    const initial = snapshot();
    const messages = [
      { role: 'bashExecution', command: 'pwd', output: '/fixture', exitCode: 0 },
      { role: 'compactionSummary', summary: 'Earlier **context**', tokensBefore: 62000 },
      { role: 'branchSummary', summary: 'Branch context ' + 'x'.repeat(2400) + ' **Conclusion**' },
      { role: 'custom', content: [null, 'Literal text', { type: 'text', text: 'Extension text' }, { type: 'future', payload: 'Useful data' }] },
      { role: 'custom', customType: 'build_report', content: { message: 'Object content' } },
      { role: 'assistant', content: null },
    ];
    initial.projection.entries = messages.map((message, i) => ({ id: `variant-${i}`, complete: true, message })) as typeof initial.projection.entries;
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount();
    for (const text of ['$ pwd', '/fixture', 'Exit code: 0', 'Compaction summary', 'Earlier context', 'Branch context', 'Literal text', 'Extension text', 'Useful data', 'Object content']) expect(container.textContent).toContain(text);
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(rawPiText({ id: 'empty', complete: true, message: { role: 'assistant' } } as any)).toBe('');
    const summaries = container.querySelectorAll<HTMLDetailsElement>('.native-agent__entry--summary .pi-native__summary');
    expect(summaries).toHaveLength(2);
    expect(summaries[0].open).toBe(false);
    expect(summaries[0].querySelector('summary')?.textContent).toContain(`${(62000).toLocaleString()} tokens`);
    await act(async () => summaries[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    await click('Copy text');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Compaction summary\n\nEarlier context');
    await act(async () => summaries[0].querySelector('summary')!.click());
    expect(summaries[0].open).toBe(true);
    expect(summaries[0].querySelector('.native-agent__markdown strong')?.textContent).toBe('context');
    await act(async () => summaries[1].querySelector<HTMLElement>('.native-agent__chevron')!.click());
    expect(summaries[1].querySelector('.native-agent__markdown strong')?.textContent).toBe('Conclusion');
    expect(summaries[1].querySelector('details,button')).toBeNull();
    const headings = container.querySelectorAll('.native-agent__entry--custom .pi-native__custom-header strong');
    expect(Array.from(headings, el => el.textContent)).toEqual(['custom', 'build_report']);
  });
  it('uses the extension rail for Intercom without losing the source, relay warning or unmatched content', async () => {
    const initial = snapshot();
    const bodyText = 'Reviewed **the patch**.';
    const content = `**From remote · unverified cross-machine** (session ID: s; C:/work)\n\nTo reply: intercom(...)\n\n_id abc_\n\n${bodyText}`;
    const message = { role: 'custom', customType: 'intercom_message', content, details: {
      from: { name: 'local relay', cwd: 'C:/work' }, message: { replyTo: 'a19f80ad-rest' }, bodyText,
    } };
    initial.projection.entries = [
      { id: 'peer', complete: true, message },
      { id: 'fallback', complete: true, message: { ...message, content: 'Different message' } },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount();
    const [peer, fallback] = container.querySelectorAll('.native-agent__entry--custom');
    expect(peer.querySelector('.pi-native__custom-header strong')?.textContent).toBe('Intercom · remote · unverified cross-machine');
    expect(peer.querySelector('.pi-native__custom-header span')?.textContent).toBe('C:/work');
    expect(peer.querySelector('.native-agent__markdown strong')?.textContent).toBe('the patch');
    const metadata = peer.querySelector('details')!;
    expect(metadata.open).toBe(false);
    expect(metadata.querySelector('summary')?.textContent).toContain('a19f80ad');
    expect(metadata.textContent).toContain('To reply: intercom(...)');
    expect(fallback.textContent).toContain('Different message');
    expect(fallback.querySelector('details')).toBeNull();
    await click('Copy Markdown');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(content);
  });
  it('folds long Intercom bodies independently of the sender metadata', async () => {
    const initial = snapshot();
    const bodyText = 'x'.repeat(2400) + '\nnext\n**Conclusion**';
    initial.projection.entries = [{ id: 'peer', complete: true, message: {
      role: 'custom', customType: 'intercom_message', details: { bodyText },
      content: `**From reviewer** (session ID: s)\n\n${bodyText}`,
    } }];
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    const peer = container.querySelector('[data-entry="peer"]')!;
    const output = peer.querySelector<HTMLDetailsElement>('.native-agent__output')!;
    const meta = peer.querySelector<HTMLDetailsElement>('.pi-native__peer-meta')!;
    expect(peer.querySelector('button')).toBeNull();
    expect(output.querySelector('.native-agent__hidden-lines')?.textContent).toBe('+2 lines');
    expect(output.querySelector('.native-agent__markdown')?.textContent?.trim()).toHaveLength(2400);
    await act(async () => output.querySelector<HTMLElement>('.pi-native__custom-header')!.click());
    expect(output.querySelector('.native-agent__markdown strong')?.textContent).toBe('Conclusion');
    expect(meta.open).toBe(false);
    await act(async () => meta.querySelector('summary')!.click());
    expect(output.open).toBe(true);
    await act(async () => output.querySelector<HTMLElement>('.native-agent__markdown')!.click());
    expect(output.open).toBe(false);
    expect(meta.open).toBe(true);
  });
  it('folds the recorded Pi write source instead of showing JSON arguments or the success message', async () => {
    const initial = snapshot();
    const lines = Array.from({ length: 12 }, (_, i) => `  const x${i} = "<img src=x>";`);
    const args = { path: 'src/example.ts', content: lines.join('\r\n') + '\r\n' };
    initial.projection.entries = [
      { id: 'call', complete: true, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'w', name: 'write', arguments: args }] } },
      { id: 'written', complete: true, message: { role: 'toolResult', toolCallId: 'w', toolName: 'write', args, content: 'Successfully wrote file' } },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    const article = container.querySelector<HTMLElement>('[data-entry="written"]')!;
    expect(container.querySelectorAll('.native-agent__tool')).toHaveLength(1);
    expect(article.querySelector('.native-agent__keyarg')?.textContent).toBe(args.path);
    expect(article.querySelector('.native-agent__hidden-lines')?.textContent).toBe('+2 lines');
    expect(article.querySelector('pre')?.textContent).toBe(lines.slice(0, 10).join('\n'));
    await act(async () => article.querySelector<HTMLElement>('.hljs-keyword')!.click());
    expect(article.querySelector('pre')?.textContent).toBe(lines.join('\n') + '\n');
    expect(article.querySelector('img,.native-agent__args,.native-agent__hidden-lines')).toBeNull();
    expect(article.textContent).not.toContain('Successfully wrote');
    await act(async () => article.querySelector('pre')!.click());
    expect(article.querySelector('details')!.open).toBe(false);
  });
  it('folds persisted shell output from the preview, header and empty space without a second output control', async () => {
    const initial = snapshot();
    initial.projection.entries = [{ id: 'shell', complete: true, message: { role: 'bashExecution', command: 'check',
      output: Array.from({ length: 26 }, (_, i) => `row-${i}`).join('\n'), exitCode: 0 } }];
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    const article = container.querySelector<HTMLElement>('[data-entry="shell"]')!;
    const details = article.querySelector('details')!;
    expect(article.querySelector('.native-agent__hidden-lines')?.textContent).toBe('+24 lines');
    expect(article.textContent).not.toContain('row-0');
    await act(async () => article.querySelector('pre')!.click());
    expect(details.open).toBe(true);
    expect(article.textContent).toContain('row-0');
    expect(article.querySelector('button,.native-agent__hidden-lines')).toBeNull();
    await act(async () => article.click());
    expect(details.open).toBe(false);
    await act(async () => details.querySelector('summary')!.click());
    expect(details.open).toBe(true);
  });
  it('distinguishes unsuccessful and cancelled shell commands from successful ones', async () => {
    const initial = snapshot();
    initial.projection.entries = [
      { exitCode: 0 }, { exitCode: 1 }, { cancelled: true, exitCode: 130 }, {},
    ].map((result, index) => ({ id: `shell-${index}`, complete: true, message: { role: 'bashExecution', command: 'check', content: '', ...result } }));
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    expect([...container.querySelectorAll<HTMLElement>('[data-entry]')].map(row => row.dataset.tool))
      .toEqual(['success', 'error', 'interrupted', 'unknown']);
  });
  it('isolates a rendering failure to its pane and retries display without restarting Pi', async () => {
    const bad = snapshot('surf-bad'); bad.projection.entries[0].message = null as any;
    vi.mocked(rpc.bridge.attach).mockImplementation(async id => id === 'surf-bad' ? bad : snapshot(id));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(async () => root.render(React.createElement(React.Fragment, null,
        React.createElement(PiNativePane, { surface: surface('surf-bad'), bridge: rpc.bridge }),
        React.createElement(PiNativePane, { surface: surface('surf-good'), bridge: rpc.bridge }))));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Other panes are unaffected');
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      vi.mocked(rpc.bridge.attach).mockImplementation(async id => snapshot(id));
      await click('Retry display');
      expect(container.querySelectorAll('textarea')).toHaveLength(2);
      expect(rpc.bridge.start).not.toHaveBeenCalled(); expect(rpc.bridge.stop).not.toHaveBeenCalled();
    } finally { errors.mockRestore(); killSurfacePty(surface('surf-good')); killSurfacePty(surface('surf-bad')); }
  });
  it('uses terminal typography preferences and identifies macOS targets', async () => {
    const prefs = useStore.getState().terminalPrefs;
    useStore.setState({ terminalPrefs: { ...prefs, fontFamily: 'Menlo, monospace', fontSize: 17 } });
    const initial = snapshot(); initial.target = { host: 'darwin', cwd: '/fixture' };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    try {
      await mount();
      expect(container.querySelector<HTMLElement>('.native-agent')?.style.fontSize).toBe('17px');
      expect(container.querySelector<HTMLElement>('.native-agent')?.style.fontFamily).toContain('Menlo');
      expect(container.querySelector('.native-agent__target')?.textContent).toBe('macOS · /fixture');
    } finally { useStore.setState({ terminalPrefs: prefs }); }
  });
  it('uses compact app menus for footer paths, but keeps terminal typography in pickers', async () => {
    const { terminalPrefs, sidebarPrefs } = useStore.getState();
    useStore.setState({ terminalPrefs: { ...terminalPrefs, fontSize: 20 }, sidebarPrefs: { ...sidebarPrefs, textScale: 120 } });
    const initial = snapshot();
    initial.target = { host: 'wsl', distro: 'Ubuntu', cwd: '/home/me/my project' };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    const nativeFileLink = vi.fn(async () => ({ kind: 'revealed' }));
    Object.assign(window.wmux, { explorer: { nativeFileLink } });
    try {
      await mount();
      const folder = container.querySelector<HTMLButtonElement>('.native-agent__target > button')!;
      expect(folder.textContent).toBe('/home/me/my project');
      await act(async () => folder.previousElementSibling!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(nativeFileLink).not.toHaveBeenCalled();
      await act(async () => folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
      const menu = document.querySelector<HTMLElement>('.native-agent__popup[role="menu"]')!;
      expect(menu.style.fontSize).toBe('15px');
      expect(menu.style.fontFamily).toBe('var(--ui-font)');
      await click('Copy path');
      expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('/home/me/my project');
      expect(nativeFileLink).not.toHaveBeenCalled();
      await act(async () => folder.click());
      expect(nativeFileLink).toHaveBeenCalledExactlyOnceWith('surf-pi', 'pi', expect.objectContaining({ generation: 'g', conversation: 'g' }), '', 'open-root');
      await click('Models');
      expect(document.querySelector<HTMLElement>('.native-agent__popup[role="dialog"]')?.style.fontSize).toBe('20px');
    } finally { useStore.setState({ terminalPrefs, sidebarPrefs }); }
  });
  it('accepts Cmd+Enter in the composer and editor dialog without intercepting native copy', async () => {
    const initial = snapshot();
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount(); await draft('message');
    await act(async () => container.querySelector('[aria-label="Message Pi"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    expect(rpc.bridge.prompt).toHaveBeenCalledWith('surf-pi', 'message');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'extension_ui_request', id: 'edit', method: 'editor', prefill: 'answer' } }] }));
    await act(async () => container.querySelector('[aria-label="Edit answer"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    expect(rpc.bridge.dialog).toHaveBeenCalledWith('surf-pi', 'g', 'edit', { value: 'answer' });
  });
  it.each(['queued', 'started', 'handled'] as const)('clears the draft without announcing a %s prompt', async disposition => {
    vi.mocked(rpc.bridge.prompt).mockResolvedValueOnce(disposition);
    await mount(); await draft('hello'); await enter();
    expect(rpc.bridge.prompt).toHaveBeenCalledExactlyOnceWith('surf-pi', 'hello');
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(container.querySelector('.native-agent__notice')).toBeNull();
  });
  it('sends child-only controls to the exact attempt and preserves both drafts on rejection', async () => {
    const initial = snapshot();
    initial.projection.busy = true;
    initial.projection.subagents = [{ id: 'a', name: 'Worker', status: 'active', token: 'target', provider: 'gotgenes', actions: ['steer', 'stop'] }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    vi.mocked(rpc.bridge.childAction).mockResolvedValueOnce(false);
    await mount(); await draft('parent');
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    expect(button('Stop child')).toBeUndefined();
    await click('Open');
    await act(async () => container.querySelector('.native-agent__subagent-row.is-selected')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(rpc.bridge.abort).not.toHaveBeenCalled();
    await draft('child'); await click('Steer child');
    const ctx = { generation: 'g', conversation: 'g' };
    expect(rpc.bridge.childAction).toHaveBeenCalledWith('surf-pi', ctx, 'target', 'steer', 'child');
    expect(container.querySelector<HTMLTextAreaElement>('.native-agent__child-actions textarea')!.value).toBe('child');
    vi.useFakeTimers();
    try {
      await act(async () => vi.advanceTimersByTime(5000));
      expect(container.textContent).toContain('The child no longer accepts this action.');
      await click('Stop child');
      expect(rpc.bridge.childAction).toHaveBeenLastCalledWith('surf-pi', ctx, 'target', 'stop', undefined);
      expect(container.textContent).toContain('Stop accepted.');
      await act(async () => vi.advanceTimersByTime(3500));
      expect(container.textContent).not.toContain('Stop accepted.');
    } finally { vi.useRealTimers(); }
    await click('Back'); expect(container.querySelector('textarea')!.value).toBe('parent');
    expect(rpc.bridge.prompt).not.toHaveBeenCalled(); expect(rpc.bridge.abort).not.toHaveBeenCalled();
  });
  it('times accepted launches, reveals completed rows below their disclosure and counts only the latest group', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const emit = async (seq: number, event: PiRecord) => act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq, event: { ...event, observedAt: Date.now(), toolName: 'Agent' } },
    ] }));
    await mount();
    await emit(1, { type: 'tool_execution_start', toolCallId: 'a', args: { model: 'test-model', description: 'First task' } });
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    const rows = () => container.querySelectorAll<HTMLButtonElement>('.native-agent__subagent-row');
    const summary = () => container.querySelector('.native-agent__subagent-summary')!.textContent;
    await act(async () => vi.advanceTimersByTime(2000));
    expect(rows()[0].textContent).toContain('test-model');
    expect(rows()[0].textContent).toContain('0:02');
    expect(rows()[0].getAttribute('aria-description')).toBe('Accepted');
    expect(rows()[0].textContent).not.toContain('Accepted');
    await emit(2, { type: 'tool_execution_end', toolCallId: 'a', result: { details: { status: 'completed', durationMs: 2000 } } });
    expect(summary()).toContain('1/1 completed');
    expect(rows()[0].querySelector('.native-agent__subagent-icon.is-completed')?.textContent).toBe('✓');
    expect(rows()[0].title).toBe('Completed');
    expect(rows()[0].querySelector('.native-agent__subagent-name[title]')).toBeNull();
    expect(rows()[0].textContent).not.toContain('Completed');
    expect(summary()).not.toContain('failed');
    await act(async () => vi.advanceTimersByTime(4999));
    expect(rows()).toHaveLength(1);
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.querySelector('.native-agent__subagents')).toBeNull();
    await emit(3, { type: 'tool_execution_start', toolCallId: 'b' });
    await emit(4, { type: 'tool_execution_start', toolCallId: 'c' });
    await emit(5, { type: 'tool_execution_end', toolCallId: 'b', isError: true });
    expect(summary()).toContain('0/2 completed · 1 failed');
    await click('Completed');
    expect(container.querySelector('.native-agent__subagent-completed + .native-agent__subagent-row')?.textContent).toContain('First task');
    await act(async () => rows()[1].click());
    await emit(6, { type: 'tool_execution_end', toolCallId: 'c', result: { details: { status: 'completed' } } });
    await act(async () => vi.advanceTimersByTime(6000));
    expect(container.querySelector('.native-agent__subagent-row.is-selected')).not.toBeNull();
    expect(summary()).toContain('1/2 completed · 1 failed');
    await click('Back');
    expect(container.querySelector('.native-agent__subagents')).toBeNull();
  });
  it('hides a collapsed panel five seconds after the last child stops, even with failures', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const initial = snapshot();
    initial.projection.subagents = [
      { id: 'a', status: 'failed', finishedAt: Date.now() },
      { id: 'b', status: 'active', token: 'worker' },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount();
    const panel = () => container.querySelector('.native-agent__subagents');
    await act(async () => vi.advanceTimersByTime(6000));
    expect(panel()).not.toBeNull();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'subagent_live', observedAt: Date.now(), row: { id: 'b', token: 'worker', status: 'stopped' } } },
    ] }));
    await act(async () => vi.advanceTimersByTime(4999));
    expect(panel()).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(panel()).toBeNull();
  });
  it('renders child messages with native disclosures, without duplicating calls or sharing parent actions and state', async () => {
    const initial = snapshot();
    const prompt = 'Check **this**';
    const result = '```ts\nconst ok = true;\n```\n![image](file:///secret) [file](private.md)';
    initial.projection.subagents = [{ id: 'a', name: 'Worker', status: 'active', token: 'attempt', inspect: true, prompt, result }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    vi.mocked(rpc.bridge.inspectChild).mockResolvedValue([
      { id: 'u', complete: true, message: { role: 'user', content: prompt } },
      { id: 'm', complete: true, message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'Check **command**' }, { type: 'toolCall', id: 'call', name: 'bash' },
      ] } },
      { id: 'tool', complete: true, message: { role: 'toolResult', toolCallId: 'call', toolName: 'bash', args: { command: 'pwd' }, content: '/test' } },
      { id: 'reply', complete: true, message: { role: 'assistant', content: result } },
    ]);
    await mount(); await draft('parent');
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await click('Open');
    const log = container.querySelector('.native-agent__child')!;
    expect(log.querySelector('.native-agent__entry--user strong')?.textContent).toBe('this');
    expect(log.querySelectorAll('.native-agent__tool')).toHaveLength(1);
    expect(log.querySelector('.native-agent__keyarg')?.textContent).toBe('$ pwd');
    expect(log.querySelectorAll('.hljs-keyword')).toHaveLength(1);
    expect(log.querySelector('img,[data-native-path]')).toBeNull();
    const thinking = log.querySelector<HTMLDetailsElement>('.native-agent__thinking')!;
    await act(async () => { thinking.open = true; thinking.dispatchEvent(new Event('toggle')); });
    expect(thinking.querySelector('strong')?.textContent).toBe('command');
    expect(piPresentation('surf-pi').expanded.size).toBe(0);
    await act(async () => log.querySelector('[data-entry="u"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    expect(button('Copy Markdown')).toBeDefined();
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    await click('Back');
    expect(container.querySelector('textarea')!.value).toBe('parent');
    expect(rpc.bridge.branch).not.toHaveBeenCalled();
    expect(rpc.bridge.prompt).not.toHaveBeenCalled();
  });
  it('loads child images separately, keeps zoom local, and releases offscreen previews', async () => {
    const initial = snapshot();
    initial.projection.subagents = [{ id: 'a', name: 'Worker', status: 'active', token: 'attempt', inspect: true }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    let intersect!: (visible: boolean) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { intersect = visible => callback([{ isIntersecting: visible }]); }
      observe() {} disconnect() {}
    });
    const url = 'data:image/png;base64,AAAA';
    vi.mocked(rpc.bridge.inspectChild).mockImplementation(async (_surface, _context, _token, imageId) => imageId ? url : [
      { id: 'image', complete: true, message: { role: 'toolResult', toolName: 'read', content: [{ type: 'image', imageId: 'image-ref' }] } },
    ]);
    try {
      await mount();
      await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
      await click('Open');
      expect(rpc.bridge.inspectChild).toHaveBeenCalledTimes(1);
      await act(async () => intersect(true));
      expect(rpc.bridge.inspectChild).toHaveBeenLastCalledWith('surf-pi', { generation: 'g', conversation: 'g' }, 'attempt', 'image-ref');
      const preview = container.querySelector<HTMLButtonElement>('.native-agent__child .native-agent__image-preview')!;
      expect(preview.querySelector('img')?.src).toBe(url);
      await act(async () => preview.click());
      expect(document.querySelector<HTMLImageElement>('dialog img')?.src).toBe(url);
      await act(async () => intersect(false));
      expect(document.querySelector('dialog img')).not.toBeNull();
      await act(async () => document.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })));
      expect(preview.querySelector('img')).toBeNull();
      await click('Back');
      expect(container.querySelector('.native-agent__image-preview')).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });
  it('follows new child messages until scrolled up and anchors a surviving row when the tail rolls', async () => {
    const initial = snapshot();
    initial.projection.subagents = [{ id: 'a', name: 'Worker', status: 'active', token: 'attempt', inspect: true }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    const rows = ['one', 'two', 'three', 'four'].map(id => ({ id, complete: true, message: { role: 'assistant', content: id } }));
    vi.mocked(rpc.bridge.inspectChild).mockResolvedValueOnce(rows.slice(0, 2)).mockResolvedValueOnce(rows.slice(0, 3)).mockResolvedValue(rows.slice(1));
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    vi.useFakeTimers();
    try {
      await click('Open');
      const log = container.querySelector<HTMLElement>('.native-agent__child')!;
      Object.defineProperties(log, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(log.scrollTop).toBe(500);
      const row = log.querySelector<HTMLElement>('[data-entry="two"]')!;
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => ({ top: (log.querySelector('[data-entry="one"]') ? 200 : 100) - log.scrollTop, bottom: 80 } as DOMRect));
      await act(async () => { log.scrollTop = 215; log.dispatchEvent(new Event('scroll')); });
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(log.scrollTop).toBe(115);
      await click('Jump to latest');
      expect(log.scrollTop).toBe(500);
      expect(piPresentation('surf-pi').top).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('only reads the selected transcript, as inert text separate from the parent draft', async () => {
    const initial = snapshot();
    initial.projection.subagents = [{ id: 'a', name: 'Worker', status: 'completed', finishedAt: Date.now(), token: 'attempt', inspect: true }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    vi.mocked(rpc.bridge.inspectChild).mockResolvedValue('Earlier message' + 'x'.repeat(8500) + '<img src="file:///secret">');
    await mount(); await draft('parent');
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    expect(rpc.bridge.inspectChild).not.toHaveBeenCalled();
    await click('Open');
    expect(rpc.bridge.inspectChild).toHaveBeenCalledWith('surf-pi', { generation: 'g', conversation: 'g' }, 'attempt');
    const log = container.querySelector('.native-agent__transcript')!;
    expect(log.textContent).not.toContain('Earlier message'); expect(log.querySelector('img')).toBeNull();
    await click('Load earlier'); expect(log.textContent).toContain('Earlier message');
    await click('Back'); expect(container.querySelector('textarea')!.value).toBe('parent');
    expect(rpc.bridge.prompt).not.toHaveBeenCalled();
  });
  it('follows a selected attempt through late correlation and retries a busy final read', async () => {
    const initial = snapshot();
    const row = { id: 'child:token', token: 'token', inspect: true, name: 'Worker', status: 'active' as const };
    const sibling = { ...row, id: 'child:other', token: 'other', name: 'Sibling' };
    initial.projection.subagents = [{ id: 'tool:call', toolCallId: 'call', status: 'accepted', name: 'Pending' }, row,
      { id: 'tool:second', toolCallId: 'second', status: 'accepted' }, sibling];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    vi.mocked(rpc.bridge.inspectChild).mockResolvedValueOnce('live').mockRejectedValueOnce(new Error('busy')).mockResolvedValue('final');
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Worker"]')!.click());
    vi.useFakeTimers();
    try {
      await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
        { seq: 1, event: { type: 'subagent_live', row: { ...row, toolCallId: 'call', status: 'completed' } } },
        { seq: 2, event: { type: 'subagent_live', row: { ...sibling, toolCallId: 'second' } } },
      ] }));
      await act(async () => vi.advanceTimersByTimeAsync(1600));
      expect(container.querySelector('.native-agent__transcript')?.textContent).toContain('final');
      expect(piPresentation('surf-pi').subagents?.selected).toBe('tool:call');
      expect(piPresentation('surf-pi').subagents?.order).toEqual(['tool:call', 'tool:second']);
      expect(container.querySelectorAll('.native-agent__subagent-row')).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
  it('navigates read-only subagent observations without RPC controls and retains parent presentation', async () => {
    const initial = snapshot();
    initial.projection.subagents = Array.from({ length: 7 }, (_, i) => ({ id: `child-${i}`, name: `Worker ${i}`, status: i === 0 ? 'accepted' as const : 'completed' as const, background: i === 0, prompt: 'Inspect **task**', result: '<script>unsafe()</script>\n\nResult **ready**' }));
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount(); await draft('parent draft');
    const state = piPresentation('surf-pi'); state.follow = false; state.top = 123; state.anchor = { id: 'm', offset: 7 }; state.expanded.add('m');
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    expect(container.querySelectorAll('.native-agent__subagent-row')).toHaveLength(1);
    await click('Completed');
    expect(container.querySelectorAll('.native-agent__subagent-row')).toHaveLength(7);
    const nativeAgentCss = readFileSync('src/renderer/styles/native-agent.css', 'utf8');
    expect(nativeAgentCss).toMatch(/subagent-summary[^}]*height:24px/);
    expect(nativeAgentCss).toMatch(/subagent-list[^}]*max-height:66px; overflow:auto/);
    expect(nativeAgentCss).toMatch(/subagent-row[^}]*height:22px/);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Worker 0"]')!.click());
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('Accepted · Live status unavailable');
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('Full live child conversation and controls are unavailable via this RPC');
    expect(container.querySelector('.native-agent__child script')).toBeNull();
    expect(container.querySelector('.native-agent__child strong')?.textContent).toBe('Accepted');
    expect(container.querySelector('[aria-label="Message Pi"]')?.closest('[hidden][inert]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Select model"]')?.closest('[hidden]')).not.toBeNull();
    expect(container.querySelector('.native-agent__log[aria-label="Conversation"]')?.hasAttribute('hidden')).toBe(true);
    const childLog = container.querySelector<HTMLElement>('.native-agent__child')!;
    await act(async () => { childLog.scrollTop = 64; childLog.dispatchEvent(new Event('scroll')); });
    await act(async () => root.render(null)); await mount();
    expect(state.subagents?.selected).toBe('child-0'); expect(container.querySelector('.native-agent__child')?.scrollTop).toBe(64);
    expect(container.querySelector('[aria-label="Back from Worker 0"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Back from Worker 0"]')!.click());
    expect(state.draft).toBe('parent draft'); expect(state.top).toBe(123); expect(state.anchor).toEqual({ id: 'm', offset: 7 }); expect(state.expanded.has('m')).toBe(true);
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Message Pi"]')!.value).toBe('parent draft');
    for (const method of ['start', 'prompt', 'abort', 'stop', 'models', 'setModel', 'setThinking', 'dialog'] as const) expect(rpc.bridge[method]).not.toHaveBeenCalled();
  });
  it('keeps observations updating, freezes navigation order and focuses pending parent questions only on Back', async () => {
    const initial = snapshot(); initial.projection.subagents = [{ id: 'a', name: 'Research', status: 'active' }, { id: 'b', name: 'Review', status: 'unknown' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Research"]')!.click());
    const back = container.querySelector<HTMLButtonElement>('[aria-label="Back from Research"]')!; back.focus();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'extension_ui_request', id: 'later', method: 'input', title: 'Parent question' } }] }));
    expect(document.activeElement).toBe(back); expect(container.textContent).toContain('Parent needs you · 1 questions — use Back');
    const updated = { ...initial, seq: 3, projection: { ...initial.projection, dialogs: [{ type: 'extension_ui_request', id: 'later', method: 'input', title: 'Parent question' }], subagents: [{ id: 'b', name: 'Review', status: 'unknown' as const }, { id: 'a', name: 'Research', status: 'completed' as const, finishedAt: Date.now(), result: '**Finished**' }] } };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(updated);
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 3, event: { type: 'agent_settled' } }] }));
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('Finished');
    expect(container.querySelector('.native-agent__subagent-name')?.textContent).toBe('Research');
    await act(async () => back.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Answer"]')); expect(rpc.bridge.dialog).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Review"]')!.click());
    vi.mocked(rpc.bridge.attach).mockResolvedValue({ ...updated, generation: 'replacement' });
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'replacement', events: [{ seq: 1, event: { type: 'agent_settled' } }] }));
    expect(piPresentation('surf-pi').subagents?.selected).toBeUndefined(); expect(container.querySelector('.native-agent__child')).toBeNull();
  });
  it('preserves child navigation order until the summary returns to the parent and collapses the list', async () => {
    const initial = snapshot(); initial.projection.subagents = [
      { id: 'done', name: 'Done', status: 'completed' }, { id: 'unknown', name: 'Unknown', status: 'unknown' },
      { id: 'live', name: 'Live', status: 'active' }, { id: 'failed', name: 'Failed', status: 'failed' },
      { id: 'accepted', name: 'Accepted', status: 'accepted' },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    const names = () => Array.from(container.querySelectorAll('.native-agent__subagent-name')).map(el => el.textContent);
    await click('Completed');
    expect(names()).toEqual(['Failed', 'Live', 'Unknown', 'Accepted', 'Done']);
    const roster = container.querySelector('.native-agent__subagents')!;
    expect(roster.firstElementChild?.className).toBe('native-agent__subagent-list');
    expect(roster.lastElementChild?.className).toBe('native-agent__subagent-summary');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Live"]')!.click());
    expect(piPresentation('surf-pi').subagents?.order).toEqual(['failed', 'live', 'unknown', 'accepted', 'done']);
    const summary = roster.querySelector<HTMLButtonElement>('button.native-agent__subagent-summary')!;
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    const updated = { ...initial, seq: 2, projection: { ...initial.projection, subagents: [{ id: 'new', name: 'New failure', status: 'failed' as const, finishedAt: Date.now() }, ...initial.projection.subagents.map(a => ({ ...a, status: 'completed' as const }))] } };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(updated);
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 2, event: { type: 'agent_settled' } }] }));
    expect(names()).toEqual(['New failure', 'Failed', 'Live', 'Unknown', 'Accepted', 'Done']);
    await act(async () => summary.click());
    expect(container.querySelector('.native-agent__child')).toBeNull();
    expect(roster.querySelector('.native-agent__subagent-list')).toBeNull();
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    await act(async () => summary.click());
    expect(names()).toEqual(['New failure', 'Done', 'Unknown', 'Live', 'Failed', 'Accepted']);
    expect(roster.querySelector('.is-selected')).toBeNull();
  });
  it('preserves measured resized-editor tail height and bounds shrink by editor capacity plus captured chrome', async () => {
    const initial = snapshot(); initial.projection.subagents = [{ id: 'a', name: 'Worker', status: 'accepted', tokens: '1.2k token', model: 'Reported model', thinkingLevel: 'high', prompt: 'Task text', activity: 'Last observation', result: 'Final output' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); piPresentation('surf-pi').editorHeight = 120; await mount();
    const pane = container.querySelector('section.native-agent')!;
    Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 300 });
    const parentTail = container.querySelector('[aria-label="Message Pi"]')!.parentElement!.parentElement!;
    vi.spyOn(parentTail, 'getBoundingClientRect').mockReturnValue({ height: 190 } as DOMRect);
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Worker"]')!.click());
    expect(container.querySelector<HTMLElement>('.native-agent__child-tail')!.style.height).toBe('190px');
    expect(container.querySelector('.pi-native__auxiliary')!.hasAttribute('hidden')).toBe(true);
    const child = container.querySelector('.native-agent__child')!;
    expect(child.textContent).toContain('Reported model · Thinking: high · 1.2k token'); expect(child.textContent).not.toContain('1.2k token tokens');
    expect(Array.from(child.querySelectorAll('h3,h4')).every(el => el.getAttribute('tabindex') === '0')).toBe(true);
    expect(child.querySelector('button,input,textarea,select')).toBeNull(); expect(child.textContent).toContain('Metadata');
    Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 200 }); await mount();
    expect(container.querySelector<HTMLElement>('.native-agent__child-tail')!.style.height).toBe('150px');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'runtime_phase', phase: 'failed', error: 'Connection lost' } }] }));
    expect(container.textContent).toContain('Parent notice: Connection lost');
  });
  it('distinguishes accepted Agent background launches from completed foreground results', async () => {
    const initial = snapshot(); initial.projection.entries = ['background', 'completed'].map(status => ({ id: status, complete: true, message: { role: 'toolResult', toolName: 'Agent', details: { status }, content: 'Reported tool output' } }));
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    const background = container.querySelector('[data-entry="background"] summary')!;
    expect(background.querySelector('.native-agent__glyph')?.textContent).toBe('↳'); expect(background.querySelector('strong')?.textContent).toBe('Agent launch');
    expect(container.querySelector('[data-entry="completed"] .native-agent__glyph')?.textContent).toBe('✓');
  });
  it('marks late nonterminal observations unavailable after parent failure without automatic recovery', async () => {
    const initial = snapshot(); initial.projection.subagents = [{ id: 'a', name: 'Research', status: 'active', activity: 'Last observed progress' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('.native-agent__subagent-summary')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open Research"]')!.click());
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'runtime_phase', phase: 'failed', error: 'Parent disconnected' } }] }));
    expect(container.querySelector('.native-agent__child')?.textContent).toContain('Unknown · Live status unavailable');
    expect(container.querySelector('.native-agent__subagent-summary')?.textContent).toContain('0/1 completed');
    expect(container.textContent).toContain('Parent disconnected'); expect(container.textContent).toContain('Parent: failed');
    expect(button('Retry')).toBeUndefined(); expect(rpc.bridge.start).not.toHaveBeenCalled();
    await click('Back'); expect(button('Retry')).toBeTruthy(); expect(rpc.bridge.start).not.toHaveBeenCalled();
  });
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
    await click(method === 'confirm' ? 'Yes' : method === 'select' ? 'Second' : 'Submit');
    expect(rpc.bridge.dialog).toHaveBeenCalledExactlyOnceWith('surf-pi', 'g', 'question', method === 'confirm' ? { confirmed: true } : { value: method === 'select' ? 'Second' : method === 'editor' ? 'line one\nline two' : '' });
    expect(container.textContent).toContain('consumption is not acknowledged');
    focus.remove(); killSurfacePty(surface('surf-other'));
  });
  it('keeps multiline select prompts intact and answers only from the focused list', async () => {
    const initial = snapshot();
    const title = 'Choose a destination\n\n  left   right\n  a      b';
    initial.projection.dialogs = [{ id: 'choose', method: 'select', title, options: ['First', 'Second'] }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    const prompt = container.querySelector('.pi-native__select-title')!;
    expect(prompt.textContent).toBe(title);
    expect(prompt.querySelector('strong')?.textContent).toBe('Choose a destination');
    expect(button('Submit')).toBeUndefined();
    const rows = container.querySelectorAll<HTMLButtonElement>('.native-agent__dialog [role="option"]');
    const press = (key: string) => act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
    await act(async () => container.querySelector<HTMLElement>('.native-agent__log')!.focus());
    await press('ArrowDown'); await press('Enter'); await press('Escape');
    expect(rows[0].tabIndex).toBe(0);
    expect(rpc.bridge.dialog).not.toHaveBeenCalled();
    await act(async () => rows[0].focus());
    await press('ArrowDown');
    expect(document.activeElement).toBe(rows[1]);
    expect(rows[1].getAttribute('aria-selected')).toBe('true');
    await press('ArrowUp');
    expect(document.activeElement).toBe(rows[0]);
    await press('ArrowUp');
    expect(rpc.bridge.dialog).not.toHaveBeenCalled();
    await press('Enter');
    await act(async () => rows[0].click());
    expect(rpc.bridge.dialog).toHaveBeenCalledExactlyOnceWith('surf-pi', 'g', 'choose', { value: 'Second' });
  });
  it('ignores a second click on a replacement select and lets Escape cancel it', async () => {
    const initial = snapshot();
    initial.projection.dialogs = [{ id: 'choose', method: 'select', options: ['First'] }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    const row = button('First');
    await act(async () => row.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })));
    expect(rpc.bridge.dialog).not.toHaveBeenCalled();
    await act(async () => { row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(rpc.bridge.dialog).toHaveBeenCalledExactlyOnceWith('surf-pi', 'g', 'choose', { cancelled: true });
    expect(rpc.bridge.abort).not.toHaveBeenCalled();
  });
  it.each(['input', 'editor'])('inserts quoted paths into Pi %s dialogs only before submission', async method => {
    const initial = snapshot();
    initial.projection.dialogs = [{ type: 'extension_ui_request', id: 'q', method }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    const getPathForFile = vi.fn(() => 'C:\\my files\\sample.jpg');
    Object.assign(window.wmux, { shell: { getPathForFile } });
    await mount();
    const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>('.native-agent__dialog :is(input,textarea)')!;
    const drop = async () => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files: [new File([], 'sample.jpg')] } });
      await act(async () => { field.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    await drop();
    expect(field.value).toBe('"C:\\my files\\sample.jpg"');
    expect(rpc.bridge.dialog).not.toHaveBeenCalled();
    await click('Submit');
    expect(rpc.bridge.dialog).toHaveBeenCalledExactlyOnceWith('surf-pi', 'g', 'q', { value: field.value });
    await drop(); expect(getPathForFile).toHaveBeenCalledOnce();
  });
  it('docks one extension dialog at a time and ignores repeat Stop while cancellation is pending', async () => {
    const initial = snapshot(); initial.projection.busy = true;
    initial.projection.stats = { contextUsage: { tokens: 100, contextWindow: 200, percent: 50 } };
    initial.projection.dialogs = [{ id: 'first', method: 'input', title: 'First' }, { id: 'next', method: 'confirm', title: 'Next' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    expect(container.querySelector('.native-agent__stats')?.getAttribute('title')).toBe('Context: 100 / 200 tokens (50.0%)');
    expect(container.querySelectorAll('.native-agent__dock .native-agent__dialog')).toHaveLength(1);
    expect(container.querySelector('.native-agent__busy')?.textContent).toBe('Waiting for your response');
    expect(button('Yes')).toBeUndefined();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'dialog_closed', id: 'first', expired: true } }] }));
    expect(container.querySelector('.native-agent__dialog')?.getAttribute('aria-label')).toBe('Next');
    let done!: () => void;
    vi.mocked(rpc.bridge.abort).mockReturnValueOnce(new Promise<void>(resolve => { done = resolve; }));
    await click('Stop'); await click('Stop');
    expect(button('Stop').disabled).toBe(true); expect(rpc.bridge.abort).toHaveBeenCalledOnce();
    await act(async () => done()); expect(button('Stop').disabled).toBe(false);
    expect(rpc.bridge.dialog).not.toHaveBeenCalled();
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
  it('leaves extension info inline at the point it arrived, outside the actionable message list', async () => {
    await mount();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'extension_ui_request', method: 'notify', notifyType: 'info', message: 'Intercom contact target: test' } },
      { seq: 2, event: { type: 'message_end', message: { role: 'user', content: 'next prompt' } } },
    ] }));
    const info = container.querySelector('.native-agent__log .native-agent__info')!;
    expect(info.textContent).toBe('Intercom contact target: test');
    expect(info.previousElementSibling?.getAttribute('data-entry')).toBe('m');
    expect(info.nextElementSibling?.textContent).toContain('next prompt');
    expect(info.closest('details,[data-entry]')).toBeNull();
    expect(container.querySelector('.pi-native__auxiliary details')).toBeNull();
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
    expect(container.querySelector('.native-agent__markdown strong')?.textContent).toBe('original');
    expect(piImageSource({ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' })).toBeUndefined();
    expect(piImageSource({ type: 'image', mimeType: 'image/png', data: 'AAAA' })).toBe('data:image/png;base64,AAAA');
    expect(piImageSource({ type: 'image', mimeType: 'image/png', data: 'bad<script>' })).toBeUndefined();
  });
  it('routes web links with modifier inversion and keeps link menus separate from message menus', async () => {
    const open = vi.spyOn(browser, 'openInWmuxBrowser').mockImplementation(() => {});
    try {
      await mount();
      const link = container.querySelector('a')!;
      for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
        await act(async () => link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...modifiers })));
        expect(open).toHaveBeenLastCalledWith('https://example.com', { invert: Object.keys(modifiers).length > 0 });
      }
      await act(async () => link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
      expect(document.querySelector('[data-menu-open]')).toBeNull();
      expect(document.querySelector('.native-agent__link-target')?.textContent).toBe(link.title);
      await click('Copy link address');
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://example.com');
    } finally { open.mockRestore(); }
  });
  it('uses the same light-dismiss dialog and close icon for Markdown and linked images', async () => {
    const initial = snapshot();
    initial.target = { host: 'windows', cwd: 'C:\\repo' };
    initial.projection.busy = true;
    initial.projection.entries[0].message.content = '[doc](README.md) [image](preview.png)';
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    const nativeFileLink = vi.fn().mockResolvedValueOnce({ kind: 'markdown', content: '**Selectable**' })
      .mockResolvedValueOnce({ kind: 'image', src: 'data:image/png;base64,AAAA' });
    Object.assign(window.wmux, { explorer: { nativeFileLink } });
    await mount();
    for (const link of container.querySelectorAll('a')) {
      await act(async () => link.click());
      const dialog = container.querySelector<HTMLDialogElement>('dialog[open][data-browser-cover]')!;
      expect(dialog.getAttribute('closedby')).toBe('any');
      const close = dialog.querySelector<HTMLButtonElement>('.native-agent__preview-close')!;
      expect(close.querySelector('svg')).not.toBeNull();
      expect(close.getAttribute('aria-label')).toBe(link.textContent === 'doc' ? 'Close' : 'Close image');
      await act(async () => dialog.querySelector<HTMLElement>('strong, img')!.click());
      expect(dialog.open).toBe(true);
      await act(async () => close.click());
      expect(container.querySelector('dialog')).toBeNull();
    }
    expect(nativeFileLink).toHaveBeenCalledTimes(2);
    expect(rpc.bridge.abort).not.toHaveBeenCalled();
  });
  it('copies full project paths, sends only relative paths, and discards a late preview after conversation reset', async () => {
    const initial = snapshot();
    initial.target = { host: 'windows', cwd: 'C:\\repo' };
    initial.projection.entries[0].message.content = '[doc](docs/a%20b.md)';
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    const nativeFileLink = vi.fn().mockResolvedValueOnce({ kind: 'markdown', content: '**Preview** [web](https://example.com)' });
    Object.assign(window.wmux, { explorer: { nativeFileLink } });
    await mount();
    const link = container.querySelector('a')!;
    const menu = () => act(async () => link.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })));
    await menu(); await click('Copy file path');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('C:\\repo\\docs\\a b.md');
    expect(nativeFileLink).not.toHaveBeenCalled();
    await act(async () => link.click());
    expect(nativeFileLink).toHaveBeenCalledWith('surf-pi', 'pi', expect.objectContaining({ generation: 'g', conversation: 'g' }), 'docs/a b.md', 'open');
    expect(container.querySelector('dialog[open] strong')?.textContent).toBe('Preview');
    const open = vi.spyOn(browser, 'openInWmuxBrowser').mockImplementation(() => {});
    try {
      await act(async () => container.querySelector<HTMLAnchorElement>('dialog a')!.click());
      expect(open).toHaveBeenCalledOnce();
      expect(container.querySelector('dialog')).toBeNull();
    } finally { open.mockRestore(); }
    nativeFileLink.mockResolvedValueOnce({ kind: 'revealed' });
    await menu(); await click('Reveal in File Explorer');
    expect(nativeFileLink).toHaveBeenLastCalledWith('surf-pi', 'pi', expect.anything(), 'docs/a b.md', 'reveal');
    let resolve!: (value: unknown) => void;
    nativeFileLink.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await act(async () => link.click());
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'conversation_reset' } }] }));
    await act(async () => resolve({ kind: 'text', content: 'stale' }));
    expect(container.querySelector('dialog')).toBeNull();
  });
  it('shows long replies in full while streaming and after completion but still folds tool output', async () => {
    const initial = snapshot();
    const content = 'Long answer. '.repeat(2500) + '**Conclusion**';
    initial.projection.entries = [
      { id: 'stream', complete: false, message: { role: 'assistant', content: [{ type: 'text', text: content }] } },
      { id: 'reply', complete: true, message: { role: 'assistant', content } },
      { id: 'tool', complete: true, message: { role: 'toolResult', toolName: 'read', content } },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    for (const id of ['stream', 'reply']) {
      const entry = container.querySelector(`[data-entry="${id}"]`)!;
      expect(entry.querySelector('strong')?.textContent).toBe('Conclusion');
      expect(entry.querySelector('button[aria-expanded]')).toBeNull();
    }
    const tool = container.querySelector('[data-entry="tool"]')!;
    expect(tool.textContent).not.toContain('Conclusion');
    expect(tool.querySelector('button')).toBeNull();
    await act(async () => tool.querySelector<HTMLElement>('.native-agent__tool-tail')!.click());
    expect(tool.textContent).toContain('Conclusion');
    await act(async () => tool.querySelector<HTMLElement>('.native-agent__markdown strong')!.click());
    expect(tool.querySelector('details')!.open).toBe(false);
  });
  it('highlights only complete prose, memoizes history and copies untouched Markdown', async () => {
    const raw = '```ts\r\n\tconst x = "hello";\r\n```';
    const initial = snapshot();
    initial.projection.entries = [
      { id: 'm', complete: true, message: { role: 'assistant', content: raw } },
      { id: 'stream', complete: false, message: { role: 'assistant', content: raw } },
      { id: 'tool', complete: true, message: { role: 'toolResult', content: raw, toolName: 'read' } },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    const highlight = vi.spyOn(hljs, 'highlight');
    try {
      await mount();
      expect(container.querySelector('[data-entry="m"] .hljs-keyword')?.textContent).toBe('const');
      expect(container.querySelector('[data-entry="stream"] .native-agent__markdown')).not.toBeNull();
      expect(container.querySelector('[data-entry="stream"] [class*="hljs-"]')).toBeNull();
      await act(async () => container.querySelector<HTMLElement>('[data-entry="tool"]')!.click());
      expect(container.querySelector('[data-entry="tool"] .native-agent__markdown')).not.toBeNull();
      expect(container.querySelector('[data-entry="tool"] [class*="hljs-"]')).toBeNull();
      expect(highlight).toHaveBeenCalledTimes(1);
      await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'agent_settled' } }] }));
      expect(highlight).toHaveBeenCalledTimes(1);
      await click('Copy Markdown');
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(raw);
    } finally { highlight.mockRestore(); }
  });
  it('offers /copy and copies the last assistant Markdown without thinking, tools or a prompt', async () => {
    const initial = snapshot();
    initial.projection.entries.push(
      { id: 'answer', complete: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '**last**' }] } },
      { id: 'call', complete: true, message: { role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'read' }] } },
      { id: 'result', complete: true, message: { role: 'toolResult', content: 'not the answer' } },
    );
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    await act(async () => container.querySelector('textarea')!.focus());
    await draft('/cop');
    expect(container.querySelector('[role="option"]')?.textContent).toContain('/copy');
    await enter(); await enter();
    expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('**last**');
    expect(rpc.bridge.command).not.toHaveBeenCalled(); expect(rpc.bridge.prompt).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')!.value).toBe('');
  });
  it('dismisses Resume for command output but not startup notices, and restores it in a new conversation', async () => {
    const initial = snapshot(); initial.projection.entries = [];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    rpc.bridge.recent = vi.fn(async () => []);
    await mount();
    const history = () => container.querySelector('.native-history');
    const notify = { type: 'extension_ui_request', method: 'notify', notifyType: 'info' };
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { ...notify, message: 'Updates available' } },
    ] }));
    expect(history()).not.toBeNull();
    vi.mocked(rpc.bridge.command).mockImplementationOnce(async () => {
      rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
        { seq: 2, event: { ...notify, message: 'Intercom contact target: test', commandOutput: true } },
      ] });
    });
    await draft('/intercom-id'); await enter();
    expect(container.querySelector('[role="log"]')?.textContent).toContain('Intercom contact target: test');
    expect(history()).toBeNull();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 3, event: { type: 'conversation_reset' } }] }));
    expect(history()).not.toBeNull();
  });
  it('recalls resumed prompts and local commands in order without autocomplete or generated answers', async () => {
    const initial = snapshot();
    initial.projection.entries.push(
      { id: 'old', complete: true, message: { role: 'user', content: [{ type: 'text', text: 'first\nsecond' }] } },
      { id: 'hidden', complete: true, message: { role: 'user', display: false, content: 'hidden' } },
      { id: 'answers', complete: true, message: { role: 'user', content: 'WMUX answers abc\n{"answers":[]}' } },
    );
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    vi.mocked(rpc.bridge.commands).mockResolvedValue([{ name: 'compact', description: 'Compact', source: 'builtin' }]);
    await mount(); await draft('/compact'); await enter();
    await draft('latest'); await enter();
    const el = container.querySelector('textarea')!;
    await act(async () => el.focus());
    const arrow = async (key: string) => {
      await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
      return el.value;
    };
    await draft('/copy '); await enter();
    expect(await arrow('ArrowUp')).toBe('/copy ');
    expect(await arrow('ArrowUp')).toBe('latest');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_end', message: { role: 'user', content: 'latest' } } },
    ] }));
    expect(await arrow('ArrowUp')).toBe('/compact');
    expect(container.querySelector('.native-commands')).toBeNull();
    expect(await arrow('ArrowUp')).toBe('first\nsecond');
    expect(await arrow('ArrowUp')).toBe('first\nsecond');
    expect(await arrow('ArrowDown')).toBe('/compact');
    expect(await arrow('ArrowDown')).toBe('latest');
    expect(await arrow('ArrowDown')).toBe('/copy ');
    expect(await arrow('ArrowDown')).toBe('');
    expect(await arrow('ArrowUp')).toBe('/copy ');
    expect(await arrow('ArrowUp')).toBe('latest');
    expect(await arrow('ArrowUp')).toBe('/compact');
    expect(rpc.bridge.command).toHaveBeenCalledOnce();
    expect(rpc.bridge.prompt).toHaveBeenCalledOnce();
    await enter();
    expect(rpc.bridge.command).toHaveBeenCalledTimes(2);
    expect(await arrow('ArrowUp')).toBe('/compact');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 2, event: { type: 'conversation_reset' } }] }));
    expect(await arrow('ArrowUp')).toBe('');
  });
  it('keeps command recall across extension reload but not a branch switch', async () => {
    const initial = snapshot();
    initial.projection.entries.push({ id: 'previous', complete: true, message: { role: 'user', content: 'other branch' } });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount(); await draft('/session'); await enter();
    const reset = (seq: number, reload: boolean) => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq, event: { type: 'questions_reset', reload } },
    ] });
    vi.mocked(rpc.bridge.command).mockImplementationOnce(async () => { reset(1, true); });
    await draft('/reload'); await enter();
    const el = container.querySelector('textarea')!;
    for (const command of ['/reload', '/session']) {
      await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
      expect(el.value).toBe(command);
    }
    await act(async () => reset(2, false));
    expect(el.value).toBe('');
    const up = () => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
    await up();
    expect(el.value).toBe('');
    await draft('new branch'); await enter();
    await up(); await up();
    expect(el.value).toBe('new branch');
  });
  it('does not seed from retained rows on reattach and accepts verified replacement history', async () => {
    const initial = snapshot();
    initial.projection.entries.push({ id: 'old', complete: true, message: { role: 'user', content: 'old branch' } });
    const switched = applyPiNativeBatch(initial, { surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'questions_reset' } }, { seq: 2, event: { type: 'questions_reset', reload: true } },
    ] });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(switched);
    await mount();
    const el = container.querySelector('textarea')!;
    const up = () => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
    await up(); expect(el.value).toBe('');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 3, event: { type: 'conversation_reset', keepQuestions: true } },
      { seq: 4, event: { type: 'initial_history', messages: [{ role: 'user', content: 'replacement prompt' }] } },
    ] }));
    await up(); expect(el.value).toBe('replacement prompt');
  });
  it('recalls the original skill invocation rather than generated user instructions', async () => {
    const initial = snapshot();
    const skill = (name: string) => `<skill name="${name}" location="/skills/test.md">\nInstructions\n</skill>\n\nargs`;
    initial.projection.entries.push({ id: 'old', complete: true, message: { role: 'user', content: skill('previous') } });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial);
    await mount(); await draft('/skill:review args'); await enter();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_end', message: { role: 'user', content: skill('review') } } },
    ] }));
    const el = container.querySelector('textarea')!;
    for (const name of ['review', 'previous']) {
      await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
      expect(el.value).toBe(`/skill:${name} args`);
    }
  });
  it('shows automatic compaction on the divider until Pi resumes work or settles', async () => {
    await mount();
    const activity = () => container.querySelector('.native-agent__divider .native-agent__busy')?.textContent;
    let seq = 0;
    const emit = (type: string, reason?: string) => act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: ++seq, event: { type, reason } }] }));
    await emit('agent_start');
    await emit('compaction_start', 'overflow');
    expect(activity()).toBe('Auto-compacting');
    expect(button('Stop')).toBeDefined();
    await emit('compaction_end', 'overflow');
    expect(activity()).toBe('Working');
    await emit('compaction_start', 'threshold');
    expect(activity()).toBe('Auto-compacting');
    await emit('agent_settled');
    expect(activity()).toBeUndefined();
  });
  it('clears a running command immediately and restores its draft and height on failure', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(rpc.bridge.command).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const p = piPresentation('surf-pi');
    await mount(); await draft('previous'); await enter();
    p.editorHeight = 120;
    await draft('/compact keep decisions'); await enter();
    expect(container.querySelector('.native-agent__divider .native-agent__busy')?.textContent).toBe('Compacting');
    expect(container.textContent).not.toContain('Running /compact');
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(p.editorHeight).toBeUndefined();
    for (const key of ['ArrowUp', 'ArrowDown']) await act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    await act(async () => reject(Error('Compaction failed')));
    expect(container.querySelector('.native-agent__busy')).toBeNull();
    expect(container.textContent).toContain('Compaction failed');
    expect(container.querySelector('textarea')?.value).toBe('/compact keep decisions');
    expect(p.editorHeight).toBe(120);
  });
  it.each(['success', 'failure', 'erased'])('leaves a newer draft alone when a command settles (%s)', async result => {
    let finish!: () => void;
    vi.mocked(rpc.bridge.command).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => result === 'success' ? resolve() : reject(Error('Compaction failed'));
    }));
    await mount(); await draft('/compact'); await enter();
    await draft('Next message');
    if (result === 'erased') await draft('');
    await act(async () => finish());
    expect(container.querySelector('textarea')?.value).toBe(result === 'erased' ? '' : 'Next message');
    expect(container.textContent).not.toContain('Running /compact');
  });
  it.each(['handled', 'rejected'])('keeps the reply to a Pi command that changes branches before it is %s', async result => {
    let finish!: () => void;
    vi.mocked(rpc.bridge.command).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => result === 'handled' ? resolve() : reject(Error('Command rejected'));
    }));
    const current = snapshot();
    current.target = { host: 'darwin', cwd: '/fixture' };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(current);
    useStore.setState({ workspaces: [{ id: ws, title: 'Test', splitTree: { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [surface()] } }] });
    await mount(); await draft('/new'); await click('Send');
    const reset = { surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'conversation_reset' } }] };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(applyPiNativeBatch(current, reset));
    await act(async () => rpc.emit(reset));
    await act(async () => finish());
    expect(container.querySelector('textarea')?.value).toBe(result === 'handled' ? '' : '/new');
    if (result === 'handled') {
      expect(container.textContent).not.toContain('Command completed.');
      expect(container.querySelector('.native-history')).not.toBeNull();
    } else expect(container.textContent).toContain('Command rejected');
    expect(rpc.bridge.prompt).not.toHaveBeenCalled();
  });

  async function turnQueue() {
    const current = snapshot();
    Object.assign(current.projection, { busy: true, steerRun: 'run', steerByTurn: true });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(current);
    const send = rpc.bridge.steerTurn = vi.fn<NonNullable<PiNativeBridge['steerTurn']>>(async (_, _context, _token, message) => ({ written: !!message }));
    await mount();
    let seq = 0;
    const emit = (event: PiRecord) => act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: ++seq, event }] }));
    const turn = (token: string) => emit({ type: 'steer_boundary', token });
    return { send, turn, emit };
  }
  it('delivers ordinary steers at the next poll while a question remains open', async () => {
    const { send, turn, emit } = await turnQueue();
    await emit({ type: 'question_posted', question: { id: 'a', label: 'Question', prompt: 'Choose', options: [] } });
    const editor = container.querySelector<HTMLTextAreaElement>('.native-agent__composer textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, 'keep going');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await turn('next');
    expect(send.mock.calls[0][3]).toMatchObject({ text: 'keep going' });
    expect(container.querySelector('.native-questions')).not.toBeNull();
    expect(container.querySelector('.native-steers__items')).toBeNull();
  });
  it('hides pending counts but shows held status when a preview is double-clicked', async () => {
    const { send } = await turnQueue();
    const summary = () => container.querySelector('.native-steers > .native-steers__row')?.textContent;
    await draft('first'); await enter();
    expect(summary()).toBeUndefined();
    await draft('second'); await enter(); await draft('unfinished');
    expect(summary()).toBeUndefined();
    expect(container.querySelector('.native-steers__items')?.getAttribute('aria-label')).toBe('2 pending');
    const preview = container.querySelector<HTMLElement>('.native-steers__items .native-steers__row:last-child > span')!;
    expect(preview.hasAttribute('title')).toBe(false);
    await act(async () => preview.click());
    expect(container.querySelector('textarea')?.value).toBe('unfinished');
    await act(async () => preview.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(container.querySelector('textarea')?.value).toBe('second');
    expect(summary()).toBe('1 held');
    await draft('corrected'); await click('Save');
    expect(container.querySelector('textarea')?.value).toBe('unfinished');
    await click('Remove');
    expect(summary()).toBeUndefined();
    expect(container.querySelector('.native-steers__items')?.textContent).toBe('corrected');
    expect(send).not.toHaveBeenCalled();
  });
  it('keeps Pi messages editable through long tools and remounts until each steering poll', async () => {
    vi.useFakeTimers();
    try {
      const { send, turn } = await turnQueue();
      await draft('wrong'); await enter(); await draft('later'); await enter();
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      await act(async () => root.render(null)); await mount();
      expect(container.querySelector('.native-steers small')).toBeNull();
      const actions = container.querySelectorAll<HTMLButtonElement>('.native-steers__items .native-steers__row:first-child button');
      expect(Array.from(actions, button => [button.getAttribute('aria-label'), button.title])).toEqual([['Edit', 'Edit'], ['Remove', 'Remove']]);
      expect(rpc.bridge.steer).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
      await draft('unfinished'); await click('Edit'); await draft('corrected');
      await turn('editing');
      expect(send).toHaveBeenCalledExactlyOnceWith('surf-pi', { generation: 'g', conversation: 'g', turnId: 'run' }, 'editing');
      await click('Save'); await turn('ready');
      expect(send.mock.calls[1][3]).toMatchObject({ text: 'corrected', more: true });
      expect(container.querySelector('textarea')?.value).toBe('unfinished');
      expect(container.querySelector('.native-steers')?.textContent).toContain('later');
      await click('Remove'); await turn('empty');
      expect(send.mock.calls[2][3]).toBeUndefined();
      expect(container.querySelector('.native-steers')).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('finishes reading the original image across a same-turn remount', async () => {
    const { send, turn } = await turnQueue();
    const file = new File(['abc'], 'shot.png', { type: 'image/png' });
    let finish!: (data: ArrayBuffer) => void;
    vi.spyOn(file, 'arrayBuffer').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const state = piPresentation('surf-pi');
    state.screenshots = [{ file, offset: 0 }];
    await act(async () => state.steers!.add());
    await turn('read');
    const next = snapshot('surf-pi', 1);
    Object.assign(next.projection, { busy: true, steerRun: 'run', steerByTurn: true, steerBoundary: 'read' });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(next);
    await act(async () => root.render(null)); await mount();
    await act(async () => finish(new Uint8Array([1, 2, 3]).buffer));
    expect(send).toHaveBeenCalledExactlyOnceWith('surf-pi', expect.objectContaining({ turnId: 'run' }), 'read', expect.objectContaining({ images: [new Uint8Array([1, 2, 3])] }));
    expect(state.steers!.items).toHaveLength(0);
  });
  it('keeps a missed poll editable without pausing or skipping ahead', async () => {
    const { send, turn } = await turnQueue();
    await draft('first'); await enter(); await draft('second'); await enter();
    send.mockResolvedValueOnce({ written: false });
    await turn('missed');
    expect(button('Resume')).toBeUndefined();
    await click('Edit'); await draft('updated'); await click('Save');
    await turn('next');
    expect(send.mock.calls.map(call => call[3]?.text)).toEqual(['first', 'updated']);
  });
  it('uses each additional poll token once and never retries a lost reply', async () => {
    const { send, turn } = await turnQueue();
    await draft('first'); await enter(); await draft('second'); await enter();
    send.mockResolvedValueOnce({ written: true, next: 'more' }).mockRejectedValueOnce(Error('lost reply'));
    await turn('initial'); await turn('initial'); await turn('another');
    expect(send.mock.calls.map(([, , token, item]) => [token, item?.text])).toEqual([['initial', 'first'], ['more', 'second'], ['another', undefined]]);
    expect(container.textContent).toContain('Delivery unconfirmed');
    expect(button('Resume')).toBeUndefined();
  });
  it.each([false, true])('preserves a draft still being edited when Pi settles (aborted: %s)', async aborted => {
    vi.useFakeTimers();
    try {
      const { emit } = await turnQueue();
      await draft('draft'); await enter(); await click('Edit'); await draft('updated');
      await emit({ type: 'agent_settled', aborted }); await click('Save');
      await act(async () => vi.advanceTimersByTimeAsync(1));
      if (aborted) {
        expect(rpc.bridge.steer).not.toHaveBeenCalled(); expect(button('Resume')).toBeDefined();
      } else expect(rpc.bridge.steer).toHaveBeenCalledExactlyOnceWith('surf-pi', { generation: 'g', conversation: 'g', turnId: undefined }, 'updated', undefined);
    } finally { vi.useRealTimers(); }
  });
  it('falls back to timed steering without a Pi turn hook, including across a remount', async () => {
    vi.useFakeTimers();
    try {
      const current = snapshot(); current.projection.busy = true; current.projection.steerRun = 'run';
      vi.mocked(rpc.bridge.attach).mockResolvedValue(current);
      piPresentation('surf-pi').editorHeight = 120;
      await mount(); await draft('steer'); await enter();
      expect(piPresentation('surf-pi').editorHeight).toBeUndefined();
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      await act(async () => root.render(null)); await mount();
      await act(async () => vi.advanceTimersByTimeAsync(2999));
      expect(rpc.bridge.steer).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(rpc.bridge.steer).toHaveBeenCalledExactlyOnceWith('surf-pi', { generation: 'g', conversation: 'g', turnId: 'run' }, 'steer', undefined);
    } finally { vi.useRealTimers(); }
  });
  it('keeps handed-off steers visible but read-only until Pi drains its queue', async () => {
    vi.useFakeTimers();
    try {
      await mount();
      const text = 'check the ribbon [Image #1]';
      const log = container.querySelector('.native-agent__log')!;
      const queued = () => container.querySelector('.native-steers');
      await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
        { seq: 1, event: { type: 'agent_start' } },
        { seq: 2, event: { type: 'tool_execution_start', toolCallId: 'long', toolName: 'bash', args: { command: 'render' } } },
      ] }));
      expect(container.querySelector('.native-agent__composer .native-agent__busy')?.textContent).toBe('Working');
      await draft(text); await enter();
      expect(queued()?.querySelector('button')).toBeTruthy();
      vi.mocked(rpc.bridge.steer).mockImplementationOnce(async () => {
        rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
          { seq: 3, event: { type: 'queue_update', steering: [text], followUp: [] } },
        ] });
        return { written: true, started: false };
      });
      await act(async () => vi.advanceTimersByTimeAsync(180_000));
      expect(queued()?.textContent).toBe(text);
      expect(queued()?.querySelector('button')).toBeNull();
      expect(log.textContent).not.toContain(text);
      await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
        { seq: 4, event: { type: 'tool_execution_end', toolCallId: 'long', toolName: 'bash', result: { content: [] }, isError: false } },
        { seq: 5, event: { type: 'queue_update', steering: [], followUp: [] } },
        { seq: 6, event: { type: 'message_start', message: { role: 'user', content: text } } },
      ] }));
      expect(queued()).toBeNull();
      expect(log.textContent).toContain(text);
      expect(rpc.bridge.steer).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('shows readable queued answers, never the envelope or partial JSON', async () => {
    await mount();
    const answer = `WMUX answers context\n${JSON.stringify({ answers: [{ question: 'Where?', customText: 'Here' }] })}`;
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'queue_update', steering: [answer, `WMUX answers context\n${'x'.repeat(5000)}`], followUp: [] } },
    ] }));
    const previews = Array.from(container.querySelectorAll<HTMLElement>('.native-steers__items span'));
    expect(previews.map(el => el.textContent)).toEqual(['Answers\n\nWhere?\nHere', 'Answers']);
    expect(previews.some(el => el.hasAttribute('title'))).toBe(false);
    expect(container.textContent).not.toContain('WMUX answers');
  });
  it('waits out manual compaction and never treats a confirmed rejection as a lost reply', async () => {
    vi.useFakeTimers();
    try {
      await mount();
      const emit = (seq: number, type: string) => act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq, event: { type, reason: 'manual' } }] }));
      await emit(1, 'compaction_start');
      expect(container.querySelector('.native-agent__busy')?.textContent).toBe('Compacting');
      await draft('next step'); await enter();
      await act(async () => vi.advanceTimersByTimeAsync(5100));
      expect(rpc.bridge.steer).not.toHaveBeenCalled();
      vi.mocked(rpc.bridge.steer).mockResolvedValueOnce({ written: true, rejected: true, error: 'Rejected' });
      await emit(2, 'compaction_end'); await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(rpc.bridge.steer).toHaveBeenCalledOnce(); expect(button('Resume')).toBeDefined();
      await click('Edit'); expect(container.querySelector('textarea')?.value).toBe('next step');
    } finally { vi.useRealTimers(); }
  });
  it('handles prompt acceptance/rejection without losing draft, aborts not stops, selects models', async () => {
    await mount(); await draft('steer'); await click('Send');
    expect(rpc.bridge.prompt).toHaveBeenCalledWith('surf-pi', 'steer');
    expect(container.querySelector('textarea')?.value).toBe('');
    vi.mocked(rpc.bridge.prompt).mockRejectedValueOnce(Error('rejected')); await draft('keep'); await click('Send');
    expect(container.querySelector('textarea')?.value).toBe('keep'); expect(container.textContent).toContain('rejected');
    vi.mocked(rpc.bridge.prompt).mockResolvedValueOnce('handled'); await click('Send');
    expect(container.querySelector('textarea')?.value).toBe(''); expect(container.textContent).not.toContain('rejected');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'agent_start' } }] }));
    await click('Stop'); expect(rpc.bridge.abort).toHaveBeenCalledWith('surf-pi'); expect(rpc.bridge.stop).not.toHaveBeenCalled();
    await click('Models');
    await chooseModel();
    expect(rpc.bridge.setModel).toHaveBeenCalledWith('surf-pi', 'provider', 'model', expect.objectContaining({ generation: 'g', conversation: 'g' }));
    expect(document.activeElement).toBe(button('Select model'));
  });
  it('keeps a late catalog from replacing the picker of a new Pi conversation', async () => {
    let resolve!: (models: Awaited<ReturnType<PiNativeBridge['models']>>) => void;
    vi.mocked(rpc.bridge.models).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await mount(); await click('Models');
    expect(button('Select model').disabled).toBe(true);
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe('Loading…');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'conversation_reset' } }] }));
    expect(document.querySelector('.native-models')).toBeNull();
    await click('Models');
    await act(async () => resolve([{ id: 'stale-model', provider: 'stale-provider' }]));
    expect(document.querySelector('.native-models')?.textContent).not.toContain('stale-provider');
    await chooseModel();
    expect(rpc.bridge.setModel).toHaveBeenCalledWith('surf-pi', 'provider', 'model', expect.objectContaining({ generation: 'g', conversation: 'g:1' }));
  });
  it('retains model-action errors across unrelated streamed output', async () => {
    await mount(); await click('Models');
    vi.mocked(rpc.bridge.setModel).mockRejectedValueOnce(Error('Model selection failed'));
    await chooseModel();
    expect(container.textContent).toContain('Model selection failed');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_start', message: { role: 'assistant', content: [] } } },
      { seq: 2, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Unrelated output' } } },
    ] }));
    expect(container.textContent).toContain('Unrelated output'); expect(container.textContent).toContain('Model selection failed');
    await draft('continue'); await enter(); expect(container.textContent).toContain('Model selection failed');
    piPresentation('surf-pi').startRevision = (piPresentation('surf-pi').startRevision ?? 0) + 1;
    await mount(); expect(container.textContent).not.toContain('Model selection failed');
  });
  it('shows the original command on the single restored result card', async () => {
    await mount();
    const messages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'shell', name: 'bash', arguments: { command: 'git status' } }] },
      { role: 'toolResult', toolCallId: 'shell', toolName: 'bash', content: [{ type: 'text', text: 'clean' }] },
    ];
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'initial_history', messages } }] }));
    expect(container.querySelectorAll('.native-agent__tool')).toHaveLength(1);
    expect(container.querySelector('.native-agent__tool summary')?.textContent).toContain('git status');
  });
  it('keeps collapsed thinking in source order without splitting adjacent Markdown or copying reasoning', async () => {
    const initial = snapshot();
    initial.projection.entries[0].message.content = [
      { type: 'thinking', thinking: '**first thought**' },
      { type: 'text', text: '```ts' }, { type: 'text', text: 'const x = 1;\n```' },
      { type: 'thinking', thinking: 'second thought' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'text', text: '**Conclusion**' },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(initial);
    await mount();
    const entry = container.querySelector('[data-entry="m"]')!;
    expect([...entry.children].map(node => node.tagName)).toEqual(['DETAILS', 'DIV', 'DETAILS', 'BUTTON', 'DIV']);
    expect(entry.querySelector('details[open]')).toBeNull();
    expect(entry.children[1].querySelector('code')?.textContent?.trim()).toBe('const x = 1;');
    expect(entry.children[3].querySelector('img')).not.toBeNull();
    expect(entry.children[4].querySelector('strong')?.textContent).toBe('Conclusion');
    const thinking = entry.querySelector('details')!;
    const summary = thinking.querySelector('summary')!;
    expect(summary.textContent).toBe('Thinking…');
    expect(thinking.querySelector('.native-agent__markdown')).toBeNull();
    await act(async () => { summary.click(); thinking.dispatchEvent(new Event('toggle')); });
    expect(summary.textContent?.trim()).toBe('first thought');
    expect(summary.querySelector('strong')?.textContent).toBe('first thought');
    await act(async () => { summary.querySelector('strong')!.click(); thinking.dispatchEvent(new Event('toggle')); });
    expect(thinking.open).toBe(false);
    expect(summary.textContent).toBe('Thinking…');
    await click('Copy Markdown');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('```ts\nconst x = 1;\n```\n**Conclusion**');
  });
  it('keeps the same thinking disclosure when streamed text arrives before and after it', async () => {
    await mount();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_start', message: { role: 'assistant', content: [] } } },
      { seq: 2, event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 1, delta: 'thought' } } },
    ] }));
    const disclosure = container.querySelector('details')!;
    await act(async () => {
      disclosure.open = true;
      disclosure.dispatchEvent(new Event('toggle'));
    });
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 3, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Before' } } },
      { seq: 4, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 2, delta: 'After' } } },
    ] }));
    expect(container.querySelector('details[open]')).toBe(disclosure);
    expect(disclosure.previousElementSibling?.textContent?.trim()).toBe('Before');
    expect(disclosure.nextElementSibling?.textContent?.trim()).toBe('After');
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
    for (let i = 0; i < events.length; i++) {
      await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: i + 1, event: events[i] }] }));
      expect(container.querySelectorAll('.native-agent__tool')).toHaveLength(1);
      expect(container.querySelector('.native-agent__thinking')?.closest('[data-tool]')).toBeNull();
      const tinted = container.querySelector<HTMLElement>('[data-tool]')!;
      expect(tinted.tagName).toBe(i === 0 ? 'DETAILS' : 'ARTICLE');
      expect(tinted.dataset.tool).toBe(i < 3 ? 'pending' : 'success');
    }
    expect(container.querySelectorAll('[data-entry="tool:call"]')).toHaveLength(1);
    expect(container.querySelector('[data-entry="tool:call"]')?.textContent).toContain('complete');
    expect(container.querySelector('details')?.open).toBe(false);
    expect(container.textContent).toContain('file.ts');
    expect(container.querySelectorAll('.native-agent__tool')).toHaveLength(1);
  });
  it('does not pull a near-bottom scroll back to the end when new output arrives', async () => {
    await mount();
    const el = container.querySelector<HTMLElement>('.native-agent__log')!;
    Object.defineProperties(el, { clientHeight: { value: 300 }, scrollHeight: { value: 2000 } });
    const scroll = (top: number) => act(async () => { el.scrollTop = top; el.dispatchEvent(new Event('scroll')); });
    await scroll(1690);
    expect(piPresentation('surf-pi').follow).toBe(false);
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_start', message: { role: 'assistant', content: 'More output' } } },
    ] }));
    expect(el.scrollTop).toBe(1690);
    await scroll(1699.5);
    expect(piPresentation('surf-pi').follow).toBe(true);
    expect(button('Jump to latest')).toBeUndefined();
  });
  it('unfollows on upward scroll, ignores hidden measurements and jumps to latest', async () => {
    await mount();
    const el = container.querySelector('.native-agent__log') as HTMLElement;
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
    expect(piPresentation('surf-pi').promptPending).toBe(false);
  });
  it('keeps unused recreated surfaces inactive and uses an explicit start', async () => {
    useStore.getState().updateSplitTree(ws, { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [surface()] });
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce(undefined);
    await mount(); expect(rpc.bridge.start).not.toHaveBeenCalled();
    await click('Start Native Pi'); expect(rpc.bridge.start).toHaveBeenCalledWith('surf-pi', { host: 'context', shell: undefined }, {});
  });
  it('shows a startup failure once without Electron transport details', async () => {
    piPresentation('surf-pi').startError = "Error: Error invoking remote method 'pi-native:start': Error: Missing session";
    vi.mocked(rpc.bridge.attach).mockResolvedValueOnce({ ...snapshot(), phase: 'failed', error: 'Error: Missing session' });
    await mount();
    expect(container.textContent?.match(/Missing session/g)).toHaveLength(1);
    expect(container.textContent).not.toContain('remote method');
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
    expect(container.textContent).toContain('Synthetic startup error'); expect(button('Retry')).toBeTruthy(); expect(button('Start new session')).toBeTruthy();
    vi.mocked(rpc.bridge.start).mockResolvedValue(snapshot()); vi.mocked(rpc.bridge.attach).mockResolvedValue(snapshot());
    await click('Start new session'); expect(container.textContent).not.toContain('Synthetic startup error'); expect(piPresentation('surf-pi').draft).toBe('');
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
    expect(piPresentation('surf-pi').promptPending).toBe(true);
    await click('Send');
    await act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(rpc.bridge.prompt).toHaveBeenCalledTimes(1);
    if (outcome === 'edited') await draft('new edit');
    await act(async () => { if (outcome === 'rejection') reject(Error('provider rejected')); else resolve('started'); });
    expect(container.querySelector('textarea')?.value).toBe(outcome === 'success' ? '' : outcome === 'edited' ? 'new edit' : 'pending draft');
    if (outcome === 'rejection') expect(container.textContent).toContain('provider rejected');
    else expect(container.querySelector('.native-agent__notice')).toBeNull();
    expect(piPresentation('surf-pi').promptPending).toBe(false);
    if (outcome !== 'success') expect(piPresentation('surf-pi').draft).not.toBe('');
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
    const failed = snapshot(); failed.projection.busy = true;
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
    image.projection.busy = true;
    image.projection.entries[0].message = { role: 'toolResult', toolName: 'read', content: [{ type: 'image', mimeType: 'image/png', data }] };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(image);
    const show = vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    const close = vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; });
    await mount();
    const preview = () => container.querySelector<HTMLImageElement>('.native-agent__entry img')!;
    expect(container.querySelector('.native-agent__tool[open]')).toBeNull();
    expect(preview().closest('details')).toBeNull();
    await act(async () => preview().click());
    expect(show).toHaveBeenCalledOnce();
    expect(container.querySelector('dialog img')?.getAttribute('src')).toBe(`data:image/png;base64,${data}`);
    await act(async () => container.querySelector('dialog button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(rpc.bridge.abort).not.toHaveBeenCalled();
    await act(async () => container.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(container.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(preview().closest('button'));
    await act(async () => preview().click());
    await act(async () => container.querySelector('dialog img')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('dialog')).not.toBeNull();
    const dialog = container.querySelector('dialog')!;
    expect(dialog.getAttribute('closedby')).toBe('any');
    await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(container.querySelector('dialog')).toBeNull();
    await act(async () => preview().click());
    await act(async () => root.render(React.createElement(PiNativePane, { surface: surface(), bridge: rpc.bridge, visible: false })));
    expect(container.querySelector('dialog')).toBeNull();
    await mount();
    expect(container.querySelector('dialog')).toBeNull();
    await act(async () => preview().click());
    await act(async () => root.render(null));
    expect(close).toHaveBeenCalledTimes(4);
    show.mockRestore(); close.mockRestore();
  });
  function Palette({ focusedPaneId }: { focusedPaneId: PaneId }) {
    const handlers = useKeyboardShortcuts(focusedPaneId);
    return React.createElement(CommandPalette, { focusedPaneId, onClose: vi.fn(), handlers });
  }
  it('opens Native Pi once from a user binding, never from a held key or by default', async () => {
    const original = useStore.getState().shortcuts;
    expect(original.newNativePi.key).toBe('');
    try {
      useStore.setState({ shortcuts: { ...original, newNativePi: { key: 'F9' } } });
      await act(async () => root.render(React.createElement(Palette, { focusedPaneId: pane })));
      const item = [...container.querySelectorAll('.command-palette__item')].find(row => row.textContent?.includes('New Native Pi'));
      expect(item?.querySelector('.command-palette__item-shortcut')?.textContent).toBe('F9');
      for (const repeat of [false, true]) {
        await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F9', repeat, bubbles: true })); });
      }
      expect(rpc.bridge.start).toHaveBeenCalledTimes(1);
    } finally { await act(async () => { useStore.setState({ shortcuts: original }); }); }
  });
  it('opens from the focused right WSL pane and falls back when locked or invalid', async () => {
    const right = 'pane-right' as PaneId;
    useStore.getState().updateSplitTree(ws, { type: 'branch', direction: 'horizontal', ratio: .5, children: [
      { type: 'leaf', paneId: pane, activeSurfaceIndex: 0, surfaces: [{ id: 'left-terminal' as SurfaceId, type: 'terminal', shell: 'pwsh.exe', currentCwd: 'C:/left-project' }] },
      { type: 'leaf', paneId: right, activeSurfaceIndex: 0, surfaces: [{ id: 'right-terminal' as SurfaceId, type: 'terminal', shell: 'wsl.exe -d Ubuntu', currentCwd: '/right-project' }] },
    ] });
    const palette = async (focusedPaneId: PaneId) => {
      await act(async () => root.render(React.createElement(Palette, { focusedPaneId })));
      const item = Array.from(container.querySelectorAll('[role="option"],button, .command-palette__item')).find(el => el.textContent?.includes('New Native Pi')) as HTMLElement;
      expect(item).toBeTruthy();
      await act(async () => item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    };
    await palette(right);
    expect(rpc.bridge.start).toHaveBeenLastCalledWith(expect.any(String), { host: 'context', shell: 'wsl.exe -d Ubuntu', cwd: '/right-project', originSurfaceId: 'right-terminal' }, {});
    await act(async () => { useStore.getState().setPaneLocked(ws, right, true); });
    await palette(right);
    expect(rpc.bridge.start).toHaveBeenLastCalledWith(expect.any(String), { host: 'context', shell: 'pwsh.exe', cwd: 'C:/left-project', originSurfaceId: 'left-terminal' }, {});
    await palette('missing' as PaneId);
    expect(rpc.bridge.start).toHaveBeenCalledTimes(3);
  });
  it('keeps the transcript quiet without dropping failures, images or custom bodies', async () => {
    const quiet = snapshot(); quiet.projection.busy = false;
    quiet.projection.entries = [
      { id: 'system', complete: true, message: { role: 'system', content: 'internal patch' } },
      { id: 'hidden', complete: true, message: { role: 'custom', display: false, content: 'hidden' } },
      { id: 'empty', complete: true, message: { role: 'assistant', content: [] } },
      { id: 'empty-thought', complete: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] } },
      { id: 'custom', complete: true, message: { role: 'custom', display: true, content: 'Extension body' } },
      { id: 'abort', complete: true, message: { role: 'assistant', content: [], stopReason: 'aborted' } },
      { id: 'image', complete: true, message: { role: 'assistant', content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] } },
      { id: 'thought', complete: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'reason' }] } },
    ];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(quiet); await mount();
    expect(container.querySelectorAll('[data-entry]')).toHaveLength(4);
    expect(container.querySelector('header')).toBeNull();
    expect(button('Send')).toBeUndefined(); expect(button('Stop')).toBeUndefined(); expect(button('Copy Markdown')).toBeUndefined();
    expect(container.textContent).not.toContain('Send a prompt'); expect(container.querySelector('textarea')?.placeholder).toBe('');
    expect(container.textContent).toContain('Aborted'); expect(container.textContent).toContain('Extension body'); expect(container.querySelector('img')).not.toBeNull();
  });
  it('uses only supported thinking levels and waits for main state including clamps and errors', async () => {
    const initial = snapshot(); initial.projection.thinkingLevel = 'high'; initial.projection.thinkingLevels = ['off', 'high', 'max'];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount(); await draft('retained');
    const control = () => container.querySelector<HTMLButtonElement>('[aria-label="Select thinking level"]')!;
    await act(async () => control().click());
    expect(Array.from(document.querySelectorAll('[role="option"]')).map(el => el.textContent)).toEqual(['max', 'high', 'off']);
    let resolve!: () => void; vi.mocked(rpc.bridge.setThinking).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await act(async () => button('max').click()); expect(rpc.bridge.setThinking).toHaveBeenCalledWith('surf-pi', 'max', expect.objectContaining({ generation: 'g', conversation: 'g' }));
    expect(document.activeElement).toBe(control());
    expect(control().disabled).toBe(true); expect(container.querySelector<HTMLButtonElement>('[aria-label="Select model"]')!.disabled).toBe(true);
    await act(async () => resolve()); expect(control().textContent).toContain('high');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'thinking_level_changed', level: 'off' } }] }));
    expect(control().textContent).toContain('off');
    vi.mocked(rpc.bridge.setThinking).mockRejectedValueOnce(Error('Thinking failed'));
    await act(async () => control().click()); await act(async () => button('max').click());
    expect(container.textContent).toContain('Thinking failed'); expect(container.querySelector('textarea')?.value).toBe('retained');
  });
  it('renders keyed extension text safely and only known numeric stats', async () => {
    const initial = snapshot(); initial.projection.statuses = [{ key: 'quota', text: '\u001b[31m<b>26%</b>\u001b[0m\n' }];
    initial.projection.stats = { contextUsage: { tokens: null, contextWindow: 100000, percent: null } };
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    const footer = container.querySelector('footer')!;
    expect(footer.textContent).toContain('<b>26%</b>'); expect(footer.querySelector('b')).toBeNull(); expect(footer.textContent).not.toContain('$'); expect(footer.textContent).not.toContain('tokens');
    expect(footer.querySelector('[aria-label="quota: <b>26%</b>"]')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Select thinking level"]')!.disabled).toBe(true);
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'session_details', model: { provider: 'fixture', id: 'model' }, stats: { cost: 1.25, contextUsage: { tokens: 143000, contextWindow: 272000, percent: 52.5 } } } }] }));
    expect(footer.textContent).toContain('143k'); expect(footer.querySelector('[aria-label="143,000 tokens"]')).not.toBeNull(); expect(footer.textContent).toContain('(52.5%)'); expect(footer.textContent).toContain('$1.250');
    const meter = footer.querySelector<HTMLElement>('[aria-label="Context usage 52.5%"]')!;
    expect(meter.firstElementChild?.getAttribute('style')).toContain('52.5%');
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 2, event: { type: 'session_details', model: { provider: 'fixture', id: 'model' }, stats: { contextUsage: { tokens: null, contextWindow: 100, percent: 125 } } } }] }));
    expect(footer.querySelector('[aria-label="Context usage 125%"]')?.firstElementChild?.getAttribute('style')).toContain('100%'); expect(footer.textContent).toContain('(125.0%)');
  });
  it('does not re-render history for unchanged execution IDs on streaming or status updates', async () => {
    const initial = snapshot(); initial.projection.busy = true; const read = vi.fn(() => 'Stable history');
    Object.defineProperty(initial.projection.entries[0].message, 'content', { enumerable: true, get: read });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount(); read.mockClear();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [
      { seq: 1, event: { type: 'message_start', message: { role: 'assistant', content: [] } } },
      { seq: 2, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Streaming' } } },
      { seq: 3, event: { type: 'extension_ui_request', method: 'setStatus', statusKey: 'key', statusText: 'status' } },
    ] }));
    await draft('local draft'); expect(read).not.toHaveBeenCalled(); expect(container.textContent).toContain('Streaming');
  });
  it('shows the first tool error line while collapsed and retains full expanded output', async () => {
    const initial = snapshot(); initial.projection.entries.push({ id: 'tool:error', complete: true, message: { role: 'toolResult', toolCallId: 'error', toolName: 'bash', isError: true, args: { command: 'check' }, content: '\nExpected a saved pane to resume.\nFull diagnostic output.' } });
    vi.mocked(rpc.bridge.attach).mockResolvedValue(initial); await mount();
    const tool = container.querySelector<HTMLDetailsElement>('[data-entry="tool:error"] details')!;
    expect(tool.querySelector('summary [title]')).toBeNull();
    expect(tool.open).toBe(false); expect(tool.querySelector('summary')?.textContent).toContain('Expected a saved pane to resume.'); expect(tool.querySelector('summary')?.textContent).not.toContain('Full diagnostic');
    await act(async () => { tool.open = true; tool.dispatchEvent(new Event('toggle')); });
    expect(tool.textContent).toContain('Full diagnostic output.');
  });
  it('repositions growing and shrinking popups without resetting input focus or selection', async () => {
    let height = 80; let onResize = () => {}; const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { onResize = callback; } observe = vi.fn(); disconnect = disconnect; });
    const original = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      return this.classList.contains('native-agent__popup') ? { x: 0, y: 0, left: 0, right: 240, top: 0, bottom: height, width: 240, height, toJSON: () => ({}) } : original.call(this);
    });
    const owner = document.createElement('button'); document.body.append(owner);
    try {
      await act(async () => root.render(React.createElement(NativePopup, { anchor: { owner, x: 500, y: 600 }, above: true, close: vi.fn(), label: 'Geometry', children: React.createElement('input', { defaultValue: 'abcdef' }) })));
      const popup = document.querySelector<HTMLElement>('.native-agent__popup')!; const input = popup.querySelector('input')!;
      expect(popup.style.top).toBe('520px'); expect(document.activeElement).toBe(input);
      input.setSelectionRange(2, 4); const focus = vi.spyOn(input, 'focus');
      height = 500; await act(async () => onResize()); expect(popup.style.top).toBe('100px');
      height = 40; await act(async () => onResize()); expect(popup.style.top).toBe('560px');
      expect(focus).not.toHaveBeenCalled(); expect(document.activeElement).toBe(input); expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
      await act(async () => root.render(null)); expect(disconnect).toHaveBeenCalledOnce();
    } finally { geometry.mockRestore(); vi.unstubAllGlobals(); owner.remove(); }
  });
  it('ignores sibling and foreign-pane scrolling but closes when the anchor ancestor or viewport scrolls', async () => {
    await act(async () => root.render(React.createElement(React.Fragment, null, ...['surf-pi', 'surf-other'].map(id => React.createElement(PiNativePane, { key: id, surface: surface(id), bridge: rpc.bridge })))));
    const logs = container.querySelectorAll('.native-agent__log');
    await click('Models'); const search = document.querySelector<HTMLInputElement>('[aria-label="Filter models"]')!;
    await act(async () => { logs[1].dispatchEvent(new Event('scroll')); logs[0].dispatchEvent(new Event('scroll')); });
    expect(document.querySelector('[aria-label="Filter models"]')).toBe(search);
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    const entry = logs[0].querySelector<HTMLElement>('[data-entry]')!;
    await act(async () => entry.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true })));
    await act(async () => logs[1].dispatchEvent(new Event('scroll'))); expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => logs[0].dispatchEvent(new Event('scroll'))); expect(document.querySelector('[role="menu"]')).toBeNull();
    await click('Models'); await act(async () => window.dispatchEvent(new Event('scroll'))); expect(document.querySelector('[aria-label="Filter models"]')).toBeNull();
    killSurfacePty(surface('surf-other'));
  });
  it('closes a model picker when the same Pi process replaces its conversation', async () => {
    await mount(); await click('Models'); await expandProvider();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'conversation_reset' } }] }));
    expect(document.querySelector('.native-models')).toBeNull();
    expect(rpc.bridge.setModel).not.toHaveBeenCalled();
  });
  it('allows startup extension dialogs without enabling the composer or picker', async () => {
    const starting = snapshot(); starting.phase = 'starting';
    starting.projection.dialogs = [{ type: 'extension_ui_request', id: 'confirm-model', method: 'confirm', title: 'Switch model?' }];
    vi.mocked(rpc.bridge.attach).mockResolvedValue(starting);
    await mount(); expect(container.querySelector<HTMLButtonElement>('[aria-label="Select model"]')!.disabled).toBe(true);
    await click('Cancel');
    expect(rpc.bridge.dialog).toHaveBeenCalledWith('surf-pi', 'g', 'confirm-model', { cancelled: true });
    expect(rpc.bridge.prompt).not.toHaveBeenCalled();
  });
  it('clears cached models when a new generation cannot load its own list', async () => {
    await mount(); await click('Models'); await expandProvider();
    expect(document.querySelector('.native-models__select')?.getAttribute('title')).toBe('provider · model');
    vi.mocked(rpc.bridge.attach).mockResolvedValue({ ...snapshot(), generation: 'new' });
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'new', events: [{ seq: 1, event: { type: 'agent_settled' } }] }));
    vi.mocked(rpc.bridge.models).mockRejectedValueOnce(Error('Current model list unavailable'));
    await click('Models'); expect(document.querySelector('[data-model-item]')).toBeNull();
    expect(container.textContent).toContain('Current model list unavailable'); expect(document.querySelector('.native-agent__popup')?.textContent).toContain('No models available');
  });
  it('does not replace a new-generation model list with a delayed old-generation reply', async () => {
    let resolveOld!: (models: Awaited<ReturnType<PiNativeBridge['models']>>) => void;
    vi.mocked(rpc.bridge.models).mockImplementationOnce(() => new Promise(r => { resolveOld = r; })).mockResolvedValueOnce([{ provider: 'new', id: 'current' }]);
    await mount(); await click('Models');
    vi.mocked(rpc.bridge.attach).mockResolvedValue({ ...snapshot(), generation: 'new' });
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'new', events: [{ seq: 1, event: { type: 'agent_settled' } }] }));
    await click('Models'); await expandProvider();
    expect(document.querySelector('.native-models__select')?.getAttribute('title')).toBe('new · current');
    await act(async () => resolveOld([{ provider: 'old', id: 'stale' }]));
    expect(document.querySelector('.native-models__select')?.getAttribute('title')).toBe('new · current');
  });
  it('filters model provider, name and ID without stealing focus on list updates', async () => {
    let resolve!: (models: Awaited<ReturnType<PiNativeBridge['models']>>) => void;
    vi.mocked(rpc.bridge.models).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await mount(); await click('Models');
    const search = document.querySelector<HTMLInputElement>('[aria-label="Filter models"]')!;
    expect(document.activeElement).toBe(search); const focus = vi.spyOn(search, 'focus');
    await act(async () => resolve([{ provider: 'alpha', id: 'one', name: 'First' }, { provider: 'beta', id: 'two', name: 'Second' }]));
    for (const filter of ['BETA', 'Second', 'two']) {
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, filter); search.dispatchEvent(new Event('input', { bubbles: true })); });
      expect(Array.from(document.querySelectorAll('.native-models__select .native-models__name')).map(el => el.textContent)).toEqual(['Second']);
    }
    expect(focus).not.toHaveBeenCalled(); expect(document.activeElement).toBe(search);
    for (const key of ['Home', 'End']) { const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); await act(async () => search.dispatchEvent(event)); expect(event.defaultPrevented).toBe(false); }
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    const option = document.querySelector<HTMLButtonElement>('.native-models__select')!; expect(document.activeElement).toBe(option);
    await act(async () => option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.querySelector('[aria-label="Filter models"]')).toBeNull(); expect(document.activeElement).toBe(container.querySelector('[aria-label="Select model"]'));
  });
  it('keeps a focused unsent draft when a question arrives', async () => {
    await mount(); await draft('unfinished draft'); const textarea = container.querySelector('textarea')!; textarea.focus();
    await act(async () => rpc.emit({ surfaceId: 'surf-pi', generation: 'g', events: [{ seq: 1, event: { type: 'extension_ui_request', id: 'later', method: 'input', title: 'Question' } }] }));
    expect(document.activeElement).toBe(textarea); expect(textarea.value).toBe('unfinished draft');
    await click('Cancel'); expect(rpc.bridge.dialog).toHaveBeenCalledWith('surf-pi', 'g', 'later', { cancelled: true }); expect(textarea.value).toBe('unfinished draft');
  });
  it('captures selection before a keyboard menu and returns focus on Escape', async () => {
    await mount(); const entry = container.querySelector<HTMLElement>('[data-entry]')!;
    const range = document.createRange(); range.selectNodeContents(entry.querySelector('strong')!); window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    await act(async () => entry.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })));
    expect(entry.dataset.menuOpen).toBe('true');
    window.getSelection()!.removeAllRanges();
    await act(async () => button('Copy selection').click()); expect(navigator.clipboard.writeText).toHaveBeenCalledWith('original'); expect(document.activeElement).toBe(entry);
    await act(async () => entry.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true })));
    await act(async () => button('Copy Markdown').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(button('Copy text'));
    await act(async () => button('Copy text').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.querySelector('[role="menu"]')).toBeNull(); expect(document.activeElement).toBe(entry);
    expect(entry.hasAttribute('data-menu-open')).toBe(false);
  });
  it('fits one to ten lines automatically, still respecting the available pane height', async () => {
    await mount();
    const pane = container.querySelector('.native-agent')!;
    const editor = container.querySelector('textarea')!;
    const height = () => editor.parentElement!.style.height;
    expect(height()).toBe('40px');
    Object.defineProperty(editor, 'scrollHeight', { configurable: true, value: 80 });
    await draft('wrapped text'); expect(height()).toBe('81px');
    Object.defineProperty(editor, 'scrollHeight', { configurable: true, value: 500 });
    await draft('many lines'); expect(height()).toBe('227px');
    Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 300 });
    await draft('even more lines'); expect(height()).toBe('120px');
    Object.defineProperty(editor, 'scrollHeight', { configurable: true, value: 39 });
    await draft(''); expect(height()).toBe('40px');
  });
  it('ignores small resize movements and restores auto-fit at the minimum or after a successful send', async () => {
    await mount();
    const grip = container.querySelector<HTMLElement>('.native-agent__grip')!;
    const editor = container.querySelector('textarea')!;
    const height = () => editor.parentElement!.style.height;
    Object.defineProperty(editor, 'scrollHeight', { get: () => editor.value ? 80 : 39 });
    grip.setPointerCapture = vi.fn();
    const drag = (dy: number) => act(async () => {
      grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientY: 100 }));
      grip.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientY: 100 + dy, clientX: 10 }));
      grip.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await drag(-1); await draft('one\ntwo\nthree');
    expect(height()).toBe('81px');
    await drag(-20); expect(height()).toBe('101px');
    await drag(80); expect(height()).toBe('81px');
    await drag(-20);
    vi.mocked(rpc.bridge.prompt).mockRejectedValueOnce(Error('Not sent'));
    await enter(); expect(height()).toBe('101px');
    await enter(); expect(height()).toBe('40px');
    await draft('next\ndraft'); expect(height()).toBe('81px');
  });
  it('retains a manual height on remount and refits the existing draft on reset', async () => {
    await mount(); const grip = () => container.querySelector<HTMLElement>('[aria-label="Resize editor upward"]')!;
    const initial = Number(grip().getAttribute('aria-valuemin'));
    await act(async () => grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
    expect(piPresentation('surf-pi').editorHeight).toBe(initial + 20);
    await act(async () => root.render(null)); await mount();
    Object.defineProperty(container.querySelector('textarea')!, 'scrollHeight', { configurable: true, value: 99 });
    await draft('multiline draft');
    expect(grip().getAttribute('aria-valuenow')).toBe(String(initial + 20));
    await act(async () => grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })));
    expect(piPresentation('surf-pi').editorHeight).toBeUndefined();
    expect(grip().getAttribute('aria-valuenow')).toBe('100');
  });
  it('leaves Shift+Enter, composition, copy and browser editing keys intact', async () => {
    await mount(); await draft('hello');
    const el = container.querySelector('textarea')!;
    for (const init of [{ key: 'Enter', shiftKey: true }, { key: 'Enter', isComposing: true }, { key: 'Enter', altKey: true }, { key: 'c', ctrlKey: true }, { key: 'c', metaKey: true }, { key: 'ArrowLeft' }, { key: 'Tab' }]) {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      await act(async () => el.dispatchEvent(event)); expect(event.defaultPrevented).toBe(false);
    }
    await act(async () => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => el.dispatchEvent(composingEnter)); expect(composingEnter.defaultPrevented).toBe(false);
    await act(async () => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    expect(rpc.bridge.prompt).not.toHaveBeenCalled();
    expect(isEditableTarget(el)).toBe(true);
    expect(isEditableTarget(container.querySelector('.native-agent__log'))).toBe(false);
    await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(rpc.bridge.prompt).toHaveBeenCalledTimes(1);
  });
});
