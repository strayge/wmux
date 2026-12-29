// @vitest-environment jsdom
import React, { act } from 'react';
import { disposePiPresentation } from '../../src/renderer/utils/pi-native-presentation';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexControls, CodexRequests } from '../../src/renderer/components/CodexNative/CodexControls';
import type { CodexBridge, CodexRequest, CodexSnapshot } from '../../src/shared/codex-native-state';
import { nativeModelKey } from '../../src/shared/native-model-preferences';

vi.mock('../../src/renderer/i18n', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/renderer/i18n')>(), useBuiltinT: () => (key: string) => ({
    'codex.requestIdentity': 'Request: {token}', 'codex.requestThread': 'Thread: {thread}', 'codex.requestTurn': 'Turn: {turn}',
    'codex.contextUsage': 'Context: {used} / {total} ({percent}%)',
    'pi.thinking.high': 'high', 'pi.thinking.low': 'low',
    'codex.responseFailed': 'Response failed: {error}. Nothing was retried automatically.',
  } as Record<string, string>)[key] ?? key,
}));
const snapshot = (): CodexSnapshot => ({
  surfaceId: 'surf-codex', generation: 'generation-1', seq: 0, phase: 'live', sessionId: 'parent',
  target: { host: 'darwin', cwd: '/fixture' },
  projection: { entries: [], subagents: [], requests: [], threadId: 'parent', model: 'model-a', effort: 'low', sandbox: 'danger-full-access', approvalPolicy: 'never', reviewer: 'user' },
});
const approval = (token = 'token-1'): CodexRequest => ({ token, threadId: 'child', turnId: 'turn-1', kind: 'command', detail: 'command\n<script>not HTML</script>\n' + 'full detail '.repeat(400), reason: 'Reason with <b>literal markup</b>', canAllow: true });
const questions = (token = 'questions-1'): CodexRequest => ({ token, threadId: 'parent', turnId: 'turn-1', kind: 'questions', isBlocking: true, questions: [
  { id: 'choice', header: 'Choose', question: 'Choose a destination', options: [{ label: 'One', description: 'First description' }, { label: 'Two', description: 'Second description' }], other: true, secret: false },
  { id: 'secret', header: 'Credential', question: 'Supply a secret', options: [], other: false, secret: true },
] });
const deferred = <T,>() => {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
let root: Root, container: HTMLDivElement, current: CodexSnapshot, bridge: CodexBridge;
const onPending = vi.fn();
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(node => node.getAttribute('aria-label') === label || node.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());
const render = (visible = true) => act(async () => root.render(React.createElement('section', { className: 'native-agent' },
  React.createElement(CodexRequests, { snapshot: current, bridge, visible }),
  React.createElement('textarea', { 'aria-label': 'composer', defaultValue: 'Retain composer draft' }),
  React.createElement(CodexControls, { snapshot: current, bridge, visible, stopSlot: document.body, onPending }))));
async function input(selector: string, value: string) {
  await act(async () => {
    const node = find<HTMLInputElement>(selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  current = snapshot(); onPending.mockClear();
  bridge = {
    start: vi.fn(async () => current), attach: vi.fn(async () => current), onEvents: vi.fn(() => () => {}), stop: vi.fn(async () => {}),
    prompt: vi.fn(async () => {}), abort: vi.fn(async () => {}), respond: vi.fn(async () => {}),
    configure: vi.fn(async () => {}), switchThread: vi.fn(async () => {}),
    modelPreferences: vi.fn(async () => ({ favorites: [], hidden: [], recent: [], remember: true, levels: {} })),
    models: vi.fn(async () => [
      { id: 'model-a', name: 'Model A', efforts: ['low', 'high'], defaultEffort: 'low' },
      { id: 'model-b', name: 'Model B', efforts: ['medium', 'high'], defaultEffort: 'medium' },
    ]),
  };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); disposePiPresentation(current.surfaceId); vi.restoreAllMocks(); });

describe('Codex request controls', () => {
  it('arrives without focus changes, requires deliberate answers, masks secrets and never changes the composer', async () => {
    await render(); find('[aria-label="composer"]').focus();
    current = { ...current, projection: { ...current.projection, turnId: 'turn-1', requests: [questions()] } }; await render();
    expect(document.activeElement).toBe(find('[aria-label="composer"]'));
    expect(button('codex.sendAnswers').disabled).toBe(true);
    await act(async () => find<HTMLInputElement>('.native-questions__bar input').click());
    await click('pi.questions.next');
    await input('[type="password"]', 'secret-value');
    expect(container.textContent).not.toContain('secret-value');
    expect(find<HTMLInputElement>('[type="password"]').autocomplete).toBe('off');
    await act(async () => find('[type="password"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(bridge.respond).not.toHaveBeenCalled();
    expect(button('codex.sendAnswers').disabled).toBe(false);
    await click('codex.sendAnswers');
    expect(bridge.respond).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'questions-1', { answers: [{ id: 'choice', value: 'One' }, { id: 'secret', value: 'secret-value' }] });
    expect(find('[type="password"]')).toBeNull();
    expect(find('.native-questions')).toBeNull();
    expect(find('.native-steers--queued').textContent).toBe('One · ••••');
    expect(container.textContent).not.toContain('secret-value');
    expect(find<HTMLTextAreaElement>('[aria-label="composer"]').value).toBe('Retain composer draft');
  });
  it('shows one request at a time, retaining drafts on failure and advancing when main removes the answer', async () => {
    const first = questions(), next = questions('questions-2');
    current.projection.requests = [first, next]; await render();
    expect(container.querySelectorAll('.native-questions')).toHaveLength(1);
    expect(container.querySelector('[data-request-token="questions-2"]')).toBeNull();
    expect(container.querySelector('input:checked')).toBeNull();
    await act(async () => find<HTMLInputElement>('.native-questions__custom input').click());
    await input('[type="text"]', 'Alternative'); await click('pi.questions.next'); await input('[type="password"]', 'password');
    vi.mocked(bridge.respond).mockRejectedValueOnce(Error('offline'));
    await click('codex.sendAnswers');
    expect(find('[role="alert"]').textContent).toContain('offline');
    expect(find<HTMLInputElement>('[type="password"]').value).toBe('password');
    expect(container.querySelector('[data-request-token="questions-2"]')).toBeNull();
    const pending = deferred<void>(); vi.mocked(bridge.respond).mockReturnValueOnce(pending.promise);
    await click('codex.sendAnswers');
    expect(bridge.respond).toHaveBeenLastCalledWith('surf-codex', 'generation-1', 'questions-1', { answers: [{ id: 'choice', value: 'Alternative' }, { id: 'secret', value: 'password' }] });
    expect(container.querySelector('[data-request-token="questions-2"]')).toBeNull();
    expect(find('.native-steers--queued').textContent).toBe('Alternative · ••••');
    await render(false); await render();
    expect(find('.native-steers--queued').textContent).toBe('Alternative · ••••');
    expect(find('.native-questions')).toBeNull(); expect(container.textContent).not.toContain('password');
    current = { ...current, projection: { ...current.projection, requests: [next] } }; await render();
    expect(find('.native-steers--queued')).toBeNull();
    expect(container.querySelectorAll('.native-questions')).toHaveLength(1);
    expect(find('.codex-native__question-request').dataset.requestToken).toBe('questions-2');
    expect(find<HTMLInputElement>('[type="password"]').value).toBe('');
    expect(container.querySelector('input:checked')).toBeNull();
    await act(async () => find<HTMLInputElement>('.native-questions__bar input').click());
    await act(async () => pending.resolve());
    expect(find<HTMLInputElement>('.native-questions__bar input').checked).toBe(true);
  });
  it('temporarily replaces an optional draft with one blocking request, without sharing secrets or accepting a double click', async () => {
    const optional = questions('optional');
    if (optional.kind !== 'questions') throw Error('Expected questions');
    optional.isBlocking = false;
    current.projection.requests = [optional]; await render();
    await click('Credential'); await input('input[type=password]', 'private');
    const update = async (...requests: CodexRequest[]) => {
      current = { ...current, projection: { ...current.projection, requests } }; await render();
      expect(container.querySelectorAll('[data-request-token]')).toHaveLength(1);
    };
    await update(optional, approval(), questions('blocking'));
    expect(container.querySelector('input[type=password]')).toBeNull();
    expect(find('[data-request-token]').dataset.requestToken).toBe('token-1');
    await act(async () => {
      for (const decision of ['codex.allow', 'codex.decline']) button(decision).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
    });
    expect(bridge.respond).not.toHaveBeenCalled();
    await click('codex.decline');
    await update(optional, questions('blocking'));
    expect(find('[data-request-token]').dataset.requestToken).toBe('blocking');
    expect(find<HTMLInputElement>('input[type=password]').value).toBe('');
    await update(optional);
    expect(find('[data-request-token]').dataset.requestToken).toBe('optional');
    expect(find<HTMLInputElement>('input[type=password]').value).toBe('private');
    expect(find('[aria-pressed=true]').textContent).toContain('Credential');
    expect(bridge.respond).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'token-1', { decision: 'decline' });
  });
  it('promotes a queued child request after withdrawal without inheriting the previous panel state', async () => {
    const child = questions('child-token');
    if (child.kind !== 'questions') throw Error('Expected questions');
    child.threadId = 'child'; child.isBlocking = false;
    child.questions[0].other = false; child.questions[0].question = '**Literal** <b>choice</b>';
    current.projection.requests = [questions(), child]; await render();
    const key = (node: Element, key: string) => act(async () => { node.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key })); });
    await key(find('.native-questions__handle'), 'ArrowUp');
    await click('pi.questions.collapse');
    expect(container.querySelector('[data-request-token="child-token"]')).toBeNull();
    current = { ...current, projection: { ...current.projection, requests: [child] } }; await render();
    const second = find('.native-questions');
    expect(second.hasAttribute('data-manual')).toBe(false);
    expect(second.querySelector<HTMLElement>('.native-questions__expanded')!.hidden).toBe(false);
    expect(second.querySelector('.native-questions__prompt')?.textContent).toBe(child.questions[0].question);
    expect(second.closest('section')?.querySelector('.codex-native__source')?.textContent).toContain('child');
    await key(second, 'c'); await key(second, 'n'); expect(second.querySelector('input:checked,[data-note],input[type=text]')).toBeNull();
    await key(second, '2'); await key(second, 'ArrowRight');
    expect(second.querySelector('[aria-pressed=true]')?.textContent).toBe('Credential');
    await input('[data-request-token="child-token"] input[type=password]', '  exact secret  ');
    await act(async () => second.querySelector<HTMLButtonElement>('[data-fold]')!.click());
    expect(second.querySelector<HTMLElement>('.native-questions__expanded')!.hidden).toBe(true);
    expect(container.textContent).not.toContain('exact secret');
    await act(async () => second.querySelector<HTMLButtonElement>('.native-questions__collapsed')!.click());
    await key(second, 'ArrowLeft');
    expect(second.querySelector<HTMLInputElement>('input[type=password]')!.value).toBe('  exact secret  ');
    expect(bridge.respond).not.toHaveBeenCalled();
    await act(async () => second.querySelector<HTMLButtonElement>('.native-questions__send')!.click());
    expect(bridge.respond).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'child-token', { answers: [
      { id: 'choice', value: 'Two' }, { id: 'secret', value: '  exact secret  ' },
    ] });
  });
  it('drops paths into free text and Other only, never secrets or submitted requests', async () => {
    const request = questions();
    if (request.kind !== 'questions') throw Error('Expected questions');
    request.questions.push({ id: 'free', header: 'Notes', question: 'More?', options: [], other: false, secret: false });
    current.projection.requests = [request];
    const getPathForFile = vi.fn().mockReturnValueOnce('/tmp/bad\nname').mockReturnValueOnce('/tmp/a.png').mockReturnValueOnce('/tmp/b.png');
    vi.stubGlobal('wmux', { shell: { getPathForFile } });
    try {
      await render();
      await act(async () => document.querySelectorAll<HTMLInputElement>('.native-questions__bar input')[2].click());
      const [other, free] = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
      const secret = find<HTMLInputElement>('input[type="password"]');
      const drop = async (el: HTMLInputElement) => {
        const event = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: { files: [new File([], 'photo.png')] } });
        await act(async () => { el.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(true);
      };
      await drop(secret); expect(getPathForFile).not.toHaveBeenCalled(); expect(secret.value).toBe('');
      await drop(other); expect(other.value).toBe(''); expect(find('[role="alert"]').textContent).toBe('explorer.error.invalid_path');
      await input('[type="text"]', 'Compare'); expect(container.querySelector('[role="alert"]')).toBeNull();
      await drop(other); await drop(free);
      expect(free.value).toBe(''); expect(getPathForFile).toHaveBeenCalledTimes(2);
      await click('Notes'); await drop(free); await click('Credential');
      expect(bridge.respond).not.toHaveBeenCalled();
      await input('[type="password"]', 'secret'); await click('codex.sendAnswers');
      expect(bridge.respond).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'questions-1', { answers: [
        { id: 'choice', value: 'Compare /tmp/a.png' }, { id: 'secret', value: 'secret' }, { id: 'free', value: '/tmp/b.png' },
      ] });
      expect(find('[type="text"]')).toBeNull(); expect(getPathForFile).toHaveBeenCalledTimes(3);
      expect(find('.native-steers--queued').textContent).toBe('Compare /tmp/a.png · •••• · /tmp/b.png');
    } finally { vi.unstubAllGlobals(); }
  });
  it('shows full literal details and child identity, with separate explicit allow and decline actions', async () => {
    const request = approval(); current.projection.requests = [request]; await render();
    expect(find('.codex-native__request').textContent).toContain(request.kind === 'command' ? request.detail : '');
    expect(find('.codex-native__identity').textContent).toContain('codex.requestChild');
    expect(find('.codex-native__identity').textContent).toContain('Request: token-1');
    expect(find('.codex-native__identity').textContent).toContain('Thread: child');
    expect(find('.codex-native__identity').textContent).toContain('Turn: turn-1');
    expect(document.querySelector('script,b,form')).toBeNull();
    await act(async () => find('.codex-native__request').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(bridge.respond).not.toHaveBeenCalled();
    await click('codex.decline');
    expect(bridge.respond).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'token-1', { decision: 'decline' });
    current = { ...current, projection: { ...current.projection, requests: [approval('token-2')] } }; await render(); await click('codex.allow');
    expect(bridge.respond).toHaveBeenLastCalledWith('surf-codex', 'generation-1', 'token-2', { decision: 'allow' });
    current = { ...current, projection: { ...current.projection, requests: [{ ...approval('token-3'), canAllow: false } as CodexRequest] } }; await render();
    expect(button('codex.allow').disabled).toBe(true); expect(button('codex.decline').disabled).toBe(false);
  });
  it('does not replay failed responses and ignores late feedback after request or generation changes', async () => {
    const response = deferred<void>(); vi.mocked(bridge.respond).mockReturnValueOnce(response.promise);
    current.projection.requests = [approval()]; await render(); await click('codex.allow');
    expect(button('codex.allow').disabled).toBe(true); await click('codex.allow'); expect(bridge.respond).toHaveBeenCalledTimes(1);
    await act(async () => response.reject(Error('offline')));
    expect(find('[role="alert"]').textContent).toBe('Response failed: offline. Nothing was retried automatically.');
    await render(); expect(bridge.respond).toHaveBeenCalledTimes(1);
    const late = deferred<void>(); vi.mocked(bridge.respond).mockReturnValueOnce(late.promise); await click('codex.decline');
    current = { ...current, generation: 'generation-2' }; await render();
    await act(async () => late.reject(Error('old failure')));
    expect(document.querySelector('[role="alert"]')).toBeNull(); expect(button('codex.allow').disabled).toBe(false);
  });
  it('labels permission grants as turn-scoped and redacts secret answers from response errors', async () => {
    current.projection.requests = [{ ...approval(), kind: 'permissions' } as CodexRequest]; await render();
    await click('codex.allowTurn'); expect(bridge.respond).toHaveBeenLastCalledWith('surf-codex', 'generation-1', 'token-1', { decision: 'allow' });
    current = { ...current, projection: { ...current.projection, requests: [questions()] } }; await render();
    await act(async () => find<HTMLInputElement>('.native-questions__bar input').click()); await click('Credential'); await input('[type="password"]', 'private-value');
    vi.mocked(bridge.respond).mockRejectedValueOnce(Error('Rejected private-value')); await click('codex.sendAnswers');
    expect(find('[role="alert"]').textContent).toContain('Rejected ••••'); expect(container.textContent).not.toContain('private-value');
  });
  it('discards drafts on hide, generation, request-detail and thread changes', async () => {
    current.projection.requests = [questions()]; await render(); await input('[type="password"]', 'do-not-keep');
    await render(false); expect(document.querySelector('[type="password"]')).toBeNull(); await render(); expect(find<HTMLInputElement>('[type="password"]').value).toBe('');
    await input('[type="password"]', 'old-generation'); current = { ...current, generation: 'generation-2' }; await render(); expect(find<HTMLInputElement>('[type="password"]').value).toBe('');
    await input('[type="password"]', 'old-question');
    const changed = questions(); if (changed.kind === 'questions') changed.questions[0].question = 'Different question';
    current = { ...current, projection: { ...current.projection, requests: [changed] } }; await render(); expect(find<HTMLInputElement>('[type="password"]').value).toBe('');
    await input('[type="password"]', 'old-thread'); current = { ...current, projection: { ...current.projection, threadId: 'different-thread' } }; await render(); expect(find<HTMLInputElement>('[type="password"]').value).toBe('');
  });
});

