import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { NativeActions, NativeAgent } from '../../../shared/native-agent';
import { nativeModelKey, type NativeModelChange, type NativeModelPreferences } from '../../../shared/native-model-preferences';
import type { Translator } from '../../i18n';
import './native-model-picker.css';

const icons = {
  check: 'M4 13l5 5L20 6',
  star: 'M12 2.8l2.9 5.9 6.5 1-4.7 4.5 1.1 6.5-5.8-3.1-5.8 3.1 1.1-6.5-4.7-4.5 6.5-1z',
  flag: 'M5 22V3m0 1q4-3 8 0t7 0v10q-4 3-8 0t-7 0',
  eye: 'M2 12Q12 -3 22 12Q12 27 2 12zM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hide: 'M3 3l18 18M9.8 5.2Q17 4 22 12a19 19 0 0 1-3.1 3.9M6.3 6.3A19 19 0 0 0 2 12q6.7 10.4 15.7 5.7M9.9 9.9a3 3 0 0 0 4.2 4.2',
  settings: 'M3 6h4m4 0h10M3 18h10m4 0h4M7 3v6h4V3zM13 15v6h4v-6z',
  chevron: 'M9 6l6 6-6 6',
};
function icon(name: keyof typeof icons) {
  return <svg viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true"><path d={icons[name]} /></svg>;
}

interface Model { provider?: string; id: string; name?: string }
interface Props<M extends Model> {
  agent: NativeAgent;
  bridge: Pick<NativeActions, 'modelPreferences'>;
  t: Translator;
  models: M[];
  loading: boolean;
  current(model: M): boolean;
  select(model: M, remembered?: string): void;
}

/** Arrow keys traverse the catalog, not every action on each row. Tab still reaches those actions. */
function navigate(e: KeyboardEvent<HTMLDivElement>) {
  if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target as HTMLElement;
  if (e.key === 'Tab') {
    const controls = e.currentTarget.querySelectorAll('button:enabled,input:enabled');
    if (target !== controls[e.shiftKey ? 0 : controls.length - 1]) e.stopPropagation();
    return;
  }
  const search = target instanceof HTMLInputElement && target.type === 'search';
  if (search && (e.key === 'Home' || e.key === 'End')) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) && !(search && e.key === 'Enter')) return;
  e.preventDefault(); e.stopPropagation();
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-model-item]:enabled'));
  if (!items.length) return;
  if (e.key === 'Enter') {
    if (search && target.value.trim()) items[0].click();
    return;
  }
  const row = target.closest('.native-models__row')?.querySelector('[data-model-item]') ?? target;
  const index = items.indexOf(row as HTMLButtonElement);
  const next = index < 0 ? (e.key === 'ArrowUp' ? items.length - 1 : 0) : (index + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
  items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : next].focus();
}

