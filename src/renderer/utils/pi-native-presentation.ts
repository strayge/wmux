/** Transient document state survives reparenting, never session serialization. */
import type { TranslationKey, Translator } from '../i18n/core';

/** Stable keys keep notice expiry independent of the current UI language. */
export type PiNotice = string | { key: TranslationKey; error?: string };

const piErrorKeys: Record<string, TranslationKey> = {
  'Invalid saved Native Pi target or session file': 'pi.error.invalidSavedSession',
  'Native Pi restore failed': 'pi.error.restoreFailed',
  'Native Pi did not start': 'pi.error.didNotStart',
  'Native Pi exited': 'pi.error.exited',
  'Native Pi runtime is not safely closed': 'pi.error.notClosed',
  'Native Pi session missing, empty or not a regular file': 'pi.error.sessionMissing',
  'Native Pi session already has a writer': 'pi.error.sessionWriter',
  'Native Pi restored a different or missing session': 'pi.error.sessionMismatch',
  'Native Pi is shutting down': 'pi.error.shuttingDown',
  'Native Pi launch cancelled': 'pi.error.launchCancelled',
  'Native Pi target is unavailable on this platform': 'pi.error.targetUnavailable',
  'Native Pi is not live': 'pi.error.notLive',
  'Stale Pi dialog': 'pi.error.staleDialog',
  'User-installed Pi npm launcher not found on PATH': 'pi.error.launcherMissing',
  'Native Pi directory does not exist': 'pi.error.directoryMissing',
  'Unsupported Pi npm installation': 'pi.error.unsupportedInstallation',
};

export function piErrorText(error: string, t: Translator): string {
  // Match only complete application-owned errors; provider text and raw diagnostics stay intact.
  const message = error.replace(/^(?:Error: )?(?:Error invoking remote method 'pi-native:[^']+': )?(?:Error: )?/, '');
  const key = Object.hasOwn(piErrorKeys, message) ? piErrorKeys[message] : undefined;
  return key ? t(key) : error;
}

export function piNoticeText(notice: PiNotice, t: Translator): string {
  return typeof notice === 'string' ? piErrorText(notice, t) : t(notice.key).replace('{error}', () => piErrorText(notice.error ?? '', t));
}

export interface PiPresentation {
  draft: string;
  subagents?: {
    generation: string;
    selected?: string;
    expanded: boolean;
    order: string[];
    listTop: number;
    scroll: Map<string, number>;
    tailHeight?: number;
    nonEditorTailHeight?: number;
  };
  editorHeight?: number;
  startPending?: boolean;
  startOwner?: string;
  startError?: string;
  requestTarget?: import('../../shared/pi-native-state').PiNativeStart;
  metadataToken?: number;
  startRevision?: number;
  dialogs: Map<string, { value: string; pending?: boolean }>;
  dialogNotice?: PiNotice;
  promptPending?: boolean;
  promptNotice?: PiNotice;
  onPromptSettled?: () => void;
  follow: boolean;
  top: number;
  anchor?: { id: string; offset: number };
  expanded: Set<string>;
}
const states = new Map<string, PiPresentation>();
export function piPresentation(id: string): PiPresentation {
  let state = states.get(id);
  if (!state) {
    state = { draft: '', dialogs: new Map(), follow: true, top: 0, expanded: new Set() };
    states.set(id, state);
  }
  return state;
}
export function isCurrentPiPresentation(id: string, state: PiPresentation): boolean {
  return states.get(id) === state;
}
export function disposePiPresentation(id: string): void { states.delete(id); }
