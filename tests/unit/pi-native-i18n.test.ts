// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PiNativePane, { piAnswersText, rawPiText } from '../../src/renderer/components/PiNative/PiNativePane';
import { applyUserLocales, makeT, type TranslationKey } from '../../src/renderer/i18n/core';
import { en } from '../../src/renderer/i18n/locales/en';
import { useStore } from '../../src/renderer/store';
import { disposePiPresentation, piErrorText, piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import type { PiNativeBridge, PiNativeSnapshot } from '../../src/shared/pi-native-state';
import type { SurfaceId } from '../../src/shared/types';

const id = 'pi-i18n-test';
const localized = (key: TranslationKey) => `[L] ${en[key]}`;
let root: Root, container: HTMLDivElement, snapshot: PiNativeSnapshot, bridge: PiNativeBridge;
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const click = (selector: string) => act(async () => find(selector).click());
const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(el => el.textContent === text)!;
const press = (target: HTMLElement, key: string) => act(async () => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
async function input(target: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(target, value);
    target.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const mount = () => act(async () => root.render(React.createElement(PiNativePane, { surface: { id: id as SurfaceId, type: 'pi' }, bridge })));

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  applyUserLocales({ locales: [{ code: 'test-pi', strings: Object.fromEntries(Object.entries(en).filter(([key]) => key.startsWith('pi.')).map(([key, value]) => [key, `[L] ${value}`])) }] });
  useStore.setState({ language: 'test-pi' });
  snapshot = { surfaceId: id, generation: 'g', seq: 0, phase: 'live', projection: {
    busy: true, dialogs: [], model: { provider: 'Provider', id: 'model-id', name: 'Provider model' }, thinkingLevel: 'high', thinkingLevels: ['high', 'future-level'],
    statuses: [{ key: 'quota', text: 'Provider status: Stop' }], notifications: [{ id: 'n', kind: 'info', message: 'Provider notification: Stop' }],
    entries: [{ id: 'm', complete: true, message: { role: 'assistant', content: 'Provider content: Stop / Native Pi exited' } }],
  } };
  bridge = {
    attach: vi.fn(async () => snapshot), start: vi.fn(async () => snapshot), prompt: vi.fn(async () => 'queued'),
    steer: vi.fn(), command: vi.fn(), commands: vi.fn(async () => []), branch: vi.fn(),
    answerQuestions: vi.fn(async () => 'queued'), dialog: vi.fn(async () => {}), abort: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    modelPreferences: vi.fn(async () => ({ favorites: [], hidden: [], recent: [], remember: true, levels: {} })),
    models: vi.fn(async () => []), setThinking: vi.fn(async () => {}), setModel: vi.fn(async () => ({ provider: 'Provider', id: 'model-id' })), onEvents: () => () => {},
  };
  (window as any).wmux = { piNative: bridge };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); disposePiPresentation(id);
  applyUserLocales(undefined); useStore.setState({ language: 'en' }); vi.useRealTimers(); vi.restoreAllMocks();
});

