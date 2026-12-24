/**
 * wmux instance identity.
 *
 * Set WMUX_INSTANCE=<name> to run wmux as a separate, side-by-side instance:
 * the named pipe and APPDATA directory get a "-<name>" suffix, so a dev build
 * can run alongside an installed production wmux without colliding on the
 * pipe (Windows pipes are exclusive) or overwriting session.json.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { getAppDataDir, instanceSuffix } from '../cli/instance-paths';

export { getAppDataDir, getPipePath, getPipeSocketDir } from '../cli/instance-paths';

export function ensurePrivateDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
    throw new Error(`Unsafe wmux private directory: ${dir}`);
  }
  fs.chmodSync(dir, 0o700);
}

/**
 * Non-roaming AppData directory (LocalAppData).
 * Carries the same suffix as the pipe and APPDATA dir.
 *
 * The suffix is not cosmetic (D5): a dev build and a production build each
 * keep their own worktree root and their own record of what they created, so
 * neither ever treats the other's checkouts as its own.
 */
export function getLocalAppDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir(),
): string {
  if (platform === 'darwin') return `${getAppDataDir(env, platform, homeDir)}-local`;
  const base = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  return path.join(base, `wmux${instanceSuffix(env, platform)}`);
}

/**
 * Windows taskbar identity. Carries the same suffix as the pipe and the
 * APPDATA dir, and for the same reason.
 *
 * Windows resolves an AppUserModelId to exactly ONE executable. A dev build
 * that keeps the production id therefore repoints `com.wmux.app` at its own
 * node_modules/electron/dist/electron.exe the moment it starts: from then on
 * the INSTALLED app's taskbar button borrows the dev binary's name and icon —
 * it reads "Electron" — and the user's pinned button is orphaned, because a
 * pin is keyed on that id (see build/installer.nsh). Neither heals when the
 * dev build exits; the association outlives it.
 *
 * That is the one identity WMUX_INSTANCE did not already isolate, which made
 * "run the dev build side by side" quietly destructive to a real install.
 */
export function getAppUserModelId(): string {
  return `com.wmux.app${instanceSuffix(process.env, 'win32')}`;
}

/**
 * Path to the per-instance auth token used to authenticate privileged (V2)
 * pipe requests. Stored under the instance's APPDATA dir, which is only
 * readable by the current user — so only processes running as this user can
 * read the token and drive the pipe (preventing the unauthenticated local RCE
 * via agent.spawn / browser.eval / markdown.load_file).
 */
export function getPipeTokenPath(): string {
  return path.join(getAppDataDir(), 'pipe-token');
}

/**
 * Reads the auth token a CLI/hook client must send. Resolution order:
 *   1. WMUX_PIPE_TOKEN env var (injected by wmux into spawned shells)
 *   2. the token file in APPDATA (for clients launched outside a wmux shell)
 * Returns '' when none is available.
 */
export function readPipeToken(): string {
  const fromEnv = process.env.WMUX_PIPE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return fs.readFileSync(getPipeTokenPath(), 'utf-8').trim();
  } catch {
    return '';
  }
}

/**
 * Loads the existing instance token or generates+persists a new one. Called by
 * the main process at startup. The file is written with 0600 so other users
 * on the machine cannot read it, and replaces any inherited token before
 * child environments are created.
 */
export function ensurePipeToken(): string {
  const tokenPath = getPipeTokenPath();
  let token = '';
  if (process.platform === 'darwin') {
    ensurePrivateDirectory(path.dirname(tokenPath));
    try {
      const stat = fs.lstatSync(tokenPath);
      if (!stat.isFile() || stat.uid !== process.getuid?.()) {
        throw new Error(`Unsafe wmux pipe token: ${tokenPath}`);
      }
      token = fs.readFileSync(tokenPath, 'utf-8').trim();
      if (token) fs.chmodSync(tokenPath, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  } else {
    try {
      token = fs.readFileSync(tokenPath, 'utf-8').trim();
    } catch {
      // No token yet — fall through and create one.
    }
  }
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tokenPath, token, { encoding: 'utf-8', mode: 0o600 });
      fs.chmodSync(tokenPath, 0o600);
    } catch (err) {
      if (process.platform === 'darwin') throw err;
      console.warn('[wmux] Failed to persist pipe token:', err);
    }
  }
  process.env.WMUX_PIPE_TOKEN = token;
  return token;
}

/**
 * Timing-safe comparison of two tokens.
 */
export function tokensMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  try {
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}
