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
      if (!draft) { draft = { value: d.method === 'editor' ? String(d.prefill ?? '') : d.method === 'select' ? String((d.options as string[])?.[0] ?? '') : '' }; state.dialogs.set(key, draft); }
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
      return <section className="pi-native__dialog" key={key} aria-label={String(d.title ?? t('pi.dialog.question'))} onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && !e.repeat && !e.nativeEvent.isComposing && d.method !== 'confirm') {
          e.preventDefault(); e.stopPropagation(); void answer({ value: edit.value });
        }
      }}>
        <strong>{String(d.title ?? t('pi.dialog.question'))}</strong>
        {d.method === 'confirm' && <p>{String(d.message ?? '')}</p>}
        <fieldset disabled={edit.pending}>
          {d.method === 'select' && <select aria-label={t('pi.dialog.chooseOption')} value={edit.value} onChange={e => { edit.value = e.target.value; refresh(n => n + 1); }}>
            {(Array.isArray(d.options) ? d.options : []).map((option, i) => <option key={i} value={String(option)}>{String(option)}</option>)}
          </select>}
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
    {state.dialogNotice && <div role="status" className="pi-native__notice">{piNoticeText(state.dialogNotice, t)}</div>}
  </div>;
}
