// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeHistory } from '../../src/renderer/components/NativeAgent/NativeHistory';
import type { NativeHistoryItem } from '../../src/shared/native-agent';

const locale = vi.hoisted(() => ({ language: 'en' }));
vi.mock('../../src/renderer/store', () => ({
  useStore: (select: (state: typeof locale) => unknown) => select(locale),
}));
vi.mock('../../src/renderer/i18n', () => ({
  useT: () => (key: string) => ({
    'native.history.title': 'Resume conversation', 'native.history.search': 'Search conversations',
    'native.history.current': 'Current folder', 'native.history.all': 'All folders',
    'native.history.more': 'Show more', 'native.history.empty': 'No conversations found',
    'native.history.failed': 'Could not load conversations', 'native.history.open': 'Already open',
    'pi.retry': 'Retry', 'pi.loading': 'Loading…',
  } as Record<string, string>)[key] ?? key,
}));

type Props = React.ComponentProps<typeof NativeHistory>;
const now = Date.UTC(2026, 10, 21, 12);
const item = (id: string, minutes: number, extra: Partial<NativeHistoryItem> = {}): NativeHistoryItem => ({
  id, title: `Conversation ${id}`, cwd: '/project', updatedAt: now - minutes * 60_000, ...extra,
});
function deferred() {
  let resolve!: (items: NativeHistoryItem[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<NativeHistoryItem[]>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let root: Root, container: HTMLDivElement, composer: HTMLTextAreaElement;
let load: ReturnType<typeof vi.fn<Props['load']>>, select: ReturnType<typeof vi.fn<Props['onSelect']>>;
let props: Props;
const render = (next: Partial<Props> = {}) => act(async () => {
  props = { ...props, ...next };
  root.render(React.createElement(NativeHistory, props));
});
const rows = () => [...container.querySelectorAll<HTMLButtonElement>('.native-history__item')];
const titles = () => rows().map(row => row.querySelector('.native-history__title')!.textContent);
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === text)!;
const click = (text: string) => act(async () => { button(text).click(); });
async function search(text: string) {
  await act(async () => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  locale.language = 'en';
  load = vi.fn(async () => []);
  select = vi.fn();
  props = { load, onSelect: select, pending: false };
  container = document.createElement('div');
  composer = document.createElement('textarea');
  document.body.append(container, composer);
  composer.focus();
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove(); composer.remove(); vi.restoreAllMocks();
});

describe('shared native history browser', () => {
  it('starts in the current folder, sorts newest first and renders safe titles and localized ages without moving focus', async () => {
    const malicious = item('literal', 2, { title: '<img src=x onerror=alert(1)>', openSurfaceId: 'surf-open' });
    load.mockResolvedValue([item('older', 120), malicious, item('recent', 1)]);
    await render();
    expect(load).toHaveBeenCalledExactlyOnceWith(false);
    expect(container.querySelector('h2')?.textContent).toBe('Resume conversation');
    expect(button('Current folder').getAttribute('aria-pressed')).toBe('true');
    expect(button('All folders').getAttribute('aria-pressed')).toBe('false');
    expect(titles()).toEqual(['Conversation recent', malicious.title, 'Conversation older']);
    expect(container.querySelector('img')).toBeNull();
    expect(rows()[1].querySelector('.native-history__open')?.textContent).toBe('Already open');
    expect(container.querySelector('.native-history__cwd')).toBeNull();
    expect(rows()[0].querySelector('time')?.textContent).toBe(new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' }).format(-1, 'minute'));
    expect(rows()[0].querySelector('time')?.dateTime).toBe(new Date(now - 60_000).toISOString());
    expect(document.activeElement).toBe(composer);
    locale.language = 'fr';
    await render();
    expect(rows()[1].querySelector('time')?.textContent).toBe(new Intl.RelativeTimeFormat('fr', { numeric: 'auto', style: 'short' }).format(-2, 'minute'));
    expect(load).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(composer);
    await act(async () => rows()[1].click());
    expect(select).toHaveBeenCalledExactlyOnceWith(malicious);
  });

  it('reveals five more at a time and searches every loaded title and folder before pagination', async () => {
    const catalog = Array.from({ length: 12 }, (_, index) => item(String(index), index, {
      ...(index === 11 ? { title: 'Release notes', cwd: '/special/folder' } : {}),
    }));
    load.mockResolvedValue(catalog);
    await render();
    expect(rows()).toHaveLength(5);
    await click('Show more'); expect(rows()).toHaveLength(10);
    await click('Show more'); expect(rows()).toHaveLength(12);
    expect(button('Show more')).toBeUndefined();
    await search('  RELEASE   special  ');
    expect(titles()).toEqual(['Release notes']);
    await search('missing');
    expect(rows()).toHaveLength(0);
    expect(container.textContent).toContain('No conversations found');
    await search('');
    expect(rows()).toHaveLength(5);
    expect(load).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(composer);
  });

  it('loads the selected scope, shows literal folders only for all folders and ignores out-of-order results', async () => {
    const first = deferred(), all = deferred(), latest = deferred();
    load.mockReturnValueOnce(first.promise).mockReturnValueOnce(all.promise).mockReturnValueOnce(latest.promise);
    await render();
    expect(container.textContent).toContain('Loading…');
    await click('All folders');
    expect(load).toHaveBeenLastCalledWith(true);
    await click('Current folder');
    expect(load).toHaveBeenLastCalledWith(false);
    await act(async () => first.resolve([item('stale-current', 0)]));
    await act(async () => all.reject(new Error('stale failure')));
    expect(rows()).toHaveLength(0);
    expect(container.textContent).not.toContain('Could not load conversations');
    await act(async () => latest.resolve([item('current', 2)]));
    expect(titles()).toEqual(['Conversation current']);
    const folder = '<b>/other/folder</b>';
    load.mockResolvedValue([item('other', 1, { cwd: folder })]);
    await click('All folders');
    expect(titles()).toEqual(['Conversation other']);
    expect(container.querySelector('.native-history__cwd')?.textContent).toBe(folder);
    expect(container.querySelector('b')).toBeNull();
    expect(button('All folders').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(composer);
  });

  it('clears rows while changing scope and resets the revealed page without discarding search text', async () => {
    load.mockResolvedValue(Array.from({ length: 8 }, (_, index) => item(String(index), index)));
    await render(); await search('conversation'); await click('Show more');
    const next = deferred(); load.mockReturnValueOnce(next.promise);
    await click('All folders');
    expect(rows()).toHaveLength(0);
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('conversation');
    await act(async () => next.resolve(Array.from({ length: 8 }, (_, index) => item(`all-${index}`, index))));
    expect(rows()).toHaveLength(5);
  });

  it('keeps failures inline, hides provider error details and retries the current scope, including synchronous failures', async () => {
    load.mockImplementationOnce(() => { throw new Error('private provider path'); });
    await render();
    expect(container.textContent).toContain('Could not load conversations');
    expect(container.textContent).not.toContain('private provider path');
    expect(container.querySelector('[role="alert"],[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(composer);
    load.mockResolvedValueOnce([item('retry', 5)]);
    await click('Retry');
    expect(load).toHaveBeenLastCalledWith(false);
    expect(titles()).toEqual(['Conversation retry']);
    expect(container.textContent).not.toContain('Could not load conversations');
    load.mockRejectedValueOnce(new Error('all folders failed'));
    await click('All folders');
    expect(container.textContent).toContain('Could not load conversations');
    await click('Retry');
    expect(load).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain('No conversations found');
  });

  it('leaves normal typing and keyboard navigation alone, with only conversation selection disabled while pending', async () => {
    load.mockResolvedValue([item('ready', 1)]);
    await render({ pending: true });
    expect(rows()[0].disabled).toBe(true);
    await act(async () => rows()[0].click());
    expect(select).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input')?.disabled).toBe(false);
    await search('ready'); expect(rows()).toHaveLength(1);
    expect(button('All folders').disabled).toBe(false);
    for (const target of [composer, container.querySelector('input')!]) {
      for (const key of ['a', '/', 'Enter', 'Tab', 'ArrowDown', 'Escape']) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(container.querySelector('[autofocus],[role="dialog"],[role="listbox"]')).toBeNull();
    await render({ pending: false });
    expect(document.activeElement).toBe(composer);
    expect(rows()[0].tabIndex).toBe(0);
    expect(rows()[0].type).toBe('button');
    await act(async () => rows()[0].click());
    expect(select).toHaveBeenCalledOnce();
  });

  it('ignores replaced loaders and results arriving after unmount or a new conversation mount', async () => {
    const old = deferred(), replacement = deferred(), afterUnmount = deferred();
    load.mockReturnValueOnce(old.promise);
    await render();
    const nextLoad = vi.fn(() => replacement.promise);
    await render({ load: nextLoad });
    await act(async () => old.resolve([item('old-provider', 0)]));
    expect(rows()).toHaveLength(0);
    await act(async () => replacement.resolve([item('new-provider', 1)]));
    expect(titles()).toEqual(['Conversation new-provider']);
    await render({ load: () => afterUnmount.promise });
    await act(async () => root.render(null));
    const newConversation = deferred();
    await render({ load: () => newConversation.promise });
    await act(async () => afterUnmount.resolve([item('unmounted', 0)]));
    expect(rows()).toHaveLength(0);
    expect(container.textContent).toContain('Loading…');
    await act(async () => newConversation.resolve([item('new-conversation', 1)]));
    expect(titles()).toEqual(['Conversation new-conversation']);
    expect(select).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(composer);
  });
});
