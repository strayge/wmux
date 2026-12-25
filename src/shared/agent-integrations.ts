export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';

export type IntegrationFeature = 'status' | 'instructions';
export interface IntegrationEntry {
  paths: string[];
  state: 'absent' | 'installed' | 'legacy' | 'conflict' | 'pending' | 'unavailable';
  detail?: string;
  revision?: string;
}
export interface IntegrationTarget {
  id: string;
  name: string;
  available: boolean;
  localIssue?: string;
  status?: IntegrationEntry;
  instructions?: IntegrationEntry;
}

/** These switches configure wmux itself. None grants permission to edit another app's files. */
export const AGENT_PREFERENCES_KEY = 'wmux-agent-preferences';
export interface AgentPreferences {
  automaticStatus: boolean;
  piStatus: boolean;
  piInstructions: boolean;
  claudeStatus: boolean;
}

/** Pi uses one extension for both features; Claude's instructions are independent of its plugin. */
export function localIntegrationEnabled(prefs: AgentPreferences, id: string, feature: IntegrationFeature): boolean {
  return id === 'pi' ? prefs.piStatus || prefs.piInstructions : id === 'claude' && feature === 'status' && prefs.claudeStatus;
}

export function normalizeAgentPreferences(value: unknown): AgentPreferences {
  const prefs = value as Partial<AgentPreferences> | undefined;
  return {
    automaticStatus: prefs?.automaticStatus !== false,
    piStatus: prefs?.piStatus === undefined || prefs.piStatus === true,
    piInstructions: prefs?.piInstructions === undefined || prefs.piInstructions === true,
    claudeStatus: prefs?.claudeStatus === undefined || prefs.claudeStatus === true,
  };
}