describe('Codex session controls', () => {
  it('shares the compact native footer without a configuration row or standalone new-session button', async () => {
    await render();
    const toolbar = find('.native-agent__controls');
    expect(toolbar.firstElementChild?.textContent).toBe('macOS · /fixture');
    expect([...toolbar.querySelectorAll('button')].map(node => node.getAttribute('aria-label'))).toEqual(['Open folder: /fixture', 'codex.selectModel', 'codex.selectEffort']);
    expect(toolbar.nextElementSibling?.classList.contains('native-agent__statuses')).toBe(true);
    expect(container.querySelector('details')).toBeNull();
    expect(container.textContent).not.toContain('danger-full-access');
    expect(bridge.attach).not.toHaveBeenCalled(); expect(bridge.start).not.toHaveBeenCalled(); expect(bridge.models).not.toHaveBeenCalled(); expect(bridge.configure).not.toHaveBeenCalled(); expect(bridge.switchThread).not.toHaveBeenCalled();
  });
  it('fetches models only on demand and applies a compatible effort without optimistic selection', async () => {
    await render(); await click('codex.selectModel');
    expect(bridge.models).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1');
    await input('[type="search"]', 'Model B'); expect(document.querySelectorAll('.native-models__select')).toHaveLength(1);
    await click('Model B'); expect(bridge.configure).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'model-b', 'medium');
    expect(button('codex.selectModel').textContent).toBe('model-a');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click('codex.selectEffort');
    expect(Array.from(document.querySelectorAll('[role="option"]'), el => el.textContent)).toEqual(['high', 'low']);
    await click('high');
    expect(bridge.configure).toHaveBeenLastCalledWith('surf-codex', 'generation-1', 'model-a', 'high');
  });
  it('keeps only the latest catalog when switching pickers and restores the selected control focus', async () => {
    const old = deferred<Awaited<ReturnType<CodexBridge['models']>>>(); vi.mocked(bridge.models).mockReturnValueOnce(old.promise);
    await render(); await click('codex.selectModel');
    expect(onPending).toHaveBeenLastCalledWith(true);
    expect(find('[role="dialog"] [role="status"]').textContent).toBe('codex.loading');
    await click('codex.selectEffort');
    await act(async () => old.resolve([{ id: 'model-a', name: 'Stale', efforts: ['unsupported'] }]));
    expect(Array.from(document.querySelectorAll('[role="option"]'), el => el.textContent)).toEqual(['high', 'low']);
    await click('high');
    expect(document.activeElement).toBe(button('codex.selectEffort'));
    expect(bridge.configure).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'model-a', 'high');
  });
  it('does not turn a click on the current model into an explicit effort choice', async () => {
    await render(); await click('codex.selectModel');
    await input('[type="search"]', 'Model A'); await click('Model A');
    expect(bridge.configure).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
  it.each([['high', 'high'], ['unsupported', 'medium']])('restores a remembered effort only if compatible: %s', async (remembered, expected) => {
    const key = nativeModelKey('codex', 'model-b');
    vi.mocked(bridge.modelPreferences).mockResolvedValue({ favorites: [key], recent: [], hidden: [], remember: true, levels: { [key]: remembered } });
    await render(); await click('codex.selectModel');
    await act(async () => find<HTMLButtonElement>('.native-models__select').click());
    expect(bridge.configure).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'model-b', expected);
  });
  it('expires open selections when the observed model changes, and ignores old-generation fetches', async () => {
    await render(); await click('codex.selectModel');
    current = { ...current, projection: { ...current.projection, model: 'model-b', effort: 'high' } }; await render();
    expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(bridge.configure).not.toHaveBeenCalled();
    const old = deferred<Awaited<ReturnType<CodexBridge['models']>>>(); vi.mocked(bridge.models).mockReturnValueOnce(old.promise);
    await click('codex.selectModel'); current = { ...current, generation: 'generation-2' }; await render();
    await act(async () => old.resolve([{ id: 'stale', name: 'Stale', efforts: [] }]));
    expect(document.querySelector('[role="dialog"]')).toBeNull(); await click('codex.selectModel'); expect(document.body.textContent).not.toContain('Stale');
  });
  it('blocks session commands while configuration is pending', async () => {
    await render();
    const pending = deferred<void>(); vi.mocked(bridge.configure).mockReturnValueOnce(pending.promise);
    await click('codex.selectEffort'); await click('high');
    expect(onPending).toHaveBeenLastCalledWith(true);
    await act(async () => pending.resolve());
    expect(onPending).toHaveBeenLastCalledWith(false);
  });
  it('disables idle mutations while working or waiting and stops only the observed active turn', async () => {
    current.projection.turnId = 'turn-1'; await render();
    for (const label of ['codex.selectModel', 'codex.selectEffort']) expect(button(label).disabled).toBe(true);
    const abort = deferred<void>(); vi.mocked(bridge.abort).mockReturnValueOnce(abort.promise); await click('codex.stop'); await click('codex.stop');
    expect(bridge.abort).toHaveBeenCalledExactlyOnceWith('surf-codex', 'generation-1', 'turn-1');
    await act(async () => abort.resolve());
    current = { ...current, projection: { ...current.projection, turnId: undefined, requests: [approval()] } }; await render();
    expect(button('codex.selectModel').disabled).toBe(true);
  });
  it('reports mutation failures without replay and never transfers stale feedback to a new thread', async () => {
    vi.mocked(bridge.configure).mockRejectedValueOnce(Error('failed configuration')); await render(); await click('codex.selectEffort'); await click('high');
    expect(find('[role="alert"]').textContent).toBe('codex.actionFailed'); await render(); expect(bridge.configure).toHaveBeenCalledTimes(1);
    const late = deferred<void>(); vi.mocked(bridge.configure).mockReturnValueOnce(late.promise); await click('codex.selectEffort'); await click('high');
    current = { ...current, projection: { ...current.projection, threadId: 'new-thread' } }; await render();
    await act(async () => late.reject(Error('stale failure'))); expect(document.querySelector('[role="alert"]')).toBeNull();
  });
  it('renders context, rate limits, plan and feedback as inert text', async () => {
    current.projection.usage = { tokens: 100, contextWindow: 200 };
    current.projection.limits = [{ name: 'Five hour', usedPercent: 25, windowMinutes: 300, resetsAt: 1750000000 }];
    current.projection.plan = [{ step: '<img src=x onerror=alert(1)>', status: 'in_progress' }];
    current.projection.notice = '<script>notice</script>'; current.error = '<b>failure</b>'; await render();
    expect(find('.native-agent__statuses').lastElementChild).toBe(find('.native-agent__stats'));
    expect(find('.native-agent__context-meter > span').style.width).toBe('50%');
    expect(find('.codex-native__plan').textContent).toContain('<img src=x onerror=alert(1)>');
    expect(find('[role="alert"]').textContent).toBe('<b>failure</b>'); expect(document.querySelector('script,img,b')).toBeNull();
  });
});
