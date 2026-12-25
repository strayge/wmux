/** Launch-local Pi resources: no home writes, PATH interception, or shell aliases. */
import * as path from 'path';
import { agentPreferences } from './agent-preferences';
import { getInstructionsPath } from './agent-instructions';

export function piPaneExtensionPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) return path.join(process.resourcesPath, 'pi-extension', 'wmux.js');
  } catch { /* Not running in Electron. */ }
  return path.resolve(__dirname, '../../resources/pi-extension/wmux.js');
}

/** Snapshot consent for this new PTY; only explicit wmux launches load the file. */
export function applyPiPaneEnv(env: Record<string, string>, shellType: string): void {
  // Inherited values are not consent for a new pane.
  for (const key of Object.keys(env)) {
    if (/^WMUX_PI_(EXTENSION|STATUS|INSTRUCTIONS|REFERENCE|IMAGE_PROTOCOL)$/i.test(key)) delete env[key];
  }
  const preferences = agentPreferences();
  if (!preferences.piStatus && !preferences.piInstructions) return;
  Object.assign(env, {
    WMUX_PI_EXTENSION: piPaneExtensionPath(),
    WMUX_PI_IMAGE_PROTOCOL: 'kitty',
    WMUX_PI_STATUS: preferences.piStatus ? '1' : '0',
    WMUX_PI_INSTRUCTIONS: preferences.piInstructions ? '1' : '0',
    WMUX_PI_REFERENCE: getInstructionsPath(),
  });
  if (shellType === 'wsl') {
    const key = Object.keys(env).find(key => key.toUpperCase() === 'WSLENV') ?? 'WSLENV';
    const names = new Set(['WMUX_PI_EXTENSION', 'WMUX_PI_STATUS', 'WMUX_PI_INSTRUCTIONS', 'WMUX_PI_REFERENCE', 'WMUX_PI_IMAGE_PROTOCOL']);
    const previous = (env[key] ?? '').split(':').filter(entry => entry && !names.has(entry.split('/')[0].toUpperCase()));
    env[key] = [...previous, 'WMUX_PI_EXTENSION/up', 'WMUX_PI_STATUS/u', 'WMUX_PI_INSTRUCTIONS/u', 'WMUX_PI_REFERENCE/up', 'WMUX_PI_IMAGE_PROTOCOL/u'].join(':');
  }
}
