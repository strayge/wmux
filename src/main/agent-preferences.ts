import { AGENT_PREFERENCES_KEY, normalizeAgentPreferences, type AgentPreferences } from '../shared/agent-integrations';
import { loadSettings, saveSetting } from './settings-store';
import { integrationT } from './agent-integration-i18n';

// The old blanket grant deliberately has no bearing on new panes or installers.
let current: AgentPreferences | undefined;
export function agentPreferences(): AgentPreferences {
  return current ??= normalizeAgentPreferences(loadSettings()[AGENT_PREFERENCES_KEY]);
}

export function automaticStatusEnabled(): boolean {
  return agentPreferences().automaticStatus;
}

export function saveAgentPreference(key: keyof AgentPreferences, value: boolean): AgentPreferences {
  const next = { ...agentPreferences(), [key]: value };
  if (!saveSetting(AGENT_PREFERENCES_KEY, next)) throw new Error(integrationT()('settings.agents.error.savePreferences'));
  return current = next;
}
