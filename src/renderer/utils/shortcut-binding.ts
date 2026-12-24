// ─── Shortcut binding value helpers (pure) ───────────────────────────────────
// One definition of "these two combos are the same", shared by the recorder's
// conflict detection (ShortcutRecorder.tsx) and the Settings shortcut filter
// (ShortcutFilterCapture.tsx). DOM- and React-free so it can be unit-tested in
// the node-environment suite (cf. hooks/shortcut-target.ts).
//
// `formatBinding` (the *display* string, e.g. "Ctrl+Shift+T") deliberately
// stays in KeyboardSettings.tsx — that's presentation, and is imported by the
// F1 cheat-sheet, which this module has no reason to touch.

import { matchIndexShortcut, type IndexKeyEventLike } from './index-shortcuts';
import type { ShortcutBinding, ShortcutAction, KeyboardPrefs } from '../store/settings-slice';
import { GLOBAL_IN_EDITOR, GLOBAL_IN_PAGE, isEditableTarget, type EditableTargetLike } from '../hooks/shortcut-target';

export function shortcutPlatform(): string {
  return typeof window === 'undefined' ? 'win32' : window.wmux?.system?.platform ?? 'win32';
}

/** Bare modifiers never complete a combo — they only decorate the next key. */
export const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Control', 'Alt', 'Shift', 'Meta']);

/** The subset of a keydown these helpers read; keeps callers/tests DOM-free. */
export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey?: boolean;
}

/**
 * Normalize a key for comparison. Shift uppercases `e.key` on Windows, so a
 * binding recorded as Ctrl+Shift+N is stored `key: 'N'` while e.g.
 * DEFAULT_SHORTCUTS uses `'n'` — single-character keys must compare
 * case-insensitively. This mirrors the exact rule
 * `useKeyboardShortcuts.ts`'s `matchesBinding` already applies at dispatch
 * time, so "what the filter shows" and "what the key actually does" can't
 * drift apart. Named keys ('ArrowLeft', 'F3', 'PageDown') compare verbatim.
 */
export function normalizeKey(key: string): string {
  return key.length === 1 ? key.toLowerCase() : key;
}

/** True when two bindings are the same combo, including Command separately. */
export function bindingsEqual(a: ShortcutBinding, b: ShortcutBinding): boolean {
  return normalizeKey(a.key) === normalizeKey(b.key)
    && !!a.ctrl === !!b.ctrl
    && !!a.shift === !!b.shift
    && !!a.alt === !!b.alt
    && !!a.meta === !!b.meta;
}

/** Build a binding from a keydown-like event; null for a bare modifier press. */
export function bindingFromEvent(e: KeyEventLike): ShortcutBinding | null {
  if (!e.key || MODIFIER_KEYS.has(e.key)) return null;
  return {
    key: e.key,
    ctrl: e.ctrlKey || undefined,
    shift: e.shiftKey || undefined,
    alt: e.altKey || undefined,
    ...(e.metaKey ? { meta: true } : {}),
  };
}

const UNSHIFTED_BY_CODE: Readonly<Record<string, string>> = {
  BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backquote: '`',
  Minus: '-', Equal: '=', Backslash: '\\',
};

/** Physical punctuation rescues shifted defaults without changing recorded layouts. */
export function matchesBinding(e: ShortcutKeyEvent, binding: ShortcutBinding): boolean {
  if (!binding?.key) return false;
  const pressed = bindingFromEvent(e);
  if (!pressed) return false;
  if (bindingsEqual(pressed, binding)) return true;
  const unshifted = e.shiftKey && UNSHIFTED_BY_CODE[e.code ?? ''];
  return !!unshifted && bindingsEqual({ ...pressed, key: unshifted }, binding);
}

// ─── "Does wmux claim this keystroke?" (#225: Ctrl+N dead over a terminal) ──
// Lives here, next to bindingsEqual, because TWO callers must agree on the
// answer or keys get swallowed by neither side:
//
//   1. useKeyboardShortcuts' document-level keydown listener, which decides
//      whether to run an action, and
//   2. useTerminal's xterm custom key handler, which decides whether to let the
//      event bubble out of the terminal at all.
//
// If (2) releases a key that (1) then declines, the keystroke reaches nothing.
// One predicate, imported by both, makes that state unrepresentable.

/**
 * Bare-Ctrl keys wmux takes even when a terminal has focus.
 *
 * Every other `Ctrl+<key>` with no Shift/Alt belongs to the shell: Ctrl+A/E
 * (line start/end), Ctrl+R (reverse search), Ctrl+U/K (kill line) and friends
 * are muscle memory, and a global binding that ate them would make the terminal
 * unusable. Ctrl+Shift+* and Ctrl+Alt+* are free by construction — a terminal
 * has no meaning for them.
 *
 * This list is load-bearing inside a terminal too: there Ctrl+D is split-right,
 * not EOF.
 */
export const SAFE_CTRL_KEYS: ReadonlySet<string> = new Set(['b', 'd', 'n', 't', 'w', 'f', ',']);

