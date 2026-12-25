import type { NativeAgent } from '../shared/native-agent';
import { nativeModelKey, type NativeModelChange, type NativeModelPreferences } from '../shared/native-model-preferences';
import { loadSettings, saveSetting } from './settings-store';

export const modelSettingsKeys = { pi: 'native-pi-models', codex: 'native-codex-models' };

function validKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const pair = JSON.parse(value);
    return Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === 'string' && s.trim())
      && value === nativeModelKey(pair[0], pair[1]);
  } catch { return false; }
}

/** Read the latest settings for every edit so one window cannot overwrite another's unrelated changes. */
export function nativeModelSettings(agent: NativeAgent) {
  const storageKey = modelSettingsKeys[agent];
  const list = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter(validKey))] : [];
  function modelPreferences(): NativeModelPreferences {
    const raw = loadSettings()[storageKey] as Partial<NativeModelPreferences> | undefined;
    const hidden = list(raw?.hidden);
    const levels = Object.fromEntries(Object.entries(raw?.levels ?? {}).filter(([key, level]) =>
      validKey(key) && typeof level === 'string' && level.length <= 64));
    return {
      favorites: list(raw?.favorites), hidden, recent: list(raw?.recent).slice(0, 12),
      defaultModel: validKey(raw?.defaultModel) && !hidden.includes(raw.defaultModel) ? raw.defaultModel : undefined,
      remember: raw?.remember !== false, levels,
    };
  }
  function changeModelPreference(change: NativeModelChange): NativeModelPreferences {
    const prefs = modelPreferences();
    if (!change || typeof change.enabled !== 'boolean' || (change.kind !== 'remember' && !validKey(change.key))) throw new Error('Invalid model preference');
    const { enabled } = change;
    switch (change.kind) {
      case 'remember': prefs.remember = enabled; break;
      case 'default':
        if (enabled && !prefs.hidden.includes(change.key)) prefs.defaultModel = change.key;
        if (!enabled && prefs.defaultModel === change.key) prefs.defaultModel = undefined;
        break;
      case 'favorite': case 'hidden': {
        if (change.kind === 'hidden' && enabled && prefs.defaultModel === change.key) return prefs;
        const field = change.kind === 'favorite' ? 'favorites' : 'hidden';
        const keys = new Set(prefs[field]);
        if (enabled) keys.add(change.key); else keys.delete(change.key);
        prefs[field] = [...keys];
        break;
      }
      default: throw new Error('Invalid model preference');
    }
    if (!saveSetting(storageKey, prefs)) throw new Error('Could not save model preferences');
    return prefs;
  }
  function recordModel(key: string, level?: string) {
    if (!validKey(key)) return;
    const prefs = modelPreferences();
    prefs.recent = [key, ...prefs.recent.filter(item => item !== key)].slice(0, 12);
    if (prefs.remember && level && level.length <= 64) prefs.levels[key] = level;
    // The provider already acknowledged this choice. A failed settings write must not imply it failed.
    saveSetting(storageKey, prefs);
  }
  return { modelPreferences, changeModelPreference, recordModel };
}
