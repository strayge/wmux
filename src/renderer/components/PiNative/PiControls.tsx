import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { NativeContext, NativeTarget } from '../../../shared/native-agent';
import type { PiModel, PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { useT, type TranslationKey, type Translator } from '../../i18n';
import NativeFooter, { NativeStop } from '../NativeAgent/NativeFooter';
import NativeModelPicker from '../NativeAgent/NativeModelPicker';
import { nativeContext } from '../NativeAgent/native-steers';
import { plainStatus } from '../NativeAgent/native-text';
import PiPopup from './PiPopup';

const thinkingKeys: Record<string, TranslationKey> = {
  off: 'pi.thinking.off', minimal: 'pi.thinking.minimal', low: 'pi.thinking.low', medium: 'pi.thinking.medium',
  high: 'pi.thinking.high', xhigh: 'pi.thinking.xhigh', max: 'pi.thinking.max',
};
function thinkingText(level: string, t: Translator): string {
  return Object.hasOwn(thinkingKeys, level) ? t(thinkingKeys[level]) : level;
}

type Picker = { kind: 'model' | 'thinking'; x: number; y: number; owner: HTMLElement; context: NativeContext };

/** Keyed by conversation so an old model request cannot update the next session's controls. */
export default function PiControls({ snapshot, target, bridge, visible, stopSlot, beforeStop, onNotice, pending, onPending }: {
  snapshot?: PiNativeSnapshot; target?: NativeTarget; bridge: PiNativeBridge; visible: boolean;
  stopSlot: HTMLElement | null; beforeStop: () => void; onNotice: (message: string) => void; pending: boolean; onPending: (pending: boolean) => void;
}) {
  const t = useT();
  const [models, setModels] = useState<PiModel[]>([]);
  const [picker, setPicker] = useState<Picker>();
  const close = useCallback(() => setPicker(undefined), []);
  const current = useRef(true);
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; onPending(false); };
  }, [onPending]);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  const projection = snapshot?.projection;
  const stats = projection?.stats;
  const live = snapshot?.phase === 'live';
  const mutate = async (fn: () => Promise<unknown>) => {
    onPending(true);
    try { await fn(); } catch (error) { if (current.current) onNotice(String(error)); }
    finally { if (current.current) onPending(false); }
  };
  const open = (kind: Picker['kind'], owner: HTMLElement) => {
    if (!live) return;
    const rect = owner.getBoundingClientRect();
    setPicker({ kind, owner, context: nativeContext(snapshot), x: rect.right - (kind === 'model' ? 360 : 240), y: rect.top - 4 });
    if (kind === 'model') {
      setModels([]);
      void mutate(async () => setModels(await bridge.models(snapshot.surfaceId)));
    }
  };
  const select = (choice: Picker, action: () => Promise<unknown>) => {
    close(); choice.owner.focus({ preventScroll: true }); void mutate(action);
  };
  return <>
    <NativeFooter target={snapshot?.target ?? target} live={live && !!snapshot.target}
      tokens={stats?.contextUsage?.tokens} percent={stats?.contextUsage?.percent} cost={stats?.cost}
      statuses={projection?.statuses?.map(s => {
        const text = plainStatus(s.text), label = `${s.key}: ${text}`;
        return <span key={s.key} title={label} aria-label={label}>{text}</span>;
      })}>
      <button className="pi-native__model" aria-label={t('pi.selectModel')} aria-haspopup="dialog" aria-expanded={picker?.kind === 'model'}
        title={projection?.model ? `${projection.model.provider}/${projection.model.id}` : t('pi.modelUnavailable')} disabled={!live || pending}
        onClick={e => open('model', e.currentTarget)}>{projection?.model?.name ?? projection?.model?.id ?? t('pi.model')}</button>
      <button className="pi-native__effort" aria-label={t('pi.selectThinking')} aria-haspopup="listbox" aria-expanded={picker?.kind === 'thinking'}
        disabled={!live || pending || !projection?.thinkingLevels?.length} title={projection?.thinkingLevel ? thinkingText(projection.thinkingLevel, t) : t('pi.thinkingUnavailable')}
        onClick={e => open('thinking', e.currentTarget)}>{projection?.thinkingLevel ? thinkingText(projection.thinkingLevel, t) : t('pi.thinking')}</button>
    </NativeFooter>
    {visible && live && (projection?.busy || !!projection?.dialogs.length) && <NativeStop slot={stopSlot} label={t('pi.stop')} onClick={() => {
      beforeStop(); void bridge.abort(snapshot.surfaceId).catch(error => { if (current.current) onNotice(String(error)); });
    }} />}
    {picker && visible && live && <PiPopup anchor={picker} above close={close} role={picker.kind === 'model' ? 'dialog' : 'listbox'} label={picker.kind === 'model' ? t('pi.selectModel') : t('pi.thinkingLevels')}>
      {picker.kind === 'model' ? <NativeModelPicker agent="pi" bridge={bridge} t={t} models={models} loading={pending}
        current={model => projection?.model?.id === model.id && projection.model.provider === model.provider}
        select={model => select(picker, () => bridge.setModel(snapshot.surfaceId, model.provider, model.id, picker.context))} />
        : projection?.thinkingLevels?.slice().reverse().map(level => <button key={level} role="option" aria-selected={projection.thinkingLevel === level} disabled={pending}
          onClick={() => select(picker, () => bridge.setThinking(snapshot.surfaceId, level, picker.context))}>{thinkingText(level, t)}</button>)}
    </PiPopup>}
  </>;
}
