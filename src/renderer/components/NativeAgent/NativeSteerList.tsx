import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import type { NativeSteers } from './native-steers';

export default function NativeSteerList({ queue, focus }: { queue: NativeSteers; focus: () => void }) {
  const t = useT();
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
          {!stale && !editing && !item.uncertain && <button onClick={() => { queue.edit(item); focus(); }}>{t('markdown.edit')}</button>}
          <button onClick={() => queue.remove(item)}>{t('settings.quickLaunch.remove')}</button>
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
