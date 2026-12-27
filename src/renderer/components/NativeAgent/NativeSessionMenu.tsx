import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodexBridge } from '../../../shared/codex-native-state';
import type { NativeAgent } from '../../../shared/native-agent';
import type { PiNativeBridge } from '../../../shared/pi-native-state';
import type { SurfaceId } from '../../../shared/types';
import { useT } from '../../i18n';
import { piPresentation } from '../../utils/pi-native-presentation';
import NativePopup from './NativePopup';
import { changeNativeSession, nativeSessionFork, nativeSessionReady, type SessionSnapshot } from './native-session';
import { nativeContext } from './native-steers';

type Props = {
  provider: NativeAgent; bridge: PiNativeBridge | CodexBridge; snapshot: SessionSnapshot;
  visible: boolean; pending?: boolean; onBrowse: () => void;
};

/** Both providers expose the same explicit session actions; mounting this control never starts a child. */
export default function NativeSessionMenu(props: Props) {
  const { provider, bridge, snapshot, visible, pending, onBrowse } = props;
  const t = useT();
  const p = piPresentation(snapshot.surfaceId);
  const ready = visible && !pending && nativeSessionReady(snapshot, p);
  const latest = useRef(props); latest.current = props;
  const [anchor, setAnchor] = useState<{ x: number; y: number; owner: HTMLElement }>();
  const close = useCallback(() => setAnchor(undefined), []);
  const context = nativeContext(snapshot);
  useEffect(close, [close, ready, context.generation, context.conversation]);
  const act = (action: 'new' | 'fork' | 'browse') => {
    const now = latest.current;
    if (!ready || !now.visible || now.pending || now.bridge !== bridge || now.snapshot.generation !== snapshot.generation
      || nativeContext(now.snapshot).conversation !== context.conversation || !nativeSessionReady(now.snapshot, p)) { close(); return; }
    close(); anchor?.owner.focus({ preventScroll: true });
    if (action === 'browse') onBrowse();
    else void changeNativeSession(provider, bridge, snapshot.surfaceId as SurfaceId, now.snapshot, action);
  };
  return <>
    <button type="button" aria-label={t('codex.sessionActions')} title={t('codex.sessionActions')}
      aria-haspopup="menu" aria-expanded={!!anchor} disabled={!ready} onClick={event => {
        const owner = event.currentTarget, rect = owner.getBoundingClientRect();
        if (anchor) close(); else setAnchor({ owner, x: rect.right - 240, y: rect.top - 4 });
      }}>⋯</button>
    {anchor && ready && <NativePopup anchor={anchor} above close={close} label={t('codex.sessionActions')}>
      <button type="button" role="menuitem" onClick={() => act('new')}>{t('codex.newThread')}</button>
      <button type="button" role="menuitem" onClick={() => act('browse')}>{t('native.history.title')}</button>
      <button type="button" role="menuitem" disabled={!nativeSessionFork(snapshot)} onClick={() => act('fork')}>{t('codex.forkThread')}</button>
    </NativePopup>}
  </>;
}
