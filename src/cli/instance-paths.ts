/** Main, CLI and hooks need the same defaults. Standalone CLI resources can import only siblings. */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

export function instanceSuffix(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const name = env.WMUX_INSTANCE?.trim();
  if (!name) return '';
  // Mac socket names must fit sockaddr_un even with a long or path-like instance name.
  return '-' + (platform === 'darwin' ? crypto.createHash('sha256').update(name).digest('hex').slice(0, 16) : name);
}

export function getAppDataDir(env = process.env, platform = process.platform, homeDir = os.homedir()): string {
  const suffix = instanceSuffix(env, platform);
  if (platform === 'darwin') return path.posix.join(homeDir, 'Library', 'Application Support', `wmux-macos${suffix}`);
  return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), `wmux${suffix}`);
}

export function getPipeSocketDir(uid = process.getuid?.()): string {
  if (uid === undefined) throw new Error('Unix socket requires a user ID');
  return `/tmp/wmux-macos-${uid}`;
}

/** A server must not bind to a client override inherited from a parent pane. */
export function getPipePath(env = process.env, platform = process.platform, uid = process.getuid?.()): string {
  const suffix = instanceSuffix(env, platform);
  if (platform !== 'darwin') return `\\\\.\\pipe\\wmux${suffix}`;
  return `${getPipeSocketDir(uid)}/wmux${suffix}.sock`;
}

export function cliPipePath(env: NodeJS.ProcessEnv, platform = process.platform, uid = process.getuid?.()): string {
  return env.WMUX_PIPE?.trim() || getPipePath(env, platform, uid);
}

/** Do not send a token to a lookalike directory created by another user under /tmp. */
export function checkLocalEndpoint(endpoint: string): void {
  if (process.platform !== 'darwin') return;
  if (Buffer.byteLength(endpoint) > 103) throw new Error('WMUX_PIPE exceeds the macOS Unix socket path limit');
  const dir = path.dirname(endpoint);
  if (dir !== getPipeSocketDir()) return; // User-selected bridge.
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe wmux socket directory');
  }
  const socket = fs.lstatSync(endpoint);
  if (!socket.isSocket() || socket.uid !== stat.uid) throw new Error('Unsafe wmux socket');
}
