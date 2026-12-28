import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import type { NativeSteers } from './native-steers';
import type { PiPresentation } from '../../utils/pi-native-presentation';

export function SubmittedRows({ rows, label }: { rows: string[]; label?: string }) {
  if (!rows.length) return null;
  return <div className="native-steers native-steers--queued" role="status" aria-label={label}>
    <div className="native-steers__items">{rows.map((text, index) =>
      <div key={index} className="native-steers__row"><span>{text}</span></div>)}</div>
  </div>;
}

function DraftActions({ edit, remove, disabled }: { edit?: () => void; remove: () => void; disabled?: boolean }) {
  const t = useT();
  const label = t('markdown.edit');
  const discard = t('settings.quickLaunch.remove');
  return <>
    {edit && <button type="button" className="native-steers__action" title={disabled ? t('native.sessionDraft') : label} aria-label={label} disabled={disabled} onClick={edit}>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m15 5 4 4M4 20l4.6-.9L20 7.7a2.8 2.8 0 0 0-4-4L4.9 15.4 4 20Z" /></svg>
    </button>}
    <button type="button" className="native-steers__action native-steers__remove" title={discard} aria-label={discard} onClick={remove}>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 6h18M9 6V3h6v3m-10 0 1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14m-9 4v7m4-7v7" /></svg>
    </button>
  </>;
}

/** Recovery is manual. These rows have no timer, queue membership or delivery action. */
export function FailedDrafts({ presentation: p, refresh, focus }: { presentation: PiPresentation; refresh: () => void; focus: () => void }) {
  const t = useT();
  const occupied = () => !!(p.draft || p.screenshots?.length || p.steers?.editing || p.promptPending || p.commandPending || p.branching);
  return <div className="native-steers native-steers--failed"><div className="native-steers__items">{p.failedDrafts?.map((item, index) => {
    const remove = () => { p.failedDrafts = p.failedDrafts?.filter(row => row !== item); refresh(); };
    const edit = () => {
      if (occupied() || !p.failedDrafts?.includes(item)) return;
      Object.assign(p, item); p.recall = undefined; p.promptNotice = '';
      remove(); focus();
    };
    return <div className="native-steers__row" key={index}>
      <span onDoubleClick={edit}>{item.draft}{!!item.screenshots?.length && ` ▧ ×${item.screenshots.length}`}</span>
      <small>{t('pi.phase.failed')}</small>
      <DraftActions edit={edit} disabled={occupied()} remove={remove} />
    </div>;
  })}</div></div>;
}

export default function NativeSteerList({ queue, focus }: { queue: NativeSteers; focus: () => void }) {
  const t = useT();
  const [, tick] = useState(0);
  const { items, editing, sending, stale, paused, byTurn } = queue;
  const count = editing ? items.indexOf(editing.item) : items.length;
  const status = stale ? t('native.stale') : [
    editing && t('native.held').replace('{n}', String(items.length - count)),
    paused && t('native.paused'),
  ].filter(Boolean).join(' · ');
  useEffect(() => {
    if (byTurn || !count || paused || stale) return;
    const timer = setInterval(() => tick(n => n + 1), 500);
    return () => clearInterval(timer);
  }, [byTurn, count, paused, stale]);
  return <div className="native-steers">
    {status && <div className="native-steers__row">
      <span>{status}</span>
      {paused && !stale && !sending && !items.some(item => item.uncertain) && <button onClick={() => queue.resume()}>{t('native.resume')}</button>}
    </div>}
    <div className="native-steers__items" role="group" aria-label={status ? undefined : t('native.pending').replace('{n}', String(count))}>{items.map((item, index) => {
      if (item === editing?.item) return null;
      const startEdit = item !== sending && !stale && !editing && !item.uncertain
        ? () => { queue.edit(item); focus(); } : undefined;
      const seconds = Math.max(0, Math.ceil((item.due - performance.now()) / 1000));
      return <div className="native-steers__row" key={item.id} data-held={index >= count || undefined}>
        <span onDoubleClick={startEdit}>{item.draft}{!!item.screenshots?.length && ` ▧ ×${item.screenshots.length}`}</span>
        {item === sending ? <small>{t('pi.submitting')}</small> : <>
          {!byTurn && !paused && index < count && seconds > 0 && <small>{seconds}s</small>}
          <DraftActions edit={startEdit} remove={() => queue.remove(item)} />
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
