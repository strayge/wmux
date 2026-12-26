/** Native Pi's resource path and terminal image capability; no terminal extension injection. */
import * as path from 'path';

export function piPaneExtensionPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) return path.join(process.resourcesPath, 'pi-extension', 'wmux.js');
  } catch { /* Not running in Electron. */ }
  return path.resolve(__dirname, '../../resources/pi-extension/wmux.js');
}

/** A terminal must never inherit native ownership or retired scoped integration flags. */
export function applyPiPaneEnv(env: Record<string, string>, shellType: string): void {
  const retired = /^WMUX_(?:PI_(?:EXTENSION|STATUS|INSTRUCTIONS|REFERENCE|IMAGE_PROTOCOL|OWNER)|NATIVE_PI)$/i;
  for (const key of Object.keys(env)) {
    if (retired.test(key)) delete env[key];
    if (key.toUpperCase() === 'WSLENV') {
      env[key] = env[key].split(':').filter(entry => entry && !retired.test(entry.split('/')[0])).join(':');
    }
  }
  env.WMUX_PI_IMAGE_PROTOCOL = 'kitty';
  if (shellType === 'wsl') {
    const key = Object.keys(env).find(key => key.toUpperCase() === 'WSLENV') ?? 'WSLENV';
    env[key] = [env[key], 'WMUX_PI_IMAGE_PROTOCOL/u'].filter(Boolean).join(':');
  }
}
