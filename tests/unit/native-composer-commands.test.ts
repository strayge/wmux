// @vitest-environment jsdom
import React, { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NativeComposer from '../../src/renderer/components/NativeAgent/NativeComposer';
import type { NativeCommand } from '../../src/shared/native-agent';
import type { PiPresentation } from '../../src/renderer/utils/pi-native-presentation';

const catalog: NativeCommand[] = [
  { name: 'model', description: 'Choose a model', source: 'builtin' },
  { name: 'memory', description: 'Review project memory', source: 'extension' },
  { name: 'review', description: 'Review pending changes', source: 'skill' },
];
type Options = { commands?: () => Promise<NativeCommand[]>; commandContext?: string; active?: boolean };
let root: Root, container: HTMLDivElement, presentation: PiPresentation;
let commands: ReturnType<typeof vi.fn<() => Promise<NativeCommand[]>>>;
let send: ReturnType<typeof vi.fn>;
let options: Options;
function Harness(props: Options) {
  const editor = useRef<HTMLTextAreaElement | HTMLDivElement>(null);
  const [, refresh] = useState(0);
  return React.createElement('section', { className: 'native-agent' },
    React.createElement('div', { className: 'native-agent__composer' }, React.createElement(NativeComposer, {
      ...props, presentation, editor, label: 'Message agent', active: props.active ?? true,
      refresh: () => refresh(value => value + 1), send,
    })));
}
const render = (next: Options = {}) => act(async () => {
  options = { ...options, ...next };
  root.render(React.createElement(Harness, options));
});
const editor = () => container.querySelector<HTMLTextAreaElement | HTMLDivElement>('textarea,[role="textbox"]')!;
const popup = () => container.querySelector('[role="listbox"]');
const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
async function input(text: string) {
  await act(async () => {
    const el = editor();
    if (el instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
    } else el.textContent = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(value: string, extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra });
  await act(async () => { editor().dispatchEvent(event); });
  return event;
}
const focus = () => act(async () => { editor().focus(); });
function deferred() {
  let resolve!: (value: NativeCommand[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<NativeCommand[]>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  presentation = { draft: '', dialogs: new Map(), follow: true, top: 0, expanded: new Set() };
  commands = vi.fn(async () => catalog);
  send = vi.fn();
  options = { commands, commandContext: 'generation/conversation' };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks();
});

describe('shared native slash autocomplete', () => {
  it('fetches lazily, filters the leading token and completes with Enter before submitting on the next Enter', async () => {
    await render(); await focus(); await input('Hello');
    expect(commands).not.toHaveBeenCalled();
    await input('/');
    expect(commands).toHaveBeenCalledOnce(); expect(rows()).toHaveLength(3);
    expect(popup()?.getAttribute('aria-label')).toBe('Commands');
    expect(editor().getAttribute('aria-controls')).toBe(popup()?.id);
    expect(rows()[0].textContent).toBe('/modelChoose a modelbuiltin');
    await input('/m');
    expect(rows()).toHaveLength(2); expect(commands).toHaveBeenCalledOnce();
    expect((await key('ArrowDown')).defaultPrevented).toBe(true);
    expect(rows()[1].getAttribute('aria-selected')).toBe('true');
    expect(editor().getAttribute('aria-activedescendant')).toBe(rows()[1].id);
    expect((await key('Enter')).defaultPrevented).toBe(true);
    expect(presentation.draft).toBe('/memory '); expect(send).not.toHaveBeenCalled(); expect(popup()).toBeNull();
    expect((editor() as HTMLTextAreaElement).selectionStart).toBe('/memory '.length);
    await key('Enter'); expect(send).toHaveBeenCalledOnce();
  });

  it('supports wrapping arrows and Tab, including a full hand-typed name without trapping later Enter', async () => {
    await render(); await focus(); await input('/');
    await key('ArrowUp'); expect(rows()[2].getAttribute('aria-selected')).toBe('true');
    await key('ArrowDown'); expect(rows()[0].getAttribute('aria-selected')).toBe('true');
    expect((await key('Tab')).defaultPrevented).toBe(true);
    expect(presentation.draft).toBe('/model '); expect(send).not.toHaveBeenCalled();
    await input('/review'); expect(rows()).toHaveLength(1);
    await key('Enter'); expect(presentation.draft).toBe('/review '); expect(send).not.toHaveBeenCalled();
    await key('Enter'); expect(send).toHaveBeenCalledOnce(); expect(popup()).toBeNull();
  });

  it('keeps focus for mouse selection, inserts literal provider names and renders source/description as text', async () => {
    commands.mockResolvedValue([{ name: 'skill:review', description: '<img src=x>', source: '<extension>' }]);
    await render(); await focus(); await input('/');
    const option = rows()[0];
    expect(option.tabIndex).toBe(-1); expect(option.querySelector('img')).toBeNull();
    expect(option.textContent).toContain('<img src=x><extension>');
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      option.dispatchEvent(down);
      option.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      option.click();
    });
    expect(down.defaultPrevented).toBe(true); expect(document.activeElement).toBe(editor());
    expect(presentation.draft).toBe('/skill:review '); expect(send).not.toHaveBeenCalled(); expect(popup()).toBeNull();
  });

  it('ranks exact and prefix commands before word and fuzzy matches without changing the inserted name', async () => {
    commands.mockResolvedValue(['invalid', 'intercom-id', 'identify', 'id', 'skill:idle', 'model'].map(name => ({ name, source: 'extension', description: '' })));
    await render(); await focus(); await input('/ID');
    expect(rows().map(row => row.querySelector('strong')?.textContent)).toEqual(['/id', '/identify', '/skill:idle', '/intercom-id', '/invalid']);
    await input('/icid');
    expect(rows()).toHaveLength(1);
    await key('Tab'); expect(presentation.draft).toBe('/intercom-id ');
    expect(send).not.toHaveBeenCalled();
  });

  it('dismisses until the draft changes and leaves all dismissed keys to their existing handlers', async () => {
    await render(); await focus(); await input('/m');
    expect((await key('Escape')).defaultPrevented).toBe(true); expect(popup()).toBeNull();
    await render(); expect(commands).toHaveBeenCalledOnce();
    for (const value of ['Escape', 'Tab', 'ArrowDown', 'ArrowUp']) expect((await key(value)).defaultPrevented).toBe(false);
    await key('Enter'); expect(send).toHaveBeenCalledOnce(); expect(presentation.draft).toBe('/m');
    await input('/mod'); expect(rows()).toHaveLength(1); expect(commands).toHaveBeenCalledTimes(2);
    await input('/m'); expect(rows()).toHaveLength(2);
  });

  it('does not open for embedded slashes, arguments, multiline prose, attachment chips or disabled callers', async () => {
    await render(); await focus();
    for (const text of ['hello /m', ' /m', '/model ', '/model arg', '/m\nmore']) {
      await input(text); expect(popup()).toBeNull();
    }
    expect(commands).not.toHaveBeenCalled();
    await render({ commands: undefined }); await input('/m');
    expect(commands).not.toHaveBeenCalled(); expect((await key('Tab')).defaultPrevented).toBe(false);
    await key('Enter'); expect(send).toHaveBeenCalledOnce();
    presentation.screenshots = [{ file: new File(['image'], 'image.png', { type: 'image/png' }), offset: 0 }];
    await render({ commands }); await focus();
    expect(container.querySelector('.native-screenshot')).not.toBeNull();
    expect(popup()).toBeNull(); expect(commands).not.toHaveBeenCalled();
    await key('Enter'); expect(send).toHaveBeenCalledTimes(2);
  });

  it('never owns normal keys when there are no matches or a catalog fails', async () => {
    await render(); await focus(); await input('/unknown');
    expect(popup()).toBeNull(); expect((await key('Tab')).defaultPrevented).toBe(false);
    await key('Enter'); expect(send).toHaveBeenCalledOnce(); expect(presentation.draft).toBe('/unknown');
    await input(''); commands.mockRejectedValueOnce(new Error('provider unavailable'));
    await input('/'); expect(popup()).toBeNull();
    await key('Enter'); expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['Enter', 'Escape'])('does not reopen from late results after %s while loading', async value => {
    const pending = deferred(); commands.mockReturnValue(pending.promise);
    await render(); await focus(); await input('/model');
    expect((await key('Tab')).defaultPrevented).toBe(false);
    const event = await key(value);
    expect(event.defaultPrevented).toBe(true);
    expect(send).toHaveBeenCalledTimes(value === 'Enter' ? 1 : 0);
    await act(async () => pending.resolve(catalog));
    expect(popup()).toBeNull(); expect(presentation.draft).toBe('/model');
  });

  it('fences catalogs by conversation and disables immediately while ignoring replacement callback identities', async () => {
    const before = deferred(), after = deferred(); commands.mockReturnValue(before.promise);
    await render(); await focus(); await input('/');
    const next = vi.fn(() => after.promise);
    await render({ commands: next, commandContext: 'new-generation/new-conversation' });
    await act(async () => before.resolve(catalog)); expect(popup()).toBeNull();
    await act(async () => after.resolve([{ name: 'new', description: 'New conversation', source: 'builtin' }]));
    expect(rows()[0].textContent).toContain('/new');
    const replacement = vi.fn(async () => catalog);
    await render({ commands: replacement });
    expect(replacement).not.toHaveBeenCalled(); expect(rows()[0].textContent).toContain('/new');
    await render({ commands: undefined });
    expect(popup()).toBeNull(); expect((await key('Tab')).defaultPrevented).toBe(false);
    await key('Enter'); expect(send).toHaveBeenCalledOnce();
  });

  it('suppresses results after blur or deactivation and refetches only on a fresh opening', async () => {
    const pending = deferred(); commands.mockReturnValueOnce(pending.promise);
    await render(); await focus(); await input('/m');
    await act(async () => editor().blur());
    await act(async () => pending.resolve(catalog)); expect(popup()).toBeNull();
    await focus(); expect(rows()).toHaveLength(2); expect(commands).toHaveBeenCalledTimes(2);
    await render({ active: false }); expect(popup()).toBeNull();
    await render({ active: true }); expect(rows()).toHaveLength(2); expect(commands).toHaveBeenCalledTimes(3);
  });

  it('leaves selected text and caret editing alone instead of replacing the whole draft', async () => {
    await render(); await focus(); await input('/model');
    const el = editor() as HTMLTextAreaElement;
    await act(async () => { el.setSelectionRange(1, 3); document.dispatchEvent(new Event('selectionchange')); });
    expect(popup()).toBeNull(); expect((await key('Tab')).defaultPrevented).toBe(false);
    await act(async () => { el.setSelectionRange(el.value.length, el.value.length); document.dispatchEvent(new Event('selectionchange')); });
    expect(rows()).toHaveLength(1);
    await key('Tab'); expect(presentation.draft).toBe('/model ');
  });

  it('preserves IME and modified editing keys without completing or sending', async () => {
    await render(); await focus(); await input('/m');
    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      expect((await key('Enter', extra)).defaultPrevented).toBe(false);
      expect(presentation.draft).toBe('/m');
    }
    for (const [value, extra] of [['Enter', { shiftKey: true }], ['Enter', { altKey: true }], ['Tab', { shiftKey: true }], ['ArrowDown', { ctrlKey: true }]] as const) {
      expect((await key(value, extra)).defaultPrevented).toBe(false);
    }
    await act(async () => editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    expect(popup()).toBeNull();
    for (const value of ['Enter', 'Tab', 'Escape', 'ArrowDown']) expect((await key(value)).defaultPrevented).toBe(false);
    expect(send).not.toHaveBeenCalled(); expect(presentation.draft).toBe('/m');
    await act(async () => editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    expect(rows()).toHaveLength(2);
    await key('Tab'); expect(presentation.draft).toBe('/model ');
  });
});
