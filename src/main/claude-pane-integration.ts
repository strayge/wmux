/**
 * Launch-local status only; agent homes and persistent hooks are never changed.
 * Linux Claude 2.1.358 dispatched the shipped plugin's args via
 * CLAUDE_CODE_PLUGIN_DIRS/up (including path spaces), offline in a disposable
 * home. WSL uses Python 3 for the guard and Windows interop, not Linux Node.js.
 */
import fs from 'fs';
import { claudePluginIssue } from './claude-context';
import path from 'path';
import { agentPreferences } from './agent-preferences';

const envKey = (env: Record<string, string>, name: string) => process.platform === 'win32'
  ? Object.keys(env).find(k => k.toUpperCase() === name) ?? name : name;

/** A single translated path must not reinterpret an inherited plugin list. */
export function applyClaudeWslPaneEnv(env: Record<string, string>, plugin: string): void {
  const dirs = envKey(env, 'CLAUDE_CODE_PLUGIN_DIRS');
  if (env[dirs]) return;
  const wslEnv = envKey(env, 'WSLENV');
  const entries = (env[wslEnv] ?? '').split(':').filter(Boolean);
  const existing = entries.filter(entry => entry.split('/')[0] === 'CLAUDE_CODE_PLUGIN_DIRS');
  if (existing.length && (existing.length !== 1 || existing[0] !== 'CLAUDE_CODE_PLUGIN_DIRS/up')) return;
  if (!existing.length) entries.push('CLAUDE_CODE_PLUGIN_DIRS/up');
  env[dirs] = plugin;
  env[wslEnv] = entries.join(':');
}

/** A plugin and a settings hook both fire even when their commands match. */
export function applyClaudePaneEnv(env: Record<string, string>, shellType: string): void {
  if (!agentPreferences().claudeStatus) return;
  if (shellType === 'wsl') {
    const { app } = require('electron') as typeof import('electron');
    const plugin = app?.isPackaged ? path.join(process.resourcesPath, 'wmux-claude-status-wsl')
      : path.resolve(__dirname, '../../resources/wmux-claude-status-wsl');
    if (fs.existsSync(path.join(plugin, 'hooks', 'hooks.json'))) applyClaudeWslPaneEnv(env, plugin);
    return;
  }
  if (claudePluginIssue({ CLAUDE_CONFIG_DIR: env[envKey(env, 'CLAUDE_CONFIG_DIR')],
    HOME: env[envKey(env, 'HOME')], USERPROFILE: env[envKey(env, 'USERPROFILE')] })) return;
  const { app } = require('electron') as typeof import('electron');
  const plugin = app?.isPackaged ? path.join(process.resourcesPath, 'wmux-claude-status')
    : path.resolve(__dirname, '../../resources/wmux-claude-status');
  if (plugin.includes(path.delimiter) || !fs.existsSync(path.join(plugin, 'hooks', 'hooks.json'))) return;
  const dirs = envKey(env, 'CLAUDE_CODE_PLUGIN_DIRS');
  const existing = env[dirs];
  if (existing?.split(path.delimiter).some(dir => path.isAbsolute(dir) && !path.relative(dir, plugin))) return;
  env[dirs] = existing ? `${existing}${path.delimiter}${plugin}` : plugin;
}