/** True when intercepting `e` would not steal a keystroke the shell needs. */
export function isSafeToIntercept(e: KeyEventLike, platform = shortcutPlatform()): boolean {
  // On Mac, even Ctrl+D is EOF. Command is a separate modifier, not Ctrl.
  if (platform === 'darwin' && e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey
    && e.key.length === 1) return false;
  if (!e.ctrlKey) return true; // Not a Ctrl combo — always safe

  // Ctrl+Shift+* and Ctrl+Alt+* are safe (terminal uses bare Ctrl combos)
  if (e.shiftKey || e.altKey) return true;

  // Ctrl+PageDown / Ctrl+PageUp are safe
  if (e.key === 'PageDown' || e.key === 'PageUp') return true;

  // Ctrl+F2 is safe (rename)
  if (e.key === 'F2') return true;

  // Ctrl+F12 is safe (dev tools)
  if (e.key === 'F12') return true;

  // Ctrl+= / Ctrl+- / Ctrl+0 are safe (font size)
  if (e.key === '=' || e.key === '-' || e.key === '0') return true;

  // Ctrl+Tab is safe (#249) — browser-style tab cycling, the nextSurface
  // default. It is not a shell key: readline and the TUIs wmux hosts read Tab
  // and Shift+Tab, and xterm has no encoding for a Ctrl-modified Tab at all —
  // it drops the Ctrl and sends a plain TAB, so before this a Ctrl+Tab over a
  // terminal quietly triggered completion. Ctrl+Shift+Tab was already free
  // under the Shift rule above, which left a hand-bound pair working in one
  // direction only.
  if (e.key === 'Tab') return true;

  // Specifically whitelisted bare Ctrl keys
  if (SAFE_CTRL_KEYS.has(e.key.toLowerCase())) return true;

  return false;
}

/** A keydown as both matchers read it — `code` only matters to the digit row. */
export type ShortcutKeyEvent = KeyEventLike & { code?: string };

/**
 * True when some document-level wmux listener will act on this keystroke.
 *
 * Covers both families that live on `document`: the rebindable ShortcutAction
 * table, and the numeric index rows (`Ctrl+1…9` / `Ctrl+Alt+1…9`). The index
 * check comes FIRST and deliberately skips `isSafeToIntercept`, mirroring its
 * listener — that handler preventDefaults an index combo unconditionally, so
 * digits like Ctrl+3 (which xterm would otherwise turn into ESC) are claimed
 * even though `3` is not a "safe" bare-Ctrl key.
 */
export function claimsKeyEvent(
  e: ShortcutKeyEvent,
  shortcuts: Readonly<Partial<Record<ShortcutAction, ShortcutBinding>>>,
  keyboardPrefs: Pick<KeyboardPrefs, 'workspaceIndexModifiers' | 'surfaceIndexModifiers'>,
  context: { terminal?: boolean; target?: EditableTargetLike | null; inPage?: boolean; platform?: string; action?: ShortcutAction } = {},
): boolean {
  const platform = context.platform ?? shortcutPlatform();
  // Clipboard belongs to the terminal or native field/page. Main owns Quit,
  // through the application menu or the explicit browser-guest handler.
  if (platform === 'darwin' && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
    && ['c', 'v', 'q'].includes(e.key.toLowerCase())) return false;
  const indexEvent = e as IndexKeyEventLike;
  if (matchIndexShortcut(indexEvent, keyboardPrefs.workspaceIndexModifiers) !== null) return !context.action;
  if (matchIndexShortcut(indexEvent, keyboardPrefs.surfaceIndexModifiers) !== null) return !context.action;

  // Bare function keys included. Three bindings are bare (F1 cheat sheet,
  // F3/Shift+F3 find next/previous) and xterm turns those into escape
  // sequences, so they were dead over a focused terminal exactly like Ctrl+N.
  //
  // F1 is the case that decides this. It opens the shortcut cheat sheet — the
  // one screen whose entire job is telling you what the other keys do — and a
  // terminal is where you are standing when you need it. Leaving it to the PTY
  // makes the feature undiscoverable in the app's default state, which is worse
  // than the cost: F1 is also "help" in some full-screen TUIs, and they no
  // longer receive it. The binding is deliberate and documented, so it should
  // work where it is documented to work.
  // A bare key may only be claimed if it is a NAMED key (F1, F3, PageUp...).
  // Single-character keys are what typing is made of, and useKeyCapture happily
  // records a bare letter as a binding — with no modifier required and no
  // warning — so without this a rebind to `a` would swallow every `a` the user
  // types into the shell. Named keys carry no such risk: nothing types F3.
  if (context.terminal !== false && !e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) return false;
  // Tab is the one NAMED key that is also typing (#249): completion in every
  // shell, field cycling in every TUI, and Shift+Tab is back-tab. Freeing
  // Ctrl+Tab above must not make a bare Tab or Shift+Tab claimable over a
  // terminal — a rebind to either would eat completion outright.
  if (context.terminal !== false && !e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'Tab') return false;

  if (context.terminal !== false && !isSafeToIntercept(e, platform)) return false;
  const match = (Object.entries(shortcuts) as [ShortcutAction, ShortcutBinding][])
    .find(([, binding]) => matchesBinding(e, binding));
  if (!match) return false;
  const [action] = match;
  // Dedicated palette/find listeners may only answer for the first owner too.
  if (context.action && context.action !== action) return false;
  const macGlobalAction = platform === 'darwin' && !!e.metaKey
    && (GLOBAL_IN_PAGE.has(action) || ['splitRight', 'splitDown', 'splitBrowserRight', 'splitBrowserDown'].includes(action));
  if (context.inPage) return GLOBAL_IN_PAGE.has(action) || macGlobalAction;
  // Find must also close its own bar without claiming another editor's Find.
  const ownFindBar = action === 'find' && !!context.target?.closest?.('.find-bar__input');
  return !isEditableTarget(context.target) || GLOBAL_IN_EDITOR.has(action) || macGlobalAction || ownFindBar;
}
