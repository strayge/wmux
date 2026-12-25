import { useEffect, useState } from 'react';
import { localIntegrationEnabled, type AgentPreferences, type IntegrationTarget } from '../../../shared/agent-integrations';
import type { AgentSessionProvider } from '../../../shared/types';
import { RESTORE_PREFERENCE } from '../../hooks/claude-resume-command';
import { useStore } from '../../store';
import { useT } from '../../i18n';

const features = ['status', 'instructions'] as const;
// Resume preferences don't depend on file inspection. Codex has no installer at all.
const resumeAgents = {
  claude: 'Claude Code', codex: 'Codex', pi: 'Pi', opencode: 'OpenCode',
  omp: 'Oh My Pi', agy: 'Antigravity', qwen: 'Qwen Code',
} satisfies Record<AgentSessionProvider, string>;

export default function AgentIntegrationSettings() {
  const t = useT();
  const prefs = useStore(s => s.agentPreferences);
  const workspacePrefs = useStore(s => s.workspacePrefs);
  const setWorkspacePrefs = useStore(s => s.setWorkspacePrefs);
  const [targets, setTargets] = useState<IntegrationTarget[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      setTargets(await window.wmux.integration.inspect());
    } catch {
      setError(t('settings.agents.error'));
    } finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);

  const run = async (action: () => Promise<boolean | void>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (await action()) {
        await refresh();
        setNotice(t('settings.agents.restart'));
      }
    } catch (e) {
      await refresh();
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e));
    } finally { setBusy(false); }
  };

  const localSwitch = (key: keyof AgentPreferences, target?: IntegrationTarget) => {
    const sharedWithWsl = key === 'claudeStatus' && window.wmux.system?.platform === 'win32';
    const blocked = !prefs[key] && key !== 'automaticStatus' && !sharedWithWsl && (!target || !!target.localIssue);
    const label = t(`settings.agents.${key}`);
    return (
      <label className="settings-row">
        <span className="settings-label">
          {label}
          <span className="settings-hint">{t(`settings.agents.${key}.note`)}</span>
        </span>
        <input type="checkbox" className="settings-toggle" aria-label={target ? `${label} · ${target.name}` : label}
          checked={prefs[key]} disabled={busy || blocked}
          onChange={e => void run(() => window.wmux.integration.configure(key, e.target.checked))} />
      </label>
    );
  };

  const fileControls = (target: IntegrationTarget) => (
    <div className="agent-config__files">
      {features.map(feature => {
        const entry = target[feature];
        if (!entry) return null;
        const state = entry.state === 'absent' && !target.available ? 'unavailable' : entry.state;
        const install = state === 'absent';
        const overlap = install && localIntegrationEnabled(prefs, target.id, feature);
        const label = t(feature === 'status' ? 'settings.integration.hooks' : 'settings.integration.instructions');
        const action = t(install ? 'settings.agents.install' : 'settings.agents.remove');
        return (
          <div className="settings-row" key={feature}>
            <div className="settings-label">
              {label}
              {!install && <span className="settings-value"> · {t(`settings.agents.${state}`)}</span>}
              {entry.detail && <span className="settings-hint">{entry.detail}</span>}
              {state === 'conflict' && <>
                {!entry.detail && entry.paths.map(file => <code key={file} dir="ltr">{file}</code>)}
                <span className="settings-hint">{t('settings.agents.review')}</span>
              </>}
            </div>
            {state !== 'conflict' && state !== 'unavailable' && (
              <button className="settings-button" aria-label={`${action} ${target.name} · ${label}`}
                disabled={loading || busy || overlap} onClick={() => void run(() => window.wmux.integration.change(target.id, feature, install))}>
                {action}
              </button>
            )}
          </div>
        );
      })}
      {target.available && features.some(f => target[f]?.state === 'absent' && localIntegrationEnabled(prefs, target.id, f)) && (
        <p className="settings-hint">{t(target.id === 'pi' ? 'settings.agents.piLocalActive' : 'settings.agents.localActive')}</p>
      )}
    </div>
  );

  const provider = (id: string, name: string, target?: IntegrationTarget) => {
    const resume = Object.hasOwn(RESTORE_PREFERENCE, id) ? RESTORE_PREFERENCE[id as AgentSessionProvider] : undefined;
    const states = features.map(f => target?.[f]?.state);
    const state = (['conflict', 'pending', 'legacy', 'installed'] as const).find(s => states.includes(s));
    const local = localIntegrationEnabled(prefs, id, 'status');
    const summary = state ? t(`settings.agents.${state}`) : local && !target?.localIssue ? t('settings.agents.localOnly') : '';
    const localBlocker = id === 'pi' ? state : target?.status?.state;
    return (
      <details className="agent-config__target" key={id}>
        <summary>{name}{summary && <span className="settings-value">{summary}</span>}</summary>
        <div className="agent-config__options">
          {id === 'claude' && localSwitch('claudeStatus', target)}
          {id === 'pi' && localSwitch('piStatus', target)}
          {id === 'pi' && localSwitch('piInstructions', target)}
          {target?.localIssue && <p className="settings-hint">
            {id === 'claude' && window.wmux.system?.platform === 'win32' && 'Windows: '}
            {localBlocker === 'installed' || localBlocker === 'legacy' ? t('settings.agents.persistentActive') : target.localIssue}
          </p>}
          {resume && (
            <label className="settings-row">
              <span className="settings-label">
                {t('settings.agents.resume')}
                <span className="settings-hint">{t(`settings.workspacePanel.${resume}Hint`)}</span>
              </span>
              <input type="checkbox" className="settings-toggle" aria-label={`${t('settings.agents.resume')} · ${name}`}
                checked={workspacePrefs[resume]} onChange={e => setWorkspacePrefs({ [resume]: e.target.checked })} />
            </label>
          )}
          {target && fileControls(target)}
        </div>
      </details>
    );
  };

  return (
    <div className="settings-section agent-config" aria-busy={busy || loading}>
      {localSwitch('automaticStatus')}
      <div className="settings-row">
        <h3 className="settings-section-title">{t('settings.tab.agents')}</h3>
        <button className="settings-button" disabled={busy || loading} onClick={() => { setNotice(''); void refresh(); }}>{t('settings.inventory.refresh')}</button>
      </div>
      {Object.entries(resumeAgents).map(([id, name]) => provider(id, name, targets.find(item => item.id === id)))}
      {targets.filter(target => !Object.hasOwn(resumeAgents, target.id)).map(target => provider(target.id, target.name, target))}
      {(error || notice) && <p className="agent-config__result" role={error ? 'alert' : 'status'}>{error || notice}</p>}
    </div>
  );
}
