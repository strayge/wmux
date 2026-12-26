/**
 * Where the `wmux` CLI entry points live on this install.
 *
 * The PTY spawner adds the shims to PATH. Legacy instruction checks also
 * need the old install-specific location to recognize unedited guides.
 */
import * as path from 'path';

export function getCliPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) return path.join(process.resourcesPath, 'cli', 'wmux.js');
  } catch { /* Not running in Electron. */ }
  return path.join(__dirname, '../cli/wmux.js');
}

/**
 * Dir holding the `wmux`/`wmux.cmd` shims (each runs `node $WMUX_CLI`).
 *
 * Prepended to PATH in every spawned shell so bare `wmux` resolves in
 * NON-interactive shells too (Claude Code's Bash tool, orchestrator hook
 * scripts) — the interactive `wmux` shell function only exists in the pane's
 * own interactive shell. The dir has no wmux.exe, so there is no PATHEXT
 * collision with the GUI.
 */
export function getCliBinPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'cli-bin');
    }
  } catch {
    // Not running in Electron
  }
  return path.join(__dirname, '../../src/cli-bin');
}
