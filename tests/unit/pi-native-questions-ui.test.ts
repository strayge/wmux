// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PiQuestions from '../../src/renderer/components/PiNative/PiQuestions';
import PiNativePane, { piAnswersText } from '../../src/renderer/components/PiNative/PiNativePane';
import type { SurfaceRef } from '../../src/shared/types';
import { disposePiPresentation, piPresentation, piQuestionAnswer, piQuestionPresentation } from '../../src/renderer/utils/pi-native-presentation';
import type { PiNativeBridge, PiNativeSnapshot, PiRecord } from '../../src/shared/pi-native-state';
import type { PiQuestion } from '../../src/shared/pi-questions';

vi.mock('../../src/renderer/components/PiNative/PiQuestionPreview', () => ({
  PiQuestionPreview: ({ html, visible, onEscape }: { html: string; visible: boolean; onEscape: () => void }) =>
    React.createElement('div', { 'data-preview': html, 'data-visible': String(visible) }, React.createElement('input', { 'aria-label': `Interactive ${html}`, defaultValue: '' }), React.createElement('button', { onClick: onEscape }, 'Preview Escape')),
}));
const question = (id = 'a', multi = false): PiQuestion => ({ id, label: id.toUpperCase(), prompt: `Choose **${id}**`, multi, options: [
  { id: 'one', label: 'First', description: 'Safe **description**' }, { id: 'two', label: 'Second' },
] });
let root: Root, container: HTMLDivElement, current: PiNativeSnapshot, bridge: PiNativeBridge;
let cover: ReturnType<typeof vi.fn>;
function Harness({ visible = true }: { visible?: boolean }) {
  const pane = useRef<HTMLElement>(null);
  return React.createElement('section', { ref: pane, className: 'native-agent' },
    React.createElement('div', { className: 'native-agent__log' }),
    React.createElement('div', { className: 'native-agent__dock' },
      React.createElement(PiQuestions, { snapshot: current, bridge, pane, visible, covered: cover }),
      React.createElement('div', { className: 'native-agent__composer' }, React.createElement('textarea', { 'aria-label': 'Message Pi', defaultValue: 'Keep my draft' }))));
}
const render = (visible = true) => act(async () => root.render(React.createElement(Harness, { visible })));
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const click = (selector: string) => act(async () => find(selector).click());
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(el => el.textContent === label)!;
const key = (el: HTMLElement, value: string, extra = {}) => act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra })));
async function input(selector: string, value: string) {
  await act(async () => {
    const el = find<HTMLInputElement | HTMLTextAreaElement>(selector);
    Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this.classList.contains('native-agent') ? 800 : 0; } });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 650; } });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { top: 0, left: 0, bottom: 800, right: 650, width: 650, height: this.classList.contains('native-agent') ? 800 : 0, x: 0, y: 0, toJSON() {} };
  });
  cover = vi.fn();
  current = { surfaceId: 'questions-test', generation: 'g', seq: 0, phase: 'live', projection: { entries: [], busy: true, dialogs: [], questions: [question()] } };
  bridge = { answerQuestions: vi.fn(async () => 'queued') } as unknown as PiNativeBridge;
  (window as any).wmux = {};
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); disposePiPresentation(current.surfaceId); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('compact Native Pi questions', () => {
  it('selects the noted answer on Enter, focuses Next, and returns to the intact composer on send', async () => {
    current.projection.questions = [question(), question('b', true), { id: 'c', label: 'Free', prompt: 'Explain', options: [] }];
    await render();
    expect(button('Send all').disabled).toBe(true);
    await click('[data-option-index="0"] input');
    await click('[aria-label="Note on Second"]');
    await input('[aria-label="Feedback on Second"]', '  Keep the spacing  ');
    expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(false);
    await key(find('[aria-label="Feedback on Second"]'), 'Enter');
    expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(true);
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(false);
    expect(document.activeElement).toBe(button('Next question →'));
    await act(async () => button('Next question →').click());
    await click('section[aria-label="B"] [data-option-index="0"] input');
    await click('section[aria-label="B"] [data-option-index="1"] input');
    await click('section[aria-label="B"] [data-option-index="2"] input');
    await input('section[aria-label="B"] [aria-label="Custom answer"]', '  Also custom  ');
    await act(async () => button('Next question →').click());
    expect(document.querySelector('section[aria-label="Free"] input')).toBeNull();
    await input('section[aria-label="Free"] [aria-label="Custom answer"]', 'Free answer');
    expect(button('Send all').disabled).toBe(false);
    await act(async () => button('Send all').click());
    expect(bridge.answerQuestions).toHaveBeenCalledWith('questions-test', 'g', 'g', [
      { requestId: 'a', selected: ['two'], optionNotes: [{ id: 'two', note: 'Keep the spacing' }] },
      { requestId: 'b', selected: ['one', 'two'], customText: 'Also custom' }, { requestId: 'c', selected: [], customText: 'Free answer' },
    ]);
    expect(find<HTMLTextAreaElement>('[aria-label="Message Pi"]').value).toBe('Keep my draft');
    expect(find('.native-questions')).toBeNull();
    expect(document.activeElement).toBe(find('[aria-label="Message Pi"]'));
    expect(piPresentation(current.surfaceId).submitted?.[0].preview).toBe('Second · Keep the spacing · First · Second · Also custom · Free answer');
  });
  it('closes the entire batch without sending and preserves drafts if discard is refused', async () => {
    current.projection.questions = [question(), question('b')];
    bridge.discardQuestions = vi.fn().mockRejectedValueOnce(Error('Stale Pi question batch')).mockResolvedValue(undefined);
    await render();
    await click('.native-questions__custom input'); await input('[data-custom-text]', 'draft');
    await click('[data-discard]');
    expect(find<HTMLTextAreaElement>('[data-custom-text]').value).toBe('draft');
    await click('[data-discard]');
    expect(bridge.discardQuestions).toHaveBeenLastCalledWith('questions-test', { generation: 'g', conversation: 'g' }, ['a', 'b']);
    expect(find('.native-questions')).toBeNull();
    expect(bridge.answerQuestions).not.toHaveBeenCalled();
    expect(piPresentation(current.surfaceId).submitted).toBeUndefined();
  });
  it('keeps note images when switching from a saved option to a custom answer', async () => {
    await render();
    const paste = async (target: string, value: number, text = '') => {
      const file = new File([new Uint8Array([value])], 'paste.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [file], getData: () => text } });
      await act(async () => { find(target).dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const field = '[aria-label="Feedback on Second"]';
    await click('[aria-label="Note on Second"]');
    expect(await paste(field, 3, 'spreadsheet cells')).toBe(false);
    await input(field, 'before after');
    find<HTMLTextAreaElement>(field).setSelectionRange(6, 7);
    expect(await paste(field, 2)).toBe(true);
    expect(find(`${field} .native-screenshot`).previousSibling?.textContent).toBe('before');
    expect(find(`${field} .native-screenshot`).nextSibling?.textContent).toBe('after');
    await key(find(field), '1');
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(false);
    await key(find(field), 'Enter');
    expect(find('.pi-questions__saved-note').textContent).toBe('before [Image #1] after');
    await click('.pi-questions__note-text');
    expect(document.activeElement).toBe(find(field));
    await key(find(field), 'Enter');
    expect(document.activeElement).toBe(button('Send'));
    expect(button('Send').disabled).toBe(false);
    await click('.native-questions__custom input');
    await paste('[data-custom-text]', 4);
    await click('[data-custom-text] .native-screenshot button:last-child');
    expect(button('Send').disabled).toBe(true);
    await paste('[data-custom-text]', 1);
    expect(find('[data-custom-text] .native-screenshot button').textContent).toBe('Image #1');
    expect(find('.pi-questions__saved-note').textContent).toBe('before [Image #2] after');
    await click('.native-questions__send');
    expect(bridge.answerQuestions).toHaveBeenCalledExactlyOnceWith('questions-test', 'g', 'g', [{ requestId: 'a', selected: [],
      images: [{ file: new Uint8Array([1]), offset: 0 }], optionNotes: [{ id: 'two', note: 'beforeafter', images: [{ file: new Uint8Array([2]), offset: 6 }] }] }]);
  });
  describe('answer and note file drops', () => {
    const field = () => find<HTMLTextAreaElement>('[data-custom-text]');
    const paths = vi.fn<(file: File) => string>();
    beforeEach(async () => {
      paths.mockReset();
      Object.assign(window.wmux, { shell: { getPathForFile: paths } });
      current.projection.questions = [question('a', true)];
      await render(); await click('[data-option-index="2"] input');
    });
    const dropOn = async (target: HTMLTextAreaElement, ...values: string[]) => {
      for (const value of values) paths.mockReturnValueOnce(value);
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: values.map(() => new File(['image'], 'photo.jpg')) } });
      await act(async () => { target.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    const drop = (...values: string[]) => dropOn(field(), ...values);
    it('commits the open note on Send without losing a multi-select custom answer', async () => {
      await input('[data-custom-text]', 'My answer');
      const note = find<HTMLTextAreaElement>('[aria-label="Feedback on Second"]');
      await dropOn(note, '/unused');
      expect(paths).not.toHaveBeenCalled(); paths.mockReset();
      await click('[aria-label="Note on Second"]');
      await input('[aria-label="Feedback on Second"]', 'Compare');
      await dropOn(note, '/tmp/example photo.png');
      expect(note.value).toBe('Compare "/tmp/example photo.png"');
      expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(false);
      expect(bridge.answerQuestions).not.toHaveBeenCalled();
      await act(async () => button('Send').click());
      expect(bridge.answerQuestions).toHaveBeenCalledExactlyOnceWith('questions-test', 'g', 'g', [{ requestId: 'a', selected: ['two'], customText: 'My answer',
        optionNotes: [{ id: 'two', note: 'Compare "/tmp/example photo.png"' }] }]);
    });
    it('keeps an empty note available as a drop target while a drag takes focus', async () => {
      const toggle = '[aria-label="Note on First"]';
      await click(toggle);
      const note = find<HTMLTextAreaElement>('[aria-label="Feedback on First"]');
      vi.spyOn(document.documentElement, 'matches').mockReturnValueOnce(true);
      await act(async () => note.blur());
      expect(find(toggle).getAttribute('aria-expanded')).toBe('true');
      await dropOn(note, '/tmp/dropped.txt');
      await act(async () => {
        window.dispatchEvent(new Event('dragend'));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(find(toggle).getAttribute('aria-expanded')).toBe('true');
      expect(note.value).toBe('/tmp/dropped.txt');
    });
    it('keeps the note limit and error separate from the custom field', async () => {
      await click('[aria-label="Note on First"]');
      const note = find<HTMLTextAreaElement>('[aria-label="Feedback on First"]');
      const original = 'x'.repeat(15996);
      await input('[aria-label="Feedback on First"]', original);
      await dropOn(note, 'abcd');
      expect(note.value).toBe(original); expect(find('.pi-questions__note [role="alert"]').textContent).toContain('16001 / 16000');
      await dropOn(note, 'abc');
      expect(note.value).toBe(original + ' abc'); expect(document.querySelector('[role="alert"]')).toBeNull();
    });
    it('inserts full paths at the pointer without replacing selected text or sending the draft', async () => {
      await input('[data-custom-text]', 'Try this');
      field().select();
      Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: () => ({ offsetNode: field(), offset: 3 }) });
      try { await drop('C:\\images\\a.jpg', 'C:\\my photos\\b.jpg'); }
      finally { Reflect.deleteProperty(document, 'caretPositionFromPoint'); }
      const expected = 'Try C:\\images\\a.jpg "C:\\my photos\\b.jpg" this';
      expect(field().value).toBe(expected);
      expect(field().selectionStart).toBe(expected.indexOf(' this'));
      expect(document.activeElement).toBe(field());
      expect(find<HTMLTextAreaElement>('[aria-label="Message Pi"]').value).toBe('Keep my draft');
      expect(bridge.answerQuestions).not.toHaveBeenCalled();
      await act(async () => button('Send').click());
      expect(bridge.answerQuestions).toHaveBeenCalledExactlyOnceWith('questions-test', 'g', 'g', [{ requestId: 'a', selected: [], customText: expected }]);
    });
    it('rejects missing and over-limit paths atomically and accepts an exact fit at the caret', async () => {
      const original = 'a'.repeat(31996);
      await input('[data-custom-text]', original); field().setSelectionRange(2, original.length);
      await drop('abc', '');
      expect(field().value).toBe(original); expect(field().selectionStart).toBe(2);
      expect(find('[role="alert"]').textContent).toContain('No file path');
      await drop('abcd');
      expect(field().value).toBe(original); expect(field().selectionStart).toBe(2);
      expect(find('[role="alert"]').textContent).toContain('32001 / 32000');
      await drop('abc');
      expect(field().value).toBe(original + ' abc'); expect(document.querySelector('[role="alert"]')).toBeNull();
    });
    it('does not resolve local paths for a hidden or pending answer', async () => {
      await input('[data-custom-text]', 'ready');
      await render(false); await drop('private');
      await render();
      vi.mocked(bridge.answerQuestions).mockReturnValueOnce(new Promise(() => {}));
      await act(async () => button('Send').click());
      expect(field()).toBeNull(); expect(paths).not.toHaveBeenCalled();
      expect(piPresentation(current.surfaceId).questions?.drafts.get('a')?.text).toBe('ready');
    });
  });
  it('keeps a cleared note open for replacement until focus leaves and preserves nonblank notes', async () => {
    await render();
    const toggle = '[aria-label="Note on First"]';
    const field = '[aria-label="Feedback on First"]';
    await click(toggle);
    await input(field, 'Original'); await input(field, '');
    expect(find(toggle).getAttribute('aria-expanded')).toBe('true');
    await input(field, 'Replacement');
    await click('.native-questions__prompt');
    expect(find(toggle).getAttribute('aria-expanded')).toBe('false');
    expect(find('.pi-questions__note-text').textContent).toBe('Replacement');
    await click('.pi-questions__note-text');
    expect(document.activeElement).toBe(find(field));
    await input(field, '  ');
    await act(async () => find('[aria-label="Message Pi"]').focus());
    expect(find(toggle).getAttribute('aria-expanded')).toBe('false');
    expect(bridge.answerQuestions).not.toHaveBeenCalled();
  });
  it('edits a multiline note without submitting and deletes it without changing the answer', async () => {
    await render();
    await click('[data-option-index="0"] input');
    const toggle = '[aria-label="Note on First"]';
    await click(toggle);
    const field = find<HTMLTextAreaElement>('[aria-label="Feedback on First"]');
    expect(field.rows).toBe(1);
    await input('[aria-label="Feedback on First"]', 'one-two');
    field.setSelectionRange(3, 4);
    await key(field, 'Enter', { ctrlKey: true });
    expect(field.value).toBe('one\ntwo');
    expect(find(toggle).getAttribute('aria-expanded')).toBe('true');
    await key(field, 'Enter', { isComposing: true });
    expect(document.activeElement).toBe(field);
    await key(field, 'Enter');
    expect(document.activeElement).toBe(button('Send'));
    expect(find('.pi-questions__note-text').textContent).toBe('one\ntwo');
    expect(bridge.answerQuestions).not.toHaveBeenCalled();
    await click('[aria-label="Delete note on First"]');
    expect(find('.pi-questions__saved-note')).toBeNull();
    expect(document.activeElement).toBe(find(toggle));
    await click('.native-questions__send');
    expect(bridge.answerQuestions).toHaveBeenCalledExactlyOnceWith('questions-test', 'g', 'g', [{ requestId: 'a', selected: ['one'] }]);
  });
  it('adds a saved note to multi-select once, allowing a later manual deselection', async () => {
    current.projection.questions = [question('a', true)];
    await render();
    await click('[data-option-index="0"] input');
    const toggle = '[aria-label="Note on Second"]';
    const field = '[aria-label="Feedback on Second"]';
    await click(toggle); await input(field, '   '); await key(find(field), 'Enter');
    const second = find<HTMLInputElement>('[data-option-index="1"] input');
    expect(second.checked).toBe(false);
    await click(toggle); await input(field, 'Also this'); await click(toggle);
    expect(second.checked).toBe(true);
    await click(toggle); await input(field, 'Revised'); await key(find(field), 'Enter');
    expect(second.checked).toBe(true);
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(true);
    await click('[data-option-index="1"] input');
    await click('.native-questions__send');
    expect(bridge.answerQuestions).toHaveBeenCalledWith('questions-test', 'g', 'g', [
      { requestId: 'a', selected: ['one'], optionNotes: [{ id: 'two', note: 'Revised' }] },
    ]);
  });
  it('finishes a pointer press on Done once and never submits a draft on held Enter after Send', async () => {
    current.projection.busy = false;
    current.projection.entries = [{ id: 'm', complete: true, message: { role: 'assistant', content: 'Choose' } }];
    bridge = { ...bridge, attach: vi.fn(async () => current), onEvents: vi.fn(() => () => {}), prompt: vi.fn() } as PiNativeBridge;
    await act(async () => root.render(React.createElement(PiNativePane, { surface: { id: current.surfaceId, type: 'pi' } as SurfaceRef, bridge })));
    const composer = '[aria-label="Message Pi"]';
    await input(composer, 'Keep this draft');
    const toggle = find('[aria-label="Note on First"]');
    await act(async () => toggle.click());
    await input('[aria-label="Feedback on First"]', 'Good');
    await act(async () => {
      toggle.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      toggle.focus();
      toggle.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(true);
    await click('.native-questions__send');
    expect(document.activeElement).toBe(find(composer));
    await key(find(composer), 'Enter', { repeat: true });
    expect(bridge.answerQuestions).toHaveBeenCalledOnce();
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(find<HTMLTextAreaElement>(composer).value).toBe('Keep this draft');
  });
  it('does not count unsaved notes or blank selected custom text as an answer', async () => {
    await render();
    await click('[aria-label="Note on First"]'); await input('[aria-label="Feedback on First"]', 'A note');
    expect(button('Send').disabled).toBe(true);
    await click('[data-option-index="0"] input'); expect(button('Send').disabled).toBe(false);
    await click('[data-option-index="2"] input'); expect(button('Send').disabled).toBe(true);
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(false);
    await input('[aria-label="Custom answer"]', 'Alternative'); expect(button('Send').disabled).toBe(false);
    await click('[data-option-index="1"] input');
    expect(piQuestionAnswer(question(), piPresentation(current.surfaceId).questions!.drafts.get('a')!)).toEqual({ requestId: 'a', selected: ['two'], optionNotes: [{ id: 'one', note: 'A note' }] });
  });
  it.each(['empty', 'whitespace', 'unfocused', 'attachment'])('checks the actual composer draft on arrival: %s', async mode => {
    current.projection.questions = []; await render();
    const editor = find<HTMLTextAreaElement>('[aria-label="Message Pi"]');
    const state = piPresentation(current.surfaceId);
    state.draft = editor.value = mode === 'whitespace' ? '  \n' : mode === 'unfocused' ? 'draft' : '';
    if (mode === 'attachment') state.screenshots = [{ file: new File(['image'], 'shot.png'), offset: 0 }];
    if (mode !== 'unfocused') editor.focus();
    const before = document.activeElement;
    current.projection.questions = [question()]; await render();
    expect(find('.native-questions__expanded').hidden).toBe(mode === 'attachment');
    expect(document.activeElement).toBe(before);
  });
  it('rechecks quiet arrival when a new batch replaces a folded one in a single render', async () => {
    await render(); await click('[data-fold]');
    current.projection.questions = [question(), question('b')]; await render();
    expect(find('.native-questions__expanded').hidden).toBe(true);
    current.projection.questions = [question('new')]; await render();
    expect(find('.native-questions__expanded').hidden).toBe(false);
  });
  it('arrives quietly in a focused editor and collapses to the next unanswered question', async () => {
    current.projection.questions = []; await render();
    piPresentation(current.surfaceId).draft = 'Keep my draft';
    find('[aria-label="Message Pi"]').focus();
    current = { ...current, projection: { ...current.projection, questions: [question(), question('b')] } }; await render();
    expect(document.activeElement).toBe(find('[aria-label="Message Pi"]'));
    expect(find<HTMLButtonElement>('.native-questions__collapsed').hidden).toBe(false);
    expect(find('.native-questions__collapsed').textContent).toContain('0 / 2 answered');
    await click('.native-questions__collapsed'); await click('[data-option-index="0"] input'); await click('[aria-label="Collapse questions"]');
    expect(find('.native-questions__collapsed').textContent).toContain('1 / 2 answered•Choose **b**');
    await click('.native-questions__collapsed');
    expect(find('[data-question-tab][aria-pressed="true"]').textContent).toBe('B');
  });
  it('keeps new arrivals separate from the active answer and preserves drafts across a remount', async () => {
    await render(); await click('[data-option-index="0"] input');
    current = { ...current, projection: { ...current.projection, questions: [question(), question('b')] } }; await render();
    expect(find('[data-question-tab][aria-pressed="true"]').textContent).toBe('✓A');
    expect(find('.native-questions__new').textContent).toContain('1 new');
    await act(async () => root.unmount()); root = createRoot(container); await render();
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(true);
    expect(find<HTMLTextAreaElement>('[aria-label="Message Pi"]').value).toBe('Keep my draft');
    current = { ...current, generation: 'g2' }; await render();
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(false);
    await click('[data-option-index="1"] input');
    current = { ...current, projection: { ...current.projection, conversation: 'new-conversation' } }; await render();
    expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(false);
  });
  it('scopes keyboard selection, note editing and Escape, and ignores IME input', async () => {
    await render();
    const first = find<HTMLInputElement>('[data-option-index="0"] input'); first.focus();
    for (const key of ['ArrowDown', 'ArrowRight']) {
      const arrow = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => { first.dispatchEvent(arrow); });
      expect(arrow.defaultPrevented).toBe(false);
    }
    await key(first, '2', { isComposing: true }); expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(false);
    await key(first, '2'); expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(true);
    await key(find<HTMLInputElement>('[data-option-index="1"] input'), 'n');
    const note = find<HTMLTextAreaElement>('[aria-label="Feedback on Second"]'); expect(document.activeElement).toBe(note);
    await key(note, '1'); expect(find<HTMLInputElement>('[data-option-index="1"] input').checked).toBe(true);
    await key(note, 'Escape'); expect(document.activeElement).toBe(find('[aria-label="Note on Second"]'));
    expect(find('[aria-label="Note on Second"]').getAttribute('aria-expanded')).toBe('false');
    await key(find('[aria-label="Note on Second"]'), 'Escape'); expect(document.activeElement).toBe(find('[aria-label="Message Pi"]'));
    await key(find('[aria-label="Message Pi"]'), '1'); expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(false);
  });
  it('opens full panels only explicitly and preserves isolated variant views without selecting them', async () => {
    const q = question(); q.options[0].preview = { display: 'inline', html: 'first-inline' };
    q.options[1].label = '**Second**'; q.options[1].preview = { display: 'panel', html: 'second-panel' };
    current.projection.questions = [q]; await render();
    expect(document.querySelector('[data-preview]')).toBeNull();
    expect(find('.pi-questions__thumbnail').getAttribute('aria-label')).toBe('Open First in preview panel');
    expect(document.querySelector('[data-option-index="0"] .pi-questions__open')).toBeNull();
    expect(document.querySelector('.pi-questions__panel')).toBeNull();
    await click('[aria-label="Open First in preview panel"]');
    const firstPage = find('.pi-questions__panel [data-preview="first-inline"]');
    expect(firstPage).toBeTruthy();
    await input('.pi-questions__panel [aria-label="Interactive first-inline"]', 'kept');
    await act(async () => Array.from(find('.pi-questions__variants').querySelectorAll('button')).find(b => b.textContent === 'Second')!.click());
    expect(find('[data-preview="second-panel"]').getAttribute('data-visible')).toBe('true');
    expect(firstPage.closest<HTMLElement>('.pi-questions__page')!.hidden).toBe(true);
    await act(async () => Array.from(find('.pi-questions__variants').querySelectorAll('button')).find(b => b.textContent === 'First')!.click());
    expect(find<HTMLInputElement>('.pi-questions__panel [aria-label="Interactive first-inline"]').value).toBe('kept');
    expect(button('Send').disabled).toBe(true);
    expect(find('.pi-questions__variants [aria-pressed="true"]').textContent).toBe('First');
    await click('.pi-questions__backdrop');
    expect(find<HTMLElement>('.pi-questions__panel').hidden).toBe(true);
    expect(document.activeElement).toBe(find('.pi-questions__thumbnail'));
    expect(button('Send').disabled).toBe(true);
    expect(firstPage.getAttribute('data-visible')).toBe('false');
    await click('[aria-label="Open First in preview panel"]'); expect(find('.pi-questions__panel [data-preview="first-inline"]')).toBe(firstPage);
    await render(false); expect(firstPage.getAttribute('data-visible')).toBe('false');
  });
  it('keeps the active preview in a narrow strip and jumps by full label without answering', async () => {
    const q = question();
    q.preview = { display: 'panel', html: 'overview' };
    q.options = ['Text size', 'Failed calls'].map((name, i) => ({
      id: String(i), label: `Transcript · **${name}**`, preview: { display: 'panel', html: name },
    }));
    current.projection.questions = [q]; await render();
    await click('[data-question-preview]');
    const picker = find<HTMLSelectElement>('.pi-questions__counter select');
    expect(Array.from(picker.options, o => o.text)).toEqual(['1. A', '2. Transcript · Text size', '3. Transcript · Failed calls']);
    const active = () => find('.pi-questions__variants [aria-pressed="true"]:not([data-overflow])');
    await click('.pi-questions__steps button:first-child');
    expect(picker.value).toBe('2');
    expect(active().textContent).toBe('Failed calls');
    expect(document.querySelectorAll('.pi-questions__variants [data-overflow]')).toHaveLength(2);
    await click('.pi-questions__steps button:last-child');
    expect(active().textContent).toBe('A');
    await act(async () => { picker.value = '1'; picker.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(active().title).toBe('Transcript · Text size');
    expect(find('[data-preview="Text size"]').dataset.visible).toBe('true');
    await key(active(), 'ArrowRight');
    expect(active().textContent).toBe('Failed calls');
    expect(button('Send').disabled).toBe(true);
  });
  it('shows a header shortcut only for the current HTML variants and starts with the selected preview', async () => {
    const q = question();
    q.options[0].preview = { display: 'inline', html: 'first' };
    q.options[1].preview = { display: 'inline', html: 'second' };
    current.projection.questions = [q, question('b')]; await render();
    const header = '.native-questions__head [data-question-preview]';
    await click(header);
    expect(find('.pi-questions__variants [aria-pressed="true"]').textContent).toBe('First');
    await click('.pi-questions__backdrop');
    expect(button('Send all').disabled).toBe(true);
    await click('[data-option-index="1"] input'); await click(header);
    expect(find('.pi-questions__variants [aria-pressed="true"]').textContent).toBe('Second');
    await click('.pi-questions__backdrop');
    await click('[data-question-tab]:last-child');
    expect(find(header)).toBeNull();
  });
  it('overlays only the Pi pane even with adjacent space and returns focus on Escape', async () => {
    const q = question(); q.preview = { display: 'panel', html: 'question-panel' }; current.projection.questions = [q]; await render();
    await click('[data-question-preview]');
    const panel = find<HTMLElement>('.pi-questions__panel');
    expect(container.contains(panel)).toBe(false);
    expect(panel.style.left).toBe('16px'); expect(panel.style.width).toBe('618px');
    expect(panel.style.top).toBe('16px'); expect(panel.style.height).toBe('768px');
    expect(panel.hasAttribute('data-browser-cover')).toBe(true);
    expect(cover).toHaveBeenLastCalledWith(true);
    await key(panel, 'Escape'); expect(panel.hidden).toBe(true); expect(document.activeElement).toBe(find('[data-question-preview]'));
    expect(cover).toHaveBeenLastCalledWith(false);
    await click('[aria-label="Collapse questions"]'); await key(find('.native-questions__collapsed'), '1');
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(false);
    await click('.native-questions__collapsed'); expect(document.activeElement).toBe(find('[data-option-index="0"] input'));
  });
  it('opens maximized from the header and restores the same live variant before closing on Escape', async () => {
    const q = question();
    q.options[0].preview = { display: 'inline', html: 'first' };
    q.options[1].preview = { display: 'inline', html: 'second' };
    current.projection.questions = [q]; await render();
    const opener = '.native-questions__head .pi-questions__preview-size';
    await click(opener);
    const panel = find('.pi-questions__panel');
    expect(panel.style.width).toBe(`${window.innerWidth}px`);
    await click('.pi-questions__variants button:last-child');
    expect(panel.style.width).toBe(`${window.innerWidth}px`);
    const page = find('[data-preview="second"]');
    const toggle = '.pi-questions__panel-head .pi-questions__preview-size';
    await click(toggle);
    expect(panel.style.width).toBe('618px');
    await click(toggle);
    expect(panel.style.width).toBe(`${window.innerWidth}px`);
    await click('[data-preview="second"] button');
    expect(panel.style.width).toBe('618px');
    expect(find('[data-preview="second"]')).toBe(page);
    expect(page.dataset.visible).toBe('true');
    await key(panel, 'Escape');
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(find(opener));
    expect(button('Send').disabled).toBe(true);
  });
  it('lets existing dialogs take precedence and retains drafts and previews under them', async () => {
    const q = question(); q.preview = { display: 'panel', html: '<script>not-renderer</script>' }; current.projection.questions = [q]; await render();
    await click('[data-option-index="0"] input'); await click('[data-question-preview]');
    current.projection.dialogs = [{ type: 'extension_ui_request', id: 'dialog', method: 'input' }]; await render();
    expect(find<HTMLElement>('.native-questions').hidden).toBe(true);
    expect(find<HTMLElement>('.pi-questions__panel').hidden).toBe(true);
    expect(document.querySelector('script')).toBeNull();
    current.projection.dialogs = []; await render();
    expect(find<HTMLInputElement>('[data-option-index="0"] input').checked).toBe(true);
    expect(find<HTMLElement>('.pi-questions__panel').hidden).toBe(false);
  });
  it.each(['queued', 'started'] as const)('previews a %s Pi answer once until its transcript entry arrives', async disposition => {
    let emit!: Parameters<PiNativeBridge['onEvents']>[0];
    let accept!: () => void;
    bridge = { ...bridge, attach: async () => current, onEvents: callback => { emit = callback; return () => {}; } };
    vi.mocked(bridge.answerQuestions).mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve(disposition); }));
    await act(async () => root.render(React.createElement(PiNativePane, { surface: { id: current.surfaceId, type: 'pi' } as SurfaceRef, bridge })));
    await click('[data-option-index="0"] input'); await click('.native-questions__send');
    expect(find('.native-questions')).toBeNull();
    expect(find('.native-steers--queued').textContent).toBe('First');
    const text = `WMUX answers context\n${JSON.stringify({ answers: [{ requestId: 'a', question: 'Choose', selected: [{ label: 'First' }] }] })}`;
    const batch = (seq: number, event: PiRecord) => act(async () => emit({ surfaceId: current.surfaceId, generation: 'g', events: [{ seq, event }] }));
    await act(async () => accept());
    await batch(1, { type: 'questions_sent', count: 1 });
    if (disposition === 'queued') {
      await batch(2, { type: 'queue_update', steering: [text] });
      expect(container.querySelectorAll('.native-steers__row')).toHaveLength(1);
      expect(container.textContent).not.toContain('WMUX answers');
      await batch(3, { type: 'queue_update', steering: [] });
    }
    expect(find('.native-steers--queued').textContent).toBe('First');
    await batch(disposition === 'queued' ? 4 : 2, { type: 'message_end', message: { role: 'user', content: text } });
    expect(find('.native-steers--queued')).toBeNull(); expect(find('.pi-answers').textContent).toContain('First');
    expect(find('.native-agent__notice')).toBeNull(); expect(bridge.answerQuestions).toHaveBeenCalledOnce();
  });
  it('retains the correct disposition after host removal and ignores stale settlements', async () => {
    vi.useFakeTimers();
    let settle!: (disposition: 'handled') => void;
    vi.mocked(bridge.answerQuestions).mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    await render(); await click('[data-option-index="0"] input'); await act(async () => button('Send').click());
    current = { ...current, projection: { ...current.projection, questions: [] } }; await render();
    await act(async () => settle('handled'));
    await act(async () => vi.advanceTimersByTime(5000));
    expect(container.textContent).toContain('Answers handled by an extension — not delivered to Pi.');
    current = { ...current, projection: { ...current.projection, questions: [question('new')] } }; await render();
    await click('[data-option-index="0"] input'); await act(async () => button('Send').click());
    current = { ...current, generation: 'replacement' }; await render();
    await act(async () => settle('handled'));
    expect(container.textContent).not.toContain('not delivered to Pi.');
  });
  it('retains rejection diagnostics after disappearance without automatic retry', async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    vi.mocked(bridge.answerQuestions).mockImplementation(() => new Promise((_, no) => { reject = no; }));
    await render(); await click('[data-option-index="0"] input'); await act(async () => button('Send').click());
    current = { ...current, projection: { ...current.projection, questions: [] } }; await render();
    await act(async () => reject(Error('Uncertain transport')));
    await act(async () => vi.advanceTimersByTime(5000));
    expect(container.textContent).toContain('Uncertain transport — no automatic retry.');
    await render(); expect(bridge.answerQuestions).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('restores the transcript during manual expansion before the next scroll event (following: %s)', async following => {
    current.projection.entries = [{ id: 'm', complete: true, message: { role: 'assistant', content: 'Latest reply' } }];
    bridge = { ...bridge, attach: vi.fn(async () => current), onEvents: vi.fn(() => () => {}) } as PiNativeBridge;
    await act(async () => root.render(React.createElement(PiNativePane, { surface: { id: current.surfaceId, type: 'pi' } as SurfaceRef, bridge })));
    await click('[data-fold]');
    const log = find('.native-agent__log');
    let top = following ? 600 : 450;
    Object.defineProperties(log, {
      clientHeight: { get: () => find('.native-questions__expanded').hidden ? 400 : 200 },
      scrollHeight: { value: 1000 },
      scrollTop: { get: () => top, set: value => { top = Math.min(value, 1000 - log.clientHeight); } },
    });
    const scroll = () => act(async () => log.dispatchEvent(new Event('scroll')));
    await scroll(); await click('.native-questions__collapsed'); await scroll();
    expect(log.scrollTop).toBe(following ? 800 : 450);
    expect(piPresentation(current.surfaceId).follow).toBe(following);
  });
  it('resizes a real tray height and resets manual sizing', async () => {
    await render(); const grip = find('[aria-label="Resize questions upward"]');
    await key(grip, 'ArrowUp');
    expect(find('.native-questions').hasAttribute('data-manual')).toBe(true);
    expect(piPresentation(current.surfaceId).questions!.height).toBeGreaterThan(0);
    expect(find<HTMLElement>('.native-questions').style.getPropertyValue('--native-questions-height')).toMatch(/px$/);
    await act(async () => grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(piPresentation(current.surfaceId).questions!.height).toBeUndefined();
    expect(find('.native-questions').hasAttribute('data-manual')).toBe(false);
  });
  async function renderAnswers(answers: unknown[]) {
    const text = 'WMUX answers answer-123\n' + JSON.stringify({ answers });
    current.projection.questions = [];
    current.projection.entries = [{ id: 'answer', complete: true, message: { role: 'user', content: text } }];
    bridge = { ...bridge, attach: vi.fn(async () => current), onEvents: vi.fn(() => () => {}) } as PiNativeBridge;
    await act(async () => root.render(React.createElement(PiNativePane, { surface: { id: current.surfaceId, type: 'pi' } as SurfaceRef, bridge })));
    return find('[data-entry="answer"]');
  }
  it('groups literal choices, custom text and notes under the corresponding question', async () => {
    const entry = await renderAnswers([
      { question: '**Question** <img src=x>', selected: [{ label: '<script>choice</script>' }, { label: 'Other' }], customText: 'Also\nthis',
        optionNotes: [{ label: 'Second', note: '[not a link](https://example.com)' }] },
      { question: 'Where?', customText: 'Here' },
    ]);
    expect(entry.textContent).toContain('Answers 2');
    expect(Array.from(entry.querySelectorAll('dt'), el => el.textContent)).toEqual(['**Question** <img src=x>', 'Where?']);
    const rails = entry.querySelectorAll('dd');
    expect(Array.from(rails[0].children, el => el.textContent)).toEqual([
      '<script>choice</script>', 'Other', 'Also\nthis', 'Note on Second: [not a link](https://example.com)',
    ]);
    expect(rails[1].textContent).toBe('Here');
    expect(entry.textContent).not.toContain('answer-123');
    expect(entry.querySelector('script,img,a')).toBeNull();
    expect(piAnswersText('WMUX answers malformed\n{bad')).toBeUndefined();
  });
  it('limits long answer batches as a whole and restores the remaining rails on expansion', async () => {
    const entry = await renderAnswers([{ question: 'First?', customText: 'x'.repeat(2500) }, { question: 'Last?', customText: 'End' }]);
    expect(entry.querySelectorAll('dt')).toHaveLength(1);
    expect(find('.pi-answers dd').textContent).toHaveLength(2400 - 'Answers\n\nFirst?\n'.length);
    expect(entry.querySelector('button')).toBeNull();
    await click('[data-entry="answer"] .native-agent__chevron');
    expect(entry.querySelectorAll('dd')).toHaveLength(2);
    expect(entry.textContent).toContain('End');
    await click('[data-entry="answer"] dd');
    expect(entry.textContent).not.toContain('Last?');
  });
  it('handles arbitrary option IDs without treating object properties as notes', () => {
    const q = question(); q.options[0].id = '__proto__'; q.options[1].id = 'toString';
    const state = piQuestionPresentation(piPresentation('questions-test'), 'g', 'g', [q]);
    const draft = state.drafts.get(q.id)!; draft.selected = ['__proto__']; draft.notes.toString = 'literal';
    expect(piQuestionAnswer(q, draft)).toEqual({ requestId: 'a', selected: ['__proto__'], optionNotes: [{ id: 'toString', note: 'literal' }] });
  });
});
