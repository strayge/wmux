/** Inline questions never take focus or intercept native editing keys. */
import { useEffect, useState } from 'react';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { isCurrentPiPresentation, piNoticeText, piPresentation } from '../../utils/pi-native-presentation';
import { useT } from '../../i18n';
import NativeAnswerField from '../NativeAgent/NativeAnswerField';
import { NativeDialogActions } from '../NativeAgent/NativeQuestions';

export default function PiDialogs({ snapshot, bridge, visible }: { snapshot: PiNativeSnapshot; bridge: PiNativeBridge; visible: boolean }) {
  const t = useT();
  const state = piPresentation(snapshot.surfaceId);
  const [, refresh] = useState(0);
  useEffect(() => {
    const notice = state.dialogNotice;
    if (!notice || typeof notice === 'string' || notice.key !== 'pi.dialog.responseSent') return;
    const timer = setTimeout(() => {
      if (state.dialogNotice === notice) { state.dialogNotice = ''; refresh(n => n + 1); }
    }, 3500);
    return () => clearTimeout(timer);
  }, [state, state.dialogNotice]);
  const keys = new Set(snapshot.projection.dialogs.map(d => `${snapshot.generation}:${String(d.id)}`));
  for (const key of state.dialogs.keys()) if (!keys.has(key)) state.dialogs.delete(key);
  return <div className="pi-native__dialogs">
    {(snapshot.phase === 'live' || snapshot.phase === 'starting') && snapshot.projection.dialogs.slice(0, 1).map(d => {
      const key = `${snapshot.generation}:${String(d.id)}`;
      let draft = state.dialogs.get(key);
      if (!draft) { draft = { value: d.method === 'editor' ? String(d.prefill ?? '') : '' }; state.dialogs.set(key, draft); }
      const edit = draft;
      const answer = async (value: Parameters<PiNativeBridge['dialog']>[3]) => {
        if (edit.pending || !visible) return;
        edit.pending = true; refresh(n => n + 1);
        try {
          await bridge.dialog(snapshot.surfaceId, snapshot.generation, String(d.id), value);
          if (isCurrentPiPresentation(snapshot.surfaceId, state)) state.dialogNotice = { key: 'pi.dialog.responseSent' };
        } catch (e) {
          if (isCurrentPiPresentation(snapshot.surfaceId, state)) state.dialogNotice = String(e);
        } finally {
          // Main removes the request before writing. Never re-enable a stale answer.
          state.onPromptSettled?.();
        }
      };
      const title = String(d.title ?? t('pi.dialog.question'));
      if (d.method === 'select') {
        const heading = title.split(/[\r\n]/, 1)[0];
        const options = Array.isArray(d.options) ? d.options.map(String) : [];
        const active = edit.selected !== undefined && edit.selected < options.length ? edit.selected : 0;
        return <section className="native-agent__dialog pi-native__select" key={key} aria-label={title}>
          <div className="pi-native__select-title"><strong>{heading}</strong>{title.slice(heading.length)}</div>
          <fieldset disabled={edit.pending} onKeyDown={e => {
            if (!visible || edit.pending || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            const target = e.target as HTMLElement;
            if (e.key === 'Escape') {
              if (!e.repeat) void answer({ cancelled: true });
            } else if (e.key === 'Enter') {
              if (!e.repeat) target.click();
            } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && options.length) {
              const next = (active + (e.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
              e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')[next].focus();
            } else return;
            e.preventDefault(); e.stopPropagation();
          }}>
            <NativeDialogActions>
              <div role="listbox" aria-label={t('pi.dialog.chooseOption')}>
                {options.map((option, i) => <button key={i} type="button" role="option" aria-selected={i === active} tabIndex={i === active ? 0 : -1}
                  onFocus={() => { edit.selected = i; refresh(n => n + 1); }} onClick={() => void answer({ value: option })}>{option}</button>)}
              </div>
              <div className="pi-native__select-hints">
                <span>↑↓ · Enter {t('pi.dialog.chooseOption')}</span>
                <button type="button" onClick={() => void answer({ cancelled: true })}>Esc {t('pi.dialog.cancel')}</button>
              </div>
            </NativeDialogActions>
          </fieldset>
        </section>;
      }
      return <section className="native-agent__dialog" key={key} aria-label={title} onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && !e.repeat && !e.nativeEvent.isComposing && d.method !== 'confirm') {
          e.preventDefault(); e.stopPropagation(); void answer({ value: edit.value });
        }
      }}>
        <strong>{title}</strong>
        {d.method === 'confirm' && <p>{String(d.message ?? '')}</p>}
        <fieldset disabled={edit.pending}>
          {(d.method === 'input' || d.method === 'editor') && <NativeAnswerField t={t} multiline={d.method === 'editor'}
            aria-label={t(d.method === 'editor' ? 'pi.dialog.editAnswer' : 'pi.dialog.answer')}
            title={d.method === 'editor' ? t('pi.dialog.submitHint') : undefined} placeholder={d.method === 'input' ? String(d.placeholder ?? '') : undefined}
            value={edit.value} canDrop={() => visible && !edit.pending} onValue={text => { edit.value = text; refresh(n => n + 1); }} />}
          <NativeDialogActions>
            {d.method === 'confirm' ? <><button onClick={() => void answer({ confirmed: true })}>{t('pi.dialog.yes')}</button><button onClick={() => void answer({ confirmed: false })}>{t('pi.dialog.no')}</button></> : <button onClick={() => void answer({ value: edit.value })}>{t('pi.dialog.submit')}</button>}
            <button onClick={() => void answer({ cancelled: true })}>{t('pi.dialog.cancel')}</button>
          </NativeDialogActions>
        </fieldset>
      </section>;
    })}
    {state.dialogNotice && <div role="status" className="native-agent__notice">{piNoticeText(state.dialogNotice, t)}</div>}
  </div>;
}
