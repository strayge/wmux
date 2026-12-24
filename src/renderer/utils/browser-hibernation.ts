/**
 * Hibernate a browser surface nobody is looking at.
 *
 * Every workspace stays mounted so its terminals keep running (App.tsx), and
 * that used to hold for its browser surfaces too: a split-tree browser tab and
 * a workspace's side-panel browser kept a live <webview>, and with it a guest
 * renderer process, for as long as the workspace existed. Hidden with
 * `visibility`, the guest is throttled like a background tab, but its memory
 * stays where it is. Fourteen workspaces that each opened a page once kept
 * fourteen page processes alive.
 *
 * With hibernation on, a surface that has been hidden for the configured time
 * unmounts its webview, which destroys the guest and gives its process back.
 * The page comes back when the surface is shown again: the URL and the
 * back/forward stack are already persisted on every navigation (#40, #315), so
 * remounting restores them the way a restart does. What is lost is what a
 * restart loses too: scroll position, unsaved form input, a running page.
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
 * webview or a React renderer.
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
