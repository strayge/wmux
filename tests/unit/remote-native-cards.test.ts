// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRosterEntry } from '../../src/shared/remote-console-protocol';
import type { WsClient } from '../../src/renderer/remote/ws-client';
import { AgentCard } from '../../src/renderer/remote/components/AgentCard';
import { Toasts } from '../../src/renderer/remote/components/Toasts';
import { AttachScreen } from '../../src/renderer/remote/screens/AttachScreen';
import { ConsoleScreen } from '../../src/renderer/remote/screens/ConsoleScreen';
import { createT } from '../../src/renderer/remote/i18n';

vi.mock('../../src/renderer/remote/components/TermView', () => ({
  TermView: ({ client, s }: { client: WsClient; s: string }) => {
    useEffect(() => { client.attach(s); return () => client.detach(); }, [client, s]);
    return createElement('div', { 'data-testid': 'terminal' });
  },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const t = createT('en');
let root: Root | undefined;
let host: HTMLDivElement;
function render(element: ReturnType<typeof createElement>): HTMLDivElement {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; });

const entry = (over: Partial<RemoteRosterEntry> = {}): RemoteRosterEntry => ({
  s: 'surf-00000000-0000-4000-8000-000000000001', desktopOnly: true,
  workspaceId: 'ws-1', workspaceTitle: 'Main', label: 'Native agent', kind: 'pi',
  state: 'blocked', stateSource: 'declared', done: false, blockedReason: 'Approval needed',
  choices: [{ id: 'yes', label: 'Approve' }], promptId: 7, answerPending: false, dwellMs: 1000,
  ...over,
});

describe('desktop-only remote cards', () => {
  it.each(['blocked', 'working', 'idle'] as const)('keeps %s status visible without open or answer actions', (state) => {
    const onOpen = vi.fn();
    const onAnswer = vi.fn();
    const el = render(createElement(AgentCard, { entry: entry({ state }), sinceRoster: 0, operator: true, t, onOpen, onAnswer }));
    expect(el.textContent).toContain(t.t('card.desktopOnly'));
    expect(el.textContent).toContain('Main');
    expect(el.querySelector(`.rc-card--${state}`)).not.toBeNull();
    expect(el.querySelector('button, a, [role="button"]')).toBeNull();
    act(() => el.querySelector<HTMLElement>('.rc-card__open')!.click());
    expect(onOpen).not.toHaveBeenCalled();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain(t.t('card.openToAnswer'));
  });

  it.each(['pi', 'codex'])('leaves terminal %s cards openable and answerable', (kind) => {
    const onOpen = vi.fn();
    const onAnswer = vi.fn();
    const el = render(createElement(AgentCard, { entry: entry({ kind, desktopOnly: false }), sinceRoster: 0, operator: true, t, onOpen, onAnswer }));
    act(() => el.querySelector<HTMLButtonElement>('.rc-card__open')!.click());
    act(() => el.querySelector<HTMLButtonElement>('.rc-choices__btn')!.click());
    expect(onOpen).toHaveBeenCalledWith(entry().s);
    expect(onAnswer).toHaveBeenCalledWith(entry().s, 'yes', 7);
  });

  it.each(['blocked', 'done'] as const)('keeps a native %s toast informational and dismissible', (kind) => {
    const onOpen = vi.fn();
    const onAnswer = vi.fn();
    const onDismiss = vi.fn();
    const el = render(createElement(Toasts, {
      toasts: [{ id: 1, kind, s: entry().s, label: 'Native agent' }], attached: null,
      roster: [entry()], operator: true, t, onOpen, onAnswer, onDismiss,
    }));
    expect(el.textContent).toContain(t.t('card.desktopOnly'));
    expect(el.querySelector('.rc-choices')).toBeNull();
    expect(el.querySelectorAll('button')).toHaveLength(1);
    act(() => el.querySelector<HTMLButtonElement>('button')!.click());
    expect(onDismiss).toHaveBeenCalledWith(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it.each(['pi', 'codex'])('retains terminal %s toast open and choice actions', (kind) => {
    const onOpen = vi.fn();
    const onAnswer = vi.fn();
    const el = render(createElement(Toasts, {
      toasts: [{ id: 1, kind: 'blocked', s: entry().s, label: kind }], attached: null,
      roster: [entry({ kind, desktopOnly: false })], operator: true, t, onOpen, onAnswer, onDismiss: vi.fn(),
    }));
    act(() => el.querySelector<HTMLButtonElement>('.rc-toast__body')!.click());
    act(() => el.querySelector<HTMLButtonElement>('.rc-choices__btn')!.click());
    expect(onOpen).toHaveBeenCalledWith(entry().s);
    expect(onAnswer).toHaveBeenCalledWith(entry().s, 'yes', 7);
  });

  it('does not mount a terminal or controls for a stale native attach/deep-link selection', () => {
    const client = { attach: vi.fn(), detach: vi.fn(), request: vi.fn() } as unknown as WsClient;
    const props = { client, s: entry().s, entry: entry(), status: 'ready' as const, operator: true,
      maxText: 1000, fontScale: 1, dark: true, t, onBack: vi.fn(), onAnswer: vi.fn(), onError: vi.fn() };
    const el = render(createElement(AttachScreen, props));
    expect(el.textContent).toContain(t.t('card.desktopOnly'));
    expect(el.querySelector('[data-testid="terminal"], textarea, .rc-keybar, .rc-choices')).toBeNull();
    expect(client.attach).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
    act(() => root!.render(createElement(AttachScreen, { ...props, entry: entry({ desktopOnly: false }) })));
    expect(client.attach).toHaveBeenCalledWith(entry().s);
    expect(el.querySelector('textarea')).not.toBeNull();
    act(() => root!.render(createElement(AttachScreen, props)));
    expect(client.detach).toHaveBeenCalledOnce();
    expect(el.querySelector('[data-testid="terminal"], textarea, .rc-keybar, .rc-choices')).toBeNull();
  });

  it('retains mark-all-seen for completed native cards', () => {
    const onSeen = vi.fn();
    const el = render(createElement(ConsoleScreen, { t, roster: [entry({ state: 'idle', done: true })], rosterReceived: true,
      rosterAt: Date.now(), status: 'ready', host: 'Computer', operator: true, pairedScope: 'operator',
      onOpen: vi.fn(), onAnswer: vi.fn(), onSeen, onPrefs: vi.fn() }));
    act(() => el.querySelector<HTMLButtonElement>('.rc-section__action')!.click());
    expect(onSeen).toHaveBeenCalledWith(entry().s);
  });
});