describe('Native Pi application-owned translations', () => {
  it('localizes chrome and known errors but preserves provider text and protocol model values', async () => {
    snapshot.error = 'Native Pi exited';
    await mount();
    expect(find('section.native-agent').getAttribute('aria-label')).toBe(localized('pi.title'));
    expect(find('.native-agent__busy').textContent).toBe(localized('pi.working'));
    expect(find('.native-agent__markdown').textContent?.trim()).toBe('Provider content: Stop / Native Pi exited');
    expect(find('.native-agent__model').textContent).toContain('Provider model');
    expect(container.textContent).toContain('Provider status: Stop');
    expect(container.textContent).toContain('Provider notification: Stop');
    expect(find('.native-agent__notice').textContent).toBe(localized('pi.error.exited'));
    await click(`[aria-label="${localized('pi.selectThinking')}"]`);
    expect(button(localized('pi.thinking.high'))).toBeDefined();
    expect(button('future-level')).toBeDefined();
    await click('[role="option"][aria-selected="true"]');
    expect(bridge.setThinking).toHaveBeenCalledWith(id, 'high', expect.objectContaining({ generation: 'g', conversation: 'g' }));
    await click(`[aria-label="${localized('pi.selectModel')}"]`);
    expect(find('input[type="search"]').getAttribute('placeholder')).toBe(localized('pi.filterModels'));
    expect(document.body.textContent).toContain(localized('pi.noModels'));
    const t = makeT('test-pi');
    expect(piErrorText("Error: Error invoking remote method 'pi-native:start': Error: Native Pi exited", t)).toBe(localized('pi.error.exited'));
    expect(piErrorText("Error invoking remote method 'pi-native:start': Error: Native Pi startup timed out after an extension dialog", t)).toBe(localized('pi.error.startupDialogTimeout'));
    expect(piErrorText('Error: Provider failure $& at /raw/path', t)).toBe('Error: Provider failure $& at /raw/path');
    expect(piErrorText('Native Pi exited: raw diagnostic', t)).toBe('Native Pi exited: raw diagnostic');
    expect(piErrorText(en['pi.error.launcherMissing'], t)).toBe(localized('pi.error.launcherMissing'));
    expect(piErrorText(en['pi.questions.error.deliveryUnknown'], t)).toBe(localized('pi.questions.error.deliveryUnknown'));
  });

  it('localizes known notification kinds without changing provider text or unknown kinds', async () => {
    snapshot.projection.notifications = [
      { id: 'info', kind: 'info', message: 'Provider info' },
      { id: 'warning', kind: 'warning', message: 'Provider warning' },
      { id: 'error', kind: 'error', message: 'Provider error' },
      { id: 'unknown', kind: '__proto__', message: 'Provider future kind' },
    ];
    const raw = structuredClone(snapshot.projection.notifications);
    await mount();
    expect(Array.from(container.querySelectorAll('.native-agent__log .native-agent__info:not([data-kind="info"])'), el => el.textContent)).toEqual([
      '[L] Warning: Provider warning', '[L] Error: Provider error', '__proto__: Provider future kind',
    ]);
    expect(find('.native-agent__log .native-agent__info').textContent).toBe('Provider info');
    expect(snapshot.projection.notifications).toEqual(raw);
  });

  it('localizes only the exact wmux-ask queued-message warning at render time', async () => {
    const message = 'Pi still has queued messages. If you stopped Pi, send a message to resume before switching branches.';
    snapshot.projection.notifications = [
      { id: 'known', kind: 'warning', message },
      { id: 'provider', kind: 'warning', message: `${message} Provider diagnostic` },
      { id: 'other-kind', kind: 'info', message },
    ];
    const raw = structuredClone(snapshot.projection.notifications);
    await mount();
    expect(Array.from(container.querySelectorAll('.native-agent__log [data-kind="warning"]'), el => el.textContent)).toEqual([
      `[L] Warning: ${localized('pi.questions.error.queuedMessages')}`, `[L] Warning: ${message} Provider diagnostic`,
    ]);
    expect(find('.native-agent__info[data-kind="info"]').textContent).toBe(message);
    await act(async () => useStore.setState({ language: 'en' }));
    expect(find('.native-agent__info[data-kind="warning"]').textContent).toBe(`Warning: ${message}`);
    expect(snapshot.projection.notifications).toEqual(raw);
  });

  it('labels the Pi queue for screen readers without adding visible status text', async () => {
    snapshot.projection.queuedMessages = ['Check the tests'];
    await mount();
    const queue = find('.native-steers[role="status"]');
    expect(queue.getAttribute('aria-label')).toBe(localized('pi.queuedMessages'));
    expect(queue.textContent).toBe('Check the tests');
  });

  it('explains retained images after extension handling, then expires the translated notice', async () => {
    vi.useFakeTimers();
    snapshot.projection.busy = false;
    const file = new File(['image'], 'image.png', { type: 'image/png' });
    const state = piPresentation(id);
    state.draft = 'Keep the original prompt';
    state.screenshots = [{ file, offset: 0 }];
    vi.mocked(bridge.prompt).mockResolvedValueOnce('handled');
    await mount();
    await press(find('.native-agent__composer [role="textbox"]'), 'Enter');
    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(state.draft).toBe('Keep the original prompt');
    expect(state.screenshots?.[0].file).toBe(file);
    expect(container.textContent).toContain(localized('pi.imagesHandled'));
    await act(async () => useStore.setState({ language: 'en' }));
    expect(container.textContent).toContain(en['pi.imagesHandled']);
    await act(async () => vi.advanceTimersByTime(3501));
    expect(container.textContent).not.toContain(en['pi.imagesHandled']);
  });

  it('keeps provider errors visible even if they look like acceptance notices', async () => {
    vi.useFakeTimers();
    snapshot.projection.busy = false;
    await mount();
    const editor = find<HTMLTextAreaElement>('.native-agent__composer textarea');
    vi.mocked(bridge.prompt).mockRejectedValueOnce(Error('Accepted: provider diagnostic $&'));
    await input(editor, 'Try again'); await press(editor, 'Enter');
    await act(async () => vi.advanceTimersByTime(5000));
    expect(container.textContent).toContain('Accepted: provider diagnostic $&');
  });

  it('localizes dialog controls and acknowledgement without changing provider titles or answers', async () => {
    vi.useFakeTimers();
    snapshot.projection.dialogs = [{ id: 'confirm', method: 'confirm', title: 'Provider question', message: 'Provider explanation' }];
    await mount();
    expect(find('.native-agent__dialog').getAttribute('aria-label')).toBe('Provider question');
    expect(container.textContent).toContain('Provider explanation');
    await act(async () => button(localized('pi.dialog.yes')).click());
    expect(bridge.dialog).toHaveBeenCalledWith(id, 'g', 'confirm', { confirmed: true });
    expect(container.textContent).toContain(localized('pi.dialog.responseSent'));
    await act(async () => useStore.setState({ language: 'en' }));
    expect(container.textContent).toContain(en['pi.dialog.responseSent']);
    await act(async () => vi.advanceTimersByTime(3501));
    expect(container.textContent).not.toContain(en['pi.dialog.responseSent']);
  });

  it('localizes questions and previews while Escape uses the structural composer and answers retain raw data', async () => {
    snapshot.projection.questions = [{ id: 'q', label: 'Provider tab', prompt: 'Provider prompt', options: [{ id: 'one', label: 'Provider choice $&' }], preview: { html: '<b>Provider HTML</b>', display: 'panel' } }];
    await mount();
    expect(container.textContent).toContain('[L] 0 / 1 answered');
    expect(find('.native-questions__tabs button').textContent).toBe('Provider tab');
    await click('[data-note]');
    const note = find<HTMLTextAreaElement>('.pi-questions__note textarea');
    expect(note.getAttribute('aria-label')).toBe('[L] Feedback on Provider choice $&');
    await input(note, 'Provider feedback $&');
    await press(note, 'Escape');
    const choice = find<HTMLInputElement>('.native-questions__options input');
    await press(choice, 'Escape');
    expect(document.activeElement).toBe(find('.native-agent__composer textarea'));
    expect(document.activeElement?.getAttribute('aria-label')).toBe(localized('pi.messagePi'));
    await click('[data-question-preview]');
    expect(find('.pi-questions__panel').getAttribute('aria-label')).toBe(localized('pi.questions.previewPanel'));
    expect(find('.pi-question-preview').getAttribute('aria-description')).toBe(localized('pi.questions.previewDescription'));
    expect(document.body.textContent).toContain(localized('pi.questions.previewUnavailable'));
    await click(`[aria-label="${localized('pi.questions.closePanel')}"]`);
    await act(async () => choice.click());
    await click('.native-questions__send');
    expect(bridge.answerQuestions).toHaveBeenCalledWith(id, 'g', 'g', [{ requestId: 'q', selected: ['one'], optionNotes: [{ id: 'one', note: 'Provider feedback $&' }] }]);
    expect(find('.native-steers--queued').textContent).toBe('Provider choice $& · Provider feedback $&');
    expect(find('.native-agent__notice')).toBeNull();
    snapshot.projection.questions = [{ id: 'q2', label: 'New', prompt: 'Question', options: [{ id: 'one', label: 'Try again' }] }];
    await act(async () => root.render(null)); await mount();
    vi.mocked(bridge.answerQuestions).mockRejectedValueOnce(Error('Provider failure $&'));
    await click('.native-questions__options input'); await click('.native-questions__send');
    expect(find<HTMLInputElement>('.native-questions__options input').checked).toBe(true);
    expect(container.textContent).toContain('[L] Error: Provider failure $& — no automatic retry.');
  });

  it('localizes subagent observations and image controls without changing their content', async () => {
    snapshot.projection.subagents = [{ id: 'child', name: 'Provider child $&', status: 'accepted', prompt: 'Provider task', result: 'Provider result', toolUses: 3 }];
    snapshot.projection.entries = [{ id: 'img', complete: true, message: { role: 'toolResult', content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] } }];
    await mount();
    expect(find('.native-agent__entry img').getAttribute('alt')).toBe(localized('pi.image.output'));
    await click(`[aria-label="${localized('pi.image.viewFullSize')}"]`);
    expect(find('dialog').getAttribute('aria-label')).toBe(localized('pi.image.fullSize'));
    await click(`[aria-label="${localized('pi.image.close')}"]`);
    await click('button.native-agent__subagent-summary'); await click('button.native-agent__subagent-row');
    expect(find('.native-agent__child h3').textContent).toBe('[L] Provider child $& · details / results');
    expect(find('.native-agent__child').textContent).toContain(localized('pi.subagents.liveUnavailable'));
    expect(find('.native-agent__child').textContent).toContain('Provider task');
    expect(find('.native-agent__child').textContent).toContain('Provider result');
    expect(find('.native-agent__child').textContent).toContain('[L] 3 tool uses');
  });

  it('localizes missing subagent names and structured turn limits, not matching provider literals', async () => {
    snapshot.projection.subagents = [
      { id: 'unnamed', status: 'completed', turnLimit: true, activity: 'Wrapped up at turn limit' },
      { id: 'provider', name: 'Agent', status: 'active' },
    ];
    const raw = structuredClone(snapshot.projection.subagents);
    await mount(); await click('button.native-agent__subagent-summary'); await click('button.native-agent__subagent-completed');
    expect(Array.from(container.querySelectorAll('.native-agent__subagent-name'), el => el.textContent).sort()).toEqual(['Agent', localized('pi.subagents.fallbackName')]);
    await click('[aria-label="[L] Open [L] Subagent"]');
    expect(find('.native-agent__child h3').textContent).toBe('[L] [L] Subagent · details / results');
    expect(Array.from(container.querySelectorAll('.native-agent__child p'), el => el.textContent)).toContain('Wrapped up at turn limit');
    expect(find('.native-agent__child').textContent).toContain(localized('pi.subagents.turnLimit'));
    await act(async () => useStore.setState({ language: 'en' }));
    expect(find('.is-selected .native-agent__subagent-name').textContent).toBe('Subagent');
    expect(find('.native-agent__child h3').textContent).toBe('Subagent · details / results');
    expect(snapshot.projection.subagents).toEqual(raw);
  });

  it('localizes generated summaries, not persisted question payloads or literal placeholder-like provider content', () => {
    const t = makeT('test-pi');
    expect(rawPiText({ id: 'bash', complete: true, message: { role: 'bashExecution', command: 'pwd', output: '/provider/path', exitCode: 0, cancelled: true } }, t)).toBe('$ pwd\n/provider/path\n[L] Exit code: 0\n[L] Cancelled');
    const payload = `WMUX answers g\n${JSON.stringify({ answers: [{ question: 'Provider question', selected: [{ label: 'Provider choice' }], optionNotes: [{ label: 'Provider $& {note}', note: 'Raw $& note' }] }] })}`;
    expect(piAnswersText(payload, t)).toBe('[L] Answers\n\nProvider question\nProvider choice\n[L] Note on Provider $& {note}: Raw $& note');
    expect(payload).toMatch(/^WMUX answers g\n/);
  });
});
