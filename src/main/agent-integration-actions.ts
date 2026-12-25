import { dialog, type BrowserWindow } from 'electron';
import { changeIntegration, inspectLocalIntegration } from './agent-integration';
import { listWslIntegrations } from './wsl-claude-hooks';
import { claudePluginIssue } from './claude-context';
import { agentPreferences, saveAgentPreference } from './agent-preferences';
import { integrationT } from './agent-integration-i18n';
import { localIntegrationEnabled, type AgentPreferences, type IntegrationFeature } from '../shared/agent-integrations';

// One interaction at a time across desktop windows, including the confirmation interval.
let busy = false;
async function exclusive<T>(run: () => Promise<T>): Promise<T> {
  if (busy) throw new Error(integrationT()('settings.agents.error.busy'));
  busy = true;
  try { return await run(); } finally { busy = false; }
}

export function configureAgent(key: keyof AgentPreferences, value: boolean, owner: () => BrowserWindow) {
  return exclusive(async () => {
    const t = integrationT();
    if (typeof key !== 'string' || !Object.hasOwn(agentPreferences(), key) || typeof value !== 'boolean') {
      throw new Error(t('settings.agents.error.invalidPreference'));
    }
    // On Windows this also enables WSL. Each launch checks its own configuration.
    if (value && key === 'claudeStatus' && process.platform !== 'win32') {
      const issue = claudePluginIssue();
      if (issue) throw new Error(issue);
    }
    if (value && (key === 'piInstructions' || key === 'piStatus')) {
      const target = inspectLocalIntegration('pi');
      if (!target || target.localIssue) throw new Error(target?.localIssue ?? t('settings.agents.error.piUnavailable'));
    }
    owner();
    return saveAgentPreference(key, value);
  });
}

/** Only main can resolve a target, describe its files, and authorize the displayed change. */
export function confirmIntegration(id: string, feature: IntegrationFeature, install: boolean, owner: () => BrowserWindow) {
  return exclusive(async () => {
    const t = integrationT();
    if (typeof id !== 'string' || (feature !== 'status' && feature !== 'instructions') || typeof install !== 'boolean') {
      throw new Error(t('settings.agents.error.invalidRequest'));
    }
    const target = id.startsWith('wsl:') ? (await listWslIntegrations(undefined, id.slice(4)))[0] : inspectLocalIntegration(id);
    const entry = target?.[feature];
    if (!target || !entry || !entry.paths.length || (install ? !target.available || entry.state !== 'absent'
      : !['installed', 'legacy', 'pending'].includes(entry.state))) {
      throw new Error(t('settings.agents.error.changed'));
    }
    if (install && localIntegrationEnabled(agentPreferences(), id, feature)) {
      throw new Error(t('settings.agents.error.localActive'));
    }
    const action = t(install ? 'settings.agents.confirm.install' : 'settings.agents.confirm.remove');
    const message = t(install
      ? feature === 'status' ? 'settings.agents.confirm.installStatus' : 'settings.agents.confirm.installInstructions'
      : feature === 'status' ? 'settings.agents.confirm.removeStatus' : 'settings.agents.confirm.removeInstructions');
    const detail = [
      t(install ? 'settings.agents.confirm.installScope' : 'settings.agents.confirm.removeScope'),
      install && feature === 'status' && (id === 'claude' || id.startsWith('wsl:'))
        ? t('settings.agents.confirm.claudePrivacy') : '',
      entry.detail, entry.paths.join('\n'), t('settings.agents.restart'),
    ].filter(Boolean).join('\n\n');
    const answer = await dialog.showMessageBox(owner(), {
      type: 'question', buttons: [t('settings.agents.confirm.cancel'), action], defaultId: 0, cancelId: 0, noLink: true,
      message: message.replace('{agent}', () => target.name), detail,
    });
    if (answer.response !== 1) return false;
    owner();
    await changeIntegration(id, feature, install, entry);
    return true;
  });
}
