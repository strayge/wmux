import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { NativeTarget } from '../../../shared/native-agent';
import { useT } from '../../i18n';
import { NativeTargetPath } from './NativeLinks';

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export const numeric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Keep the provider's abort guards and pending state, but never take space from the model picker. */
export function NativeStop({ slot, label, disabled, onClick }: {
  slot: HTMLElement | null; label: string; disabled?: boolean; onClick: () => void;
}) {
  return slot && createPortal(<button type="button" className="pi-native__stop" disabled={disabled} onClick={onClick}>
    <span>{label}</span>
  </button>, slot);
}

/** Providers own the actions and status text, not the placement of controls or usage. */
export default function NativeFooter({ target, live, children, statuses, tokens, percent, cost, contextLabel }: {
  target?: NativeTarget; live: boolean; children: ReactNode; statuses: ReactNode;
  tokens?: number | null; percent?: number | null; cost?: number; contextLabel?: string;
}) {
  const t = useT();
  const tokenLabel = numeric(tokens) ? t('pi.tokens').replace('{count}', tokens.toLocaleString()) : undefined;
  return <>
    <div className="pi-native__controls">
      <NativeTargetPath target={target} live={live} resolving={t('pi.targetResolving')} />
      {children}
    </div>
    <footer className="pi-native__statuses" aria-label={t('pi.sessionStatus')}>
      {statuses}
      <span className="pi-native__stats" title={contextLabel} aria-label={contextLabel}>
        {numeric(percent) && <span className="pi-native__context-meter" role="img" aria-label={t('pi.contextUsage').replace('{percent}', String(percent))}><span style={{ width: `${Math.min(100, percent)}%` }} /></span>}
        {numeric(tokens) && <span title={tokenLabel} aria-label={tokenLabel}>{compact.format(tokens).toLowerCase()}</span>}
        {numeric(percent) && <span> ({percent.toFixed(1)}%)</span>}{numeric(cost) && <span> · ${cost.toFixed(3)}</span>}
      </span>
    </footer>
  </>;
}
