import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { NativeContext, NativeTarget } from '../../../shared/native-agent';
import type { PiModel, PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';
import { useT } from '../../i18n';
import NativeFooter, { NativeEffortOptions, NativeStop, effortText } from '../NativeAgent/NativeFooter';
import NativeModelPicker from '../NativeAgent/NativeModelPicker';
import { nativeContext } from '../NativeAgent/native-context';
import { plainStatus } from '../NativeAgent/native-text';
import NativePopup from '../NativeAgent/NativePopup';
import { NativePickerButton, useNativePicker } from '../NativeAgent/NativePicker';

/** Keyed by conversation so an old model request cannot update the next session's controls. */
export default function PiControls({ snapshot, target, bridge, visible, stopSlot, beforeStop, onNotice, pending, onPending, sessionMenu }: {
  snapshot?: PiNativeSnapshot; target?: NativeTarget; bridge: PiNativeBridge; visible: boolean;
  stopSlot: HTMLElement | null; beforeStop: () => void; onNotice: (message: string) => void; pending: boolean; onPending: (pending: boolean) => void;
  sessionMenu?: (pending: boolean) => import('react').ReactNode;
}) {
  const t = useT();
  const [stopping, setStopping] = useState(false);
  const aborting = useRef(false);
  const current = useRef(true);
  const controls = useNativePicker<PiModel, NativeContext>(() => current.current, error => onNotice(String(error)));
  const { picker, models, close } = controls;
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; onPending(false); };
  }, [onPending]);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  const projection = snapshot?.projection;
  const stats = projection?.stats;
  const live = snapshot?.phase === 'live';
  const mutate = async <T,>(fn: () => Promise<T>) => {
    onPending(true);
    try { return await fn(); } catch (error) { if (current.current) onNotice(String(error)); }
    finally { if (current.current) onPending(false); }
  };
  const open = (kind: 'model' | 'effort', owner: HTMLElement) => {
    if (!live) return;
    void controls.open(kind, owner, nativeContext(snapshot), kind === 'model' ? () => mutate(() => bridge.models(snapshot.surfaceId)) : undefined);
  };
  const select = (action: () => Promise<unknown>) => controls.select(() => { void mutate(action); });
  return <>
    <NativeFooter target={snapshot?.target ?? target} live={live && !!snapshot.target}
      tokens={stats?.contextUsage?.tokens} percent={stats?.contextUsage?.percent} contextWindow={stats?.contextUsage?.contextWindow} cost={stats?.cost}
      statuses={projection?.statuses?.map(s => {
        const text = plainStatus(s.text), label = `${s.key}: ${text}`;
        return <span key={s.key} title={label} aria-label={label}>{text}</span>;
      })}>
      <NativePickerButton kind="model" active={picker?.kind} open={open} aria-label={t('pi.selectModel')}
        title={projection?.model ? `${projection.model.provider}/${projection.model.id}` : t('pi.modelUnavailable')} disabled={!live || pending}>
        {projection?.model?.name ?? projection?.model?.id ?? t('pi.model')}</NativePickerButton>
      <NativePickerButton kind="effort" active={picker?.kind} open={open} aria-label={t('pi.selectThinking')}
        disabled={!live || pending || !projection?.thinkingLevels?.length} title={projection?.thinkingLevel ? effortText(projection.thinkingLevel, t) : t('pi.thinkingUnavailable')}>
        {projection?.thinkingLevel ? effortText(projection.thinkingLevel, t) : t('pi.thinking')}</NativePickerButton>
      {sessionMenu?.(pending || stopping)}
    </NativeFooter>
    {visible && live && (projection?.busy || !!projection?.dialogs.length) && <NativeStop slot={stopSlot} label={t('pi.stop')} disabled={stopping} onClick={async () => {
      if (aborting.current) return;
      aborting.current = true; setStopping(true);
      try { beforeStop(); await bridge.abort(snapshot.surfaceId); }
      catch (error) { if (current.current) onNotice(String(error)); }
      finally { aborting.current = false; if (current.current) setStopping(false); }
    }} />}
    {picker && visible && live && <NativePopup anchor={picker} above close={close} role={picker.kind === 'model' ? 'dialog' : 'listbox'} label={picker.kind === 'model' ? t('pi.selectModel') : t('pi.thinkingLevels')}>
      {picker.kind === 'model' ? <NativeModelPicker agent="pi" bridge={bridge} t={t} models={models} loading={pending}
        current={model => projection?.model?.id === model.id && projection.model.provider === model.provider}
        select={model => select(() => bridge.setModel(snapshot.surfaceId, model.provider, model.id, picker.context))} />
        : <NativeEffortOptions t={t} levels={projection?.thinkingLevels} active={projection?.thinkingLevel} pending={pending}
          select={level => select(() => bridge.setThinking(snapshot.surfaceId, level, picker.context))} />}
    </NativePopup>}
  </>;
}
