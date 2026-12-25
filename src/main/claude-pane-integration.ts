import fs from 'fs';
import { claudePluginIssue } from './claude-context';
import path from 'path';
import { agentPreferences } from './agent-preferences';

/** A plugin and a settings hook both fire even when their commands match. */
export function applyClaudePaneEnv(env: Record<string, string>, shellType: string): void {
  if (shellType === 'wsl' || !agentPreferences().claudeStatus) return;
  const key = (name: string) => process.platform === 'win32'
    ? Object.keys(env).find(k => k.toUpperCase() === name) ?? name : name;
  if (claudePluginIssue({ CLAUDE_CONFIG_DIR: env[key('CLAUDE_CONFIG_DIR')],
    HOME: env[key('HOME')], USERPROFILE: env[key('USERPROFILE')] })) return;
  const { app } = require('electron') as typeof import('electron');
  const plugin = app?.isPackaged ? path.join(process.resourcesPath, 'wmux-claude-status')
    : path.resolve(__dirname, '../../resources/wmux-claude-status');
  if (plugin.includes(path.delimiter) || !fs.existsSync(path.join(plugin, 'hooks', 'hooks.json'))) return;
  const dirs = key('CLAUDE_CODE_PLUGIN_DIRS');
  const existing = env[dirs];
  if (existing?.split(path.delimiter).some(dir => path.isAbsolute(dir) && !path.relative(dir, plugin))) return;
  env[dirs] = existing ? `${existing}${path.delimiter}${plugin}` : plugin;
}