export default function NativeModelPicker<M extends Model>({ agent, bridge, t, models, loading, current, select }: Props<M>) {
  const [prefs, setPrefs] = useState<NativeModelPreferences>();
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState<string[]>([]);
  const [hidden, setHidden] = useState(false);
  const [settings, setSettings] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let active = true;
    bridge.modelPreferences().then(value => { if (active) setPrefs(value); }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [bridge]);
  const change = async (edit: NativeModelChange) => {
    try {
      setPrefs(await bridge.modelPreferences(edit)); setError(false);
      if (edit.kind !== 'remember') search.current?.focus({ preventScroll: true });
    } catch { setError(true); }
  };
  const query = filter.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const catalog = new Map<string, M>();
  for (const model of models) {
    if (typeof model?.id !== 'string' || !model.id || (agent === 'pi' && (typeof model.provider !== 'string' || !model.provider))) continue;
    catalog.set(nativeModelKey(model.provider ?? 'codex', model.id), model);
  }
  const hiddenKeys = new Set(prefs?.hidden.filter(key => catalog.has(key)));
  const matches = [...catalog.keys()].filter(key => {
    const m = catalog.get(key)!;
    const text = `${m.provider ?? ''} ${m.name ?? ''} ${m.id}`.toLowerCase();
    return hiddenKeys.has(key) === hidden && query.every(term => text.includes(term));
  });
  const remaining = new Set(matches);
  const ranked = (keys: string[], limit = keys.length) => {
    const visible = keys.filter(key => remaining.has(key)).slice(0, limit);
    for (const key of visible) remaining.delete(key);
    return visible;
  };
  const favorites = !hidden && !query.length && prefs ? ranked(prefs.favorites) : [];
  const recent = !hidden && !query.length && prefs ? ranked(prefs.recent, 4) : [];
  const groups = new Map<string, string[]>();
  for (const key of remaining) {
    const provider = catalog.get(key)!.provider ?? 'Codex';
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider)!.push(key);
  }
  const row = (key: string) => {
    const model = catalog.get(key)!;
    const name = typeof model.name === 'string' && model.name || model.id;
    const identity = model.provider ? `${model.provider} · ${model.id}` : model.id;
    const favorite = !!prefs?.favorites.includes(key), isDefault = prefs?.defaultModel === key;
    const level = prefs?.remember ? prefs.levels[key] : undefined;
    const action = (image: keyof typeof icons, label: string, edit: NativeModelChange, disabled = false) =>
      <button type="button" className={`native-models__icon is-${image}`} title={label} aria-label={`${label} · ${identity}`} disabled={disabled}
        data-model-item={image === 'eye' || undefined} data-active={edit.kind !== 'hidden' && !edit.enabled || undefined} onClick={() => void change(edit)}>{icon(image)}</button>;
    return <div key={key} className="native-models__row">
      {hidden ? <span className="native-models__name" title={identity}>{name}</span> : <>
        <button type="button" data-model-item className="native-models__select" title={identity} aria-current={current(model)} onClick={() => select(model, level)}>
          <span className="native-models__check">{current(model) && icon('check')}</span>
          <span className="native-models__name">{name}</span>
          <small>{model.provider ?? level}</small>
          {isDefault && <span className="native-models__default">{t('native.modelDefault')}</span>}
        </button>
        {prefs && <div className="native-models__hover">
          {action('hide', t(isDefault ? 'native.modelHideDefault' : 'native.modelHide'), { kind: 'hidden', key, enabled: true }, isDefault)}
          {action('flag', t(isDefault ? 'native.modelClearDefault' : 'native.modelSetDefault'), { kind: 'default', key, enabled: !isDefault })}
        </div>}
        {prefs && action('star', t(favorite ? 'native.modelUnfavorite' : 'native.modelFavorite'), { kind: 'favorite', key, enabled: !favorite })}
      </>}
      {hidden && action('eye', t('native.modelShow'), { kind: 'hidden', key, enabled: false })}
    </div>;
  };
  const section = (label: string, keys: string[]) => !!keys.length && <div role="group" aria-label={label}>
    <div className="native-models__heading">{label} <span>{keys.length}</span></div>{keys.map(row)}
  </div>;
  const placeholder = t(agent === 'pi' ? 'pi.filterModels' : 'codex.filterModels');
  const busy = loading || !prefs && !error;
  return <div className="native-models" onKeyDown={navigate}>
    <input ref={search} type="search" aria-label={placeholder} placeholder={placeholder} value={filter} onChange={e => setFilter(e.target.value)} />
    <div className="native-models__list" role="group" aria-label={t(agent === 'pi' ? 'pi.models' : 'codex.models')}>
      {busy ? <span role="status">{t(agent === 'pi' ? 'pi.loading' : 'codex.loading')}</span> : <>
        {section(t('native.modelFavorites'), favorites)}{section(t('native.modelRecent'), recent)}
        {[...groups].map(([provider, keys]) => {
          if (query.length || hidden) return <div key={provider}>{section(provider, keys)}</div>;
          const open = expanded.includes(provider);
          return <div key={provider}>
            <button type="button" data-model-item className="native-models__provider" aria-expanded={open}
              onClick={() => setExpanded(open ? expanded.filter(p => p !== provider) : [...expanded, provider])}>
              {icon('chevron')}<span className="native-models__name">{provider}</span><small>{keys.length}</small>
            </button>
            {open && keys.map(row)}
          </div>;
        })}
        {!matches.length && <span role="status">{hidden && !query.length ? t('native.modelNoneHidden') : catalog.size
          ? t(agent === 'pi' ? 'pi.noMatchingModels' : 'codex.noMatchingModels') : t(agent === 'pi' ? 'pi.noModels' : 'codex.noModels')}</span>}
      </>}
    </div>
    {error && <span role="alert">{t('native.modelPrefsError')}</span>}
    {prefs && <>
      {settings && <div className="native-models__settings">
        <label><input type="checkbox" checked={prefs.remember} onChange={e => void change({ kind: 'remember', enabled: e.target.checked })} />{t(agent === 'pi' ? 'native.modelRememberThinking' : 'native.modelRememberEffort')}</label>
        {prefs.defaultModel && <button type="button" onClick={() => void change({ kind: 'default', key: prefs.defaultModel!, enabled: false })}>{t('native.modelClearDefault')}</button>}
      </div>}
      <div className="native-models__footer">
        <button type="button" onClick={() => { setHidden(!hidden); setFilter(''); search.current?.focus(); }}>{hidden ? t('native.modelBack') : `${t('native.modelHidden')} (${hiddenKeys.size})`}</button>
        <button type="button" aria-label={t('native.modelPreferences')} title={t('native.modelPreferences')} aria-expanded={settings} onClick={() => setSettings(!settings)}>{icon('settings')}</button>
      </div>
    </>}
  </div>;
}
