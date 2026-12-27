import { useEffect, useId, useMemo, useState } from 'react';
import type { NativeHistoryItem } from '../../../shared/native-agent';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import './native-history.css';

interface Props {
  load: (allFolders: boolean) => Promise<NativeHistoryItem[]>;
  onSelect: (item: NativeHistoryItem) => void;
  pending: boolean;
  onClose?: () => void;
}

const PAGE_SIZE = 5;
const timeUnits: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86400], ['month', 30 * 86400], ['day', 86400],
  ['hour', 3600], ['minute', 60], ['second', 1],
];

/** The parent keys this optional browser to one provider and conversation; it never owns composer focus. */
export function NativeHistory({ load, onSelect, pending, onClose }: Props) {
  const t = useT();
  const language = useStore(s => s.language);
  const heading = useId();
  const [allFolders, setAllFolders] = useState(false);
  const [query, setQuery] = useState('');
  const [count, setCount] = useState(PAGE_SIZE);
  const [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState<{
    load: Props['load']; allFolders: boolean; items: NativeHistoryItem[]; failed: boolean;
  }>();

  useEffect(() => {
    let active = true;
    setCatalog(undefined);
    void Promise.resolve().then(() => load(allFolders)).then(items => {
      if (active) setCatalog({ load, allFolders, items, failed: false });
    }, () => {
      if (active) setCatalog({ load, allFolders, items: [], failed: true });
    });
    return () => { active = false; };
  }, [load, allFolders, attempt]);

  // A changed scope or callback must not expose selectable rows from the previous request, even before its cleanup.
  const current = catalog?.load === load && catalog.allFolders === allFolders ? catalog : undefined;
  const items = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (current?.items ?? []).filter(item => {
      const text = `${item.title} ${item.cwd}`.toLowerCase();
      return terms.every(term => text.includes(term));
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  }, [current, query]);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(language, { numeric: 'auto', style: 'short' }), [language]);
  const now = Date.now();
  const scope = (all: boolean) => { setAllFolders(all); setCount(PAGE_SIZE); };

  return <section className="native-history" aria-labelledby={heading}>
    {onClose && <button type="button" onClick={onClose}>{t('pi.dialog.cancel')}</button>}
    <h2 id={heading}>{t('native.history.title')}</h2>
    <input type="search" autoFocus={!!onClose} aria-label={t('native.history.search')} placeholder={t('native.history.search')}
      value={query} onChange={event => { setQuery(event.target.value); setCount(PAGE_SIZE); }} />
    <div className="native-history__scope">
      <button type="button" aria-pressed={!allFolders} onClick={() => scope(false)}>{t('native.history.current')}</button>
      <button type="button" aria-pressed={allFolders} onClick={() => scope(true)}>{t('native.history.all')}</button>
    </div>
    <div aria-busy={!current || pending}>
      {!current ? <p className="native-history__status" role="status">{t('pi.loading')}</p>
        : current.failed ? <div className="native-history__status" role="status">
          <span>{t('native.history.failed')}</span>{' '}
          <button type="button" onClick={() => setAttempt(value => value + 1)}>{t('pi.retry')}</button>
        </div> : !items.length ? <p className="native-history__status" role="status">{t('native.history.empty')}</p> : <>
          <ul className="native-history__list">
            {items.slice(0, count).map(item => {
              const date = new Date(item.updatedAt);
              const seconds = (item.updatedAt - now) / 1000;
              const unit = timeUnits.find(([, size]) => Math.abs(seconds) >= size) ?? timeUnits[timeUnits.length - 1];
              return <li key={item.id}>
                <button type="button" className="native-history__item" disabled={pending} onClick={() => onSelect(item)} title={item.title || item.id}>
                  <span className="native-history__title">{item.title || item.id}</span>
                  {Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()} title={date.toLocaleString(language)}>
                    {relative.format(Math.round(seconds / unit[1]), unit[0])}
                  </time>}
                  {item.openSurfaceId && <span className="native-history__open">{t('native.history.open')}</span>}
                  {allFolders && <span className="native-history__cwd" title={item.cwd}>{item.cwd}</span>}
                </button>
              </li>;
            })}
          </ul>
          {items.length > count && <button type="button" className="native-history__more" onClick={() => setCount(value => value + PAGE_SIZE)}>{t('native.history.more')}</button>}
        </>}
    </div>
  </section>;
}
