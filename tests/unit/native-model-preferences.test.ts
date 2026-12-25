// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nativeModelSettings } from '../../src/main/native-model-preferences';
import { nativeModelKey, type NativeModelChange } from '../../src/shared/native-model-preferences';
import NativeModelPicker from '../../src/renderer/components/NativeAgent/NativeModelPicker';
import { makeT } from '../../src/renderer/i18n/core';

const disk = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../src/main/settings-store', () => ({
  loadSettings: () => structuredClone(Object.fromEntries(disk)),
  saveSetting: (key: string, value: unknown) => !!disk.set(key, structuredClone(value)),
}));
const pi = nativeModelSettings('pi');
const models = [
  { provider: 'one', id: 'a/b', name: 'Alpha' }, { provider: 'one/a', id: 'b', name: 'Beta' },
  { provider: 'one', id: 'c', name: 'Charlie' }, { provider: 'two', id: 'd', name: 'Delta' },
];
const [alpha, beta, charlie] = models.map(m => nativeModelKey(m.provider, m.id));
const select = vi.fn();
let node: HTMLDivElement, root: Root;
const find = (selector: string) => node.querySelector<HTMLButtonElement>(selector)!;
const click = (selector: string) => act(async () => find(selector).click());
const names = () => [...node.querySelectorAll('.native-models__select .native-models__name')].map(e => e.textContent);
const filter = async (value: string) => act(async () => {
  const input = node.querySelector('input')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
async function mount(fail = false) {
  const modelPreferences = async (change?: NativeModelChange) => {
    if (fail) throw new Error('Unavailable');
    return change ? pi.changeModelPreference(change) : pi.modelPreferences();
  };
  await act(async () => root.render(React.createElement(NativeModelPicker, {
    t: makeT('en'), agent: 'pi', bridge: { modelPreferences }, models, current: m => m.id === 'a/b', select, loading: false,
  })));
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  disk.clear(); select.mockClear();
  node = document.createElement('div'); document.body.append(node); root = createRoot(node);
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); });

it('separates agent and provider identities, merges edits across windows and remembers only enabled levels', () => {
  const other = nativeModelSettings('pi');
  pi.recordModel(alpha, 'high'); other.recordModel(beta, 'low');
  pi.changeModelPreference({ kind: 'remember', enabled: false });
  other.recordModel(alpha, 'medium');
  expect(other.modelPreferences()).toMatchObject({ recent: [alpha, beta], levels: { [alpha]: 'high', [beta]: 'low' }, remember: false });
  expect(nativeModelSettings('codex').modelPreferences()).toMatchObject({ recent: [], levels: {}, remember: true });
  expect(() => pi.changeModelPreference({ kind: 'default', key: '__proto__', enabled: true })).toThrow('Invalid');
});

it('keeps favorites and recents distinct, searches inside collapsed providers, and restores expansion after filtering', async () => {
  pi.recordModel(beta); pi.recordModel(alpha);
  pi.changeModelPreference({ kind: 'favorite', key: alpha, enabled: true });
  await mount();
  expect(names()).toEqual(['Alpha', 'Beta']);
  expect([...node.querySelectorAll('.native-models__provider')].map(b => b.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
  await click('.native-models__provider');
  expect(names()).toEqual(['Alpha', 'Beta', 'Charlie']);
  await filter('two DEL'); expect(names()).toEqual(['Delta']);
  await filter(''); expect(names()).toEqual(['Alpha', 'Beta', 'Charlie']);
  await click('[aria-label="Add to favorites · one · c"]');
  expect(names()).toEqual(['Alpha', 'Charlie', 'Beta']);
  expect(pi.modelPreferences().favorites).toEqual([alpha, charlie]);
  expect(select).not.toHaveBeenCalled();
});

it('uses direct icon actions without switching chats, restores hidden models and keeps the footer minimal', async () => {
  pi.recordModel(alpha); await mount();
  expect(find('.native-models__footer').textContent).toBe('Hidden (0)');
  await click('.is-flag'); expect(pi.modelPreferences().defaultModel).toBe(alpha);
  expect(find('.is-hide').disabled).toBe(true);
  await click('[aria-label="Model preferences"]');
  await click('.native-models__settings button');
  expect(document.activeElement).toBe(find('input[type="search"]'));
  expect(pi.modelPreferences().defaultModel).toBeUndefined();
  await click('.is-hide'); expect(names()).toEqual([]);
  await click('.native-models__footer button');
  expect(find('.is-eye').textContent).toBe('');
  expect(find('.is-eye').getAttribute('aria-label')).toContain('Show model');
  await click('.is-eye'); await click('.native-models__footer button');
  expect(names()).toEqual(['Alpha']); expect(select).not.toHaveBeenCalled();
});

it('keeps the catalog usable without preferences and only submits a search with a query', async () => {
  await mount(true);
  expect(find('[role="alert"]')).toBeTruthy();
  const enter = () => act(async () => { find('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await enter(); expect(select).not.toHaveBeenCalled();
  await filter('beta'); expect(find('.is-star')).toBeNull();
  await enter(); expect(select).toHaveBeenCalledExactlyOnceWith(models[1], undefined);
});
