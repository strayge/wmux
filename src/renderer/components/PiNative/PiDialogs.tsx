/** Inline questions never take focus or intercept native editing keys. */
import { useState } from 'react';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { isCurrentPiPresentation, piPresentation } from '../../utils/pi-native-presentation';

export default function PiDialogs({ snapshot, bridge }: { snapshot: PiNativeSnapshot; bridge: PiNativeBridge }) {
  const state = piPresentation(snapshot.surfaceId);
  const [, refresh] = useState(0);
  const keys = new Set(snapshot.projection.dialogs.map(d => `${snapshot.generation}:${String(d.id)}`));
  for (const key of state.dialogs.keys()) if (!keys.has(key)) state.dialogs.delete(key);
  return <div className="pi-native__dialogs">
    {snapshot.phase === 'live' && snapshot.projection.dialogs.map(d => {
      const key = `${snapshot.generation}:${String(d.id)}`;
      let draft = state.dialogs.get(key);
      if (!draft) { draft = { value: d.method === 'editor' ? String(d.prefill ?? '') : d.method === 'select' ? String((d.options as string[])?.[0] ?? '') : '' }; state.dialogs.set(key, draft); }
      const edit = draft;
      const answer = async (value: Parameters<PiNativeBridge['dialog']>[3]) => {
        if (edit.pending) return;
        edit.pending = true; refresh(n => n + 1);
        try {
          await bridge.dialog(snapshot.surfaceId, snapshot.generation, String(d.id), value);
          if (isCurrentPiPresentation(snapshot.surfaceId, state)) state.dialogNotice = 'Response transmitted — Pi consumption is not acknowledged.';
        } catch (e) {
          if (isCurrentPiPresentation(snapshot.surfaceId, state)) state.dialogNotice = String(e);
        } finally {
          // Main removes the request before writing. Never re-enable a stale answer.
          state.onPromptSettled?.();
        }
      };
      return <section className="pi-native__dialog" key={key} aria-label={String(d.title ?? 'Pi question')}>
        <strong>{String(d.title ?? 'Pi question')}</strong>
        {d.method === 'confirm' && <p>{String(d.message ?? '')}</p>}
        <fieldset disabled={edit.pending}>
          {d.method === 'select' && <select aria-label="Choose an option" value={edit.value} onChange={e => { edit.value = e.target.value; refresh(n => n + 1); }}>
            {(Array.isArray(d.options) ? d.options : []).map((option, i) => <option key={i} value={String(option)}>{String(option)}</option>)}
          </select>}
          {d.method === 'input' && <input aria-label="Answer" placeholder={String(d.placeholder ?? '')} value={edit.value} onChange={e => { edit.value = e.target.value; refresh(n => n + 1); }} />}
          {d.method === 'editor' && <textarea aria-label="Edit answer" value={edit.value} onChange={e => { edit.value = e.target.value; refresh(n => n + 1); }} />}
          <div className="pi-native__dialog-actions">
            {d.method === 'confirm' ? <><button onClick={() => void answer({ confirmed: true })}>Yes</button><button onClick={() => void answer({ confirmed: false })}>No</button></> : <button onClick={() => void answer({ value: edit.value })}>Submit</button>}
            <button onClick={() => void answer({ cancelled: true })}>Cancel</button>
          </div>
        </fieldset>
      </section>;
    })}
    {state.dialogNotice && <div role="status" className="pi-native__notice">{state.dialogNotice}</div>}
  </div>;
}
