import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import type { NativeSteers } from './native-steers';

export default function NativeSteerList({ queue, focus }: { queue: NativeSteers; focus: () => void }) {
  const t = useT();
  const edit = t('markdown.edit');
  const remove = t('settings.quickLaunch.remove');
  const [, tick] = useState(0);
  const { items, editing, sending, stale, paused, byTurn } = queue;
  const count = editing ? items.indexOf(editing.item) : items.length;
  useEffect(() => {
    if (byTurn || !count || paused || stale) return;
    const timer = setInterval(() => tick(n => n + 1), 500);
    return () => clearInterval(timer);
  }, [byTurn, count, paused, stale]);
  return <div className="native-steers">
    <div className="native-steers__row">
      <span>{stale ? t('native.stale') : <>{t('native.pending').replace('{n}', String(count))}
        {editing && ` · ${t('native.held').replace('{n}', String(items.length - count))}`}
        {paused && ` · ${t('native.paused')}`}</>}</span>
      {paused && !stale && !sending && !items.some(item => item.uncertain) && <button onClick={() => queue.resume()}>{t('native.resume')}</button>}
    </div>
    <div className="native-steers__items">{items.map((item, index) => {
      if (item === editing?.item) return null;
      const seconds = Math.max(0, Math.ceil((item.due - performance.now()) / 1000));
      return <div className="native-steers__row" key={item.id} data-held={index >= count || undefined}>
        <span title={item.draft}>{item.draft}{!!item.screenshots?.length && ` ▧ ×${item.screenshots.length}`}</span>
        {item === sending ? <small>{t('pi.submitting')}</small> : <>
          {!byTurn && !paused && index < count && seconds > 0 && <small>{seconds}s</small>}
          {!stale && !editing && !item.uncertain && <button type="button" className="native-steers__action" title={edit} aria-label={edit} onClick={() => { queue.edit(item); focus(); }}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m15 5 4 4M4 20l4.6-.9L20 7.7a2.8 2.8 0 0 0-4-4L4.9 15.4 4 20Z" /></svg>
          </button>}
          <button type="button" className="native-steers__action native-steers__remove" title={remove} aria-label={remove} onClick={() => queue.remove(item)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 6h18M9 6V3h6v3m-10 0 1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14m-9 4v7m4-7v7" /></svg>
          </button>
        </>}
      </div>;
    })}</div>
    {items.some(item => item.uncertain) && <div role="alert">{t('native.uncertain')}</div>}
    {editing && <div className="native-steers__row"><span>{t('native.editing')}</span>
      <button onClick={() => { queue.finishEdit(false); focus(); }}>{t('pi.dialog.cancel')}</button>
      <button onClick={() => { queue.finishEdit(true); focus(); }}>{t('markdown.save')}</button>
    </div>}
  </div>;
}
