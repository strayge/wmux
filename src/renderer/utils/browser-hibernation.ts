/**
 * Hibernate a browser surface nobody is looking at.
 *
 * Hiding a native view does not release its renderer process. Hibernation
 * closes the page but keeps its profile and navigation history. It loses
 * live document state such as scroll position and unsaved form input.
 *
 * Off by default. An automation command wakes a sleeping browser without
 * selecting it. Leases and auth popups keep the guest alive until they finish.
 */

/** Upper bound for the setting, in minutes (one day). */
export const BROWSER_HIBERNATE_MAX_MINUTES = 24 * 60;

/** Clamp a stored or typed value: 0 (off) .. one day, whole minutes. */
export function clampHibernateMinutes(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(BROWSER_HIBERNATE_MAX_MINUTES, Math.round(n));
}

/**
 * Milliseconds a surface must stay hidden before it hibernates, or null when it
 * must stay awake. Pure, so every reason to stay awake is testable without a
 * native view or a React renderer.
 */
export function hibernationDelayMs(s: {
  /** The setting; 0 means off. */
  minutes: number;
  visible: boolean;
  /** Automation or an auth popup needs this guest to remain alive. */
  keepRendering: boolean;
}): number | null {
  const minutes = clampHibernateMinutes(s.minutes);
  if (minutes === 0) return null;
  if (s.visible) return null;
  if (s.keepRendering) return null;
  return minutes * 60_000;
}
