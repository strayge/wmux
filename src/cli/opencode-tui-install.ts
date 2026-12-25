import fs from 'fs';
import path from 'path';

/**
 * Install/remove the CLI-side (TUI) half of the OpenCode integration (#310).
 *
 * Runs INSIDE the environment that will host the TUI — a WSL distro, a
 * devcontainer, or native Windows — because that is where `$HOME` /
 * `$XDG_CONFIG_HOME` and the shipped plugin files are both reachable. A
 * Windows-side writer for WSL homes would need distro/user discovery, would
 * silently write into arbitrary homes (the #132 consent question at another
 * level), and could not serve devcontainers at all.
 *
 * src/cli ships as standalone JS in `resources/cli`, while
 * `agent-plugin-file.ts` ships inside the asar — so the marker rule cannot be
 * imported here. TUI_PLUGIN_VERSION_RE is a verbatim copy, pinned to the
 * original by a test: two answers to "is this ours?" is the bug that file
 * exists to prevent.
 */
export const TUI_PLUGIN_VERSION_RE = /^\/\/ wmux-plugin-version:[ \t]*(\S+)[ \t]*\r?$/m;

/**
 * Pure: compare embedded version markers to decide whether to re-install.
 * Semantics are `pluginNeedsUpdate`'s: an unversioned SOURCE always
 * reinstalls an owned target; an unmarked TARGET is never replaced.
 */
export function tuiNeedsUpdate(src: string, target: string | null): boolean {
  if (target === null) return true;
  if (!isWmuxTuiFile(target)) return false;
  const s = src.match(TUI_PLUGIN_VERSION_RE)?.[1];
  const t = target.match(TUI_PLUGIN_VERSION_RE)?.[1];
  if (s === undefined) return true;
  return s !== t;
}

/** Is this file one wmux installed? The guard on the uninstall path. */
export function isWmuxTuiFile(contents: string): boolean {
  return TUI_PLUGIN_VERSION_RE.test(contents);
}

/**
 * The OpenCode config directory for the environment this process runs in.
 *
 * XDG counts only when absolute (the spec requires it, and a relative value
 * must not resolve against the pane's cwd), then the same `~/.config/opencode`
 * the server-side installer writes on every platform.
 */
export function opencodeConfigDir(env: NodeJS.ProcessEnv, homedir: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homedir, '.config');
  return path.join(base, 'opencode');
}

/**
 * Where the shipped TUI files live, relative to the running CLI.
 *
 * Packaged: `resources/cli/wmux.js` → `resources/opencode-plugin/` (siblings
 * through extraResources). Dev: `dist/cli/wmux.js` → `resources/opencode-plugin`.
 */
export function opencodePluginSourceDir(
  cliDir: string,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  const candidates = [
    path.join(cliDir, '..', 'opencode-plugin'),
    path.join(cliDir, '..', '..', 'resources', 'opencode-plugin'),
  ];
  return candidates.find(exists) ?? null;
}

const ENTRY_SRC = 'wmux-tui.js';
const CORE_SRC = 'wmux-tui-core.js';
const ENTRY_DST = 'tui.js';
const CORE_DST = 'core.js';

/** Don't follow links or mistake a version marker in an edited copy for ownership. */
function targetFile(dir: string, name: string): string | null {
  const file = path.join(dir, name);
  for (const part of [path.dirname(dir), dir, file]) {
    if (fs.lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing symlink: ${part}`);
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error(`Invalid plugin file: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

export interface TuiInstallResult {
  status: 'installed' | 'current';
  dir: string;
  version: string | null;
}

/**
 * Write `<config>/plugins/wmux-cli/{tui,core}.js`.
 *
 * The discovery path is the one verified live on Windows wmux + a WSL pane
 * against a remote OpenCode server: a directory under `plugins/` resolves
 * `<dir>/tui` through the host's resolver, no package.json needed.
 *
 * Core is written before the entry because the entry's marker is what says
 * "the pair is current" — a crash between the two writes leaves the old
 * marker in place and the next run writes both again.
 */
export function installOpencodeTui(opts: { sourceDir: string; configDir: string }): TuiInstallResult {
  const dir = path.join(opts.configDir, 'plugins', 'wmux-cli');
  const entrySrc = fs.readFileSync(path.join(opts.sourceDir, ENTRY_SRC), 'utf-8');
  const coreSrc = fs.readFileSync(path.join(opts.sourceDir, CORE_SRC), 'utf-8');
  const entryPath = path.join(dir, ENTRY_DST);
  const target = targetFile(dir, ENTRY_DST);
  const version = entrySrc.match(TUI_PLUGIN_VERSION_RE)?.[1] ?? null;

  const coreTarget = targetFile(dir, CORE_DST);
  if ((target !== null && (!isWmuxTuiFile(target) || target.replace(TUI_PLUGIN_VERSION_RE, '') !== entrySrc.replace(TUI_PLUGIN_VERSION_RE, ''))) ||
      (coreTarget !== null && coreTarget !== coreSrc)) {
    throw new Error(`Refusing to overwrite an unowned OpenCode TUI file in ${dir}`);
  }
  if (!tuiNeedsUpdate(entrySrc, target) && coreTarget === coreSrc) return { status: 'current', dir, version };

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, CORE_DST), coreSrc, 'utf-8');
  fs.writeFileSync(entryPath, entrySrc, 'utf-8');
  return { status: 'installed', dir, version };
}

export interface TuiRemoveResult {
  status: 'removed' | 'absent' | 'foreign';
  dir: string;
}

/**
 * Remove our two files, and the directory only when nothing else lives in it.
 * A `tui.js` without our marker is somebody's own file — never delete it, and
 * never guess that its sibling `core.js` is ours either.
 */
export function removeOpencodeTui(opts: { configDir: string; sourceDir?: string }): TuiRemoveResult {
  const dir = path.join(opts.configDir, 'plugins', 'wmux-cli');
  const entry = targetFile(dir, ENTRY_DST);
  if (entry === null) return { status: 'absent', dir };
  const source = opts.sourceDir ?? opencodePluginSourceDir(__dirname);
  const core = targetFile(dir, CORE_DST);
  if (!source || entry !== fs.readFileSync(path.join(source, ENTRY_SRC), 'utf8') ||
      (core !== null && core !== fs.readFileSync(path.join(source, CORE_SRC), 'utf8'))) return { status: 'foreign', dir };
  fs.unlinkSync(path.join(dir, ENTRY_DST));
  if (core !== null) fs.unlinkSync(path.join(dir, CORE_DST));
  try {
    fs.rmdirSync(dir);
  } catch {
    // The user keeps other files there — leave the directory alone.
  }
  return { status: 'removed', dir };
}
