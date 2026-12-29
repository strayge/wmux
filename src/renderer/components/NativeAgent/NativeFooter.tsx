import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { NativeTarget } from '../../../shared/native-agent';
import { useT, type TranslationKey, type Translator } from '../../i18n';
import { NativeTargetPath } from './NativeLinks';

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export const numeric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const effortKeys: Record<string, TranslationKey> = {
  off: 'pi.thinking.off', none: 'pi.thinking.off', minimal: 'pi.thinking.minimal', low: 'pi.thinking.low', medium: 'pi.thinking.medium',
  high: 'pi.thinking.high', xhigh: 'pi.thinking.xhigh', max: 'pi.thinking.max',
};

export function effortText(level: string, t: Translator): string {
  return Object.hasOwn(effortKeys, level) ? t(effortKeys[level]) : level;
}

/** Never translate or invent the value sent to a provider, even for an unfamiliar level. */
export function NativeEffortOptions<Level extends string>({ t, levels, active, loading, pending, select }: {
  t: Translator; levels?: Level[]; active?: Level; loading?: boolean; pending: boolean; select: (level: Level) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || loading || document.activeElement !== el) return;
    (el.querySelector<HTMLElement>('[aria-selected="true"]') ?? el.querySelector('button'))?.focus();
  }, [loading]);
  return <div className="native-agent__model-options" ref={list} tabIndex={-1}>
    {loading ? <span role="status">{t('pi.loading')}</span> : levels?.length ? levels.slice().reverse().map(level =>
      <button type="button" role="option" key={level} aria-selected={level === active} disabled={pending}
        onClick={() => select(level)}>{effortText(level, t)}</button>) : <span>{t('codex.noEfforts')}</span>}
  </div>;
}

/** Keep the provider's abort guards and pending state, but never take space from the model picker. */
export function NativeStop({ slot, label, disabled, onClick }: {
  slot: HTMLElement | null; label: string; disabled?: boolean; onClick: () => void;
}) {
  return slot && createPortal(<button type="button" className="native-agent__stop" disabled={disabled} onClick={onClick}>
    <span>{label}</span>
  </button>, slot);
}

/** Providers own the actions and status text, not the placement of controls or usage. */
export default function NativeFooter({ target, live, children, statuses, tokens, percent: reported, cost, contextWindow }: {
  target?: NativeTarget; live: boolean; children: ReactNode; statuses: ReactNode;
  tokens?: number | null; percent?: number | null; cost?: number; contextWindow?: number;
}) {
  const t = useT();
  const known = numeric(tokens) && numeric(contextWindow) && contextWindow > 0;
  const percent = reported ?? (known ? tokens / contextWindow * 100 : undefined);
  const tokenLabel = numeric(tokens) ? t('pi.tokens').replace('{count}', tokens.toLocaleString()) : undefined;
  const contextLabel = known && numeric(percent) ? t('codex.contextUsage').replace('{used}', tokens.toLocaleString())
    .replace('{total}', contextWindow.toLocaleString()).replace('{percent}', percent.toFixed(1)) : tokenLabel;
  return <>
    <div className="native-agent__controls">
      <NativeTargetPath target={target} live={live} resolving={t('pi.targetResolving')} />
      {children}
    </div>
    <footer className="native-agent__statuses" aria-label={t('pi.sessionStatus')}>
      {statuses}
      <span className="native-agent__stats" title={contextLabel} aria-label={contextLabel}>
        {numeric(percent) && <span className="native-agent__context-meter" role="img" aria-label={t('pi.contextUsage').replace('{percent}', String(percent))}><span style={{ width: `${Math.min(100, percent)}%` }} /></span>}
        {numeric(tokens) && <span aria-label={tokenLabel}>{compact.format(tokens).toLowerCase()}</span>}
        {numeric(percent) && <span> ({percent.toFixed(1)}%)</span>}{numeric(cost) && <span> · ${cost.toFixed(3)}</span>}
      </span>
    </footer>
  </>;
}
