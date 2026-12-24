import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createStore } from 'zustand/vanilla';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSettingsSlice, type SettingsSlice } from '../../src/renderer/store/settings-slice';
import { UPDATE_PREFS_KEY } from '../../src/shared/update-prefs';

const prefs = vi.hoisted(() => ({ autoCheck: true }));
const update = vi.hoisted(() => ({ phase: 'ready', version: '9.0.0', percent: 100 }));
vi.mock('../../src/renderer/store', () => ({
  useStore: (selector: (s: unknown) => unknown) => selector({ updatePrefs: prefs }),
}));
vi.mock('../../src/renderer/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('../../src/renderer/hooks/useUpdate', () => ({
  useUpdate: () => ({ supported: true, update: { version: '9.0.0' }, state: update, trigger: vi.fn() }),
}));
import UpdateBadge from '../../src/renderer/components/Titlebar/UpdateBadge';

afterEach(() => { vi.unstubAllGlobals(); });

describe('update preference UI', () => {
  it.each(['idle', 'checking', 'downloading', 'ready', 'error'])('hides the entire badge while off, including %s state', (phase) => {
    update.phase = phase;
    prefs.autoCheck = false;
    expect(renderToStaticMarkup(React.createElement(UpdateBadge))).toBe('');
    prefs.autoCheck = true;
    expect(renderToStaticMarkup(React.createElement(UpdateBadge))).toContain('titlebar__update-badge');
  });

  it('defaults on and persists the opt-out as its own settings block', () => {
    const save = vi.fn();
    vi.stubGlobal('window', { wmux: { settings: { set: save } } });
    const store = createStore<SettingsSlice>()(createSettingsSlice);
    expect(store.getState().updatePrefs.autoCheck).toBe(true);
    save.mockClear();
    store.getState().setUpdatePrefs({ autoCheck: false });
    expect(store.getState().updatePrefs.autoCheck).toBe(false);
    expect(save).toHaveBeenLastCalledWith(UPDATE_PREFS_KEY, { autoCheck: false });
    store.getState().setUpdatePrefs({ autoCheck: true });
    expect(save).toHaveBeenLastCalledWith(UPDATE_PREFS_KEY, { autoCheck: true });
  });
});
