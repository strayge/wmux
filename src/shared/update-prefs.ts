export const UPDATE_PREFS_KEY = 'wmux-update-prefs';

export interface UpdatePrefs {
  autoCheck: boolean;
}

/** Only an explicit opt-out disables checks in older or user-edited settings. */
export function normalizeUpdatePrefs(value: unknown): UpdatePrefs {
  return { autoCheck: (value as Partial<UpdatePrefs> | null)?.autoCheck !== false };
}
