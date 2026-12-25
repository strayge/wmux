export interface NativeModelPreferences {
  favorites: string[];
  hidden: string[];
  recent: string[];
  defaultModel?: string;
  remember: boolean;
  levels: Record<string, string>;
}

export type NativeModelChange =
  | { kind: 'favorite' | 'hidden' | 'default'; key: string; enabled: boolean }
  | { kind: 'remember'; enabled: boolean };

/** A provider may expose the same ID as another, including IDs containing slashes. */
export function nativeModelKey(provider: string, id: string): string {
  return JSON.stringify([provider, id]);
}
