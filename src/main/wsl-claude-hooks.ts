/** Explicit, target-specific WSL Claude status hooks. No timers or startup reconciliation. */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import path from 'path';
import { MAX_INTEGRATION_FILE_BYTES, readIntegrationFile } from './integration-file';
import { applyWmuxHookCommands, removeWmuxHooks } from './claude-context';
import { system32 } from './system32';
import { integrationT } from './agent-integration-i18n';
import type { IntegrationEntry, IntegrationFeature, IntegrationTarget } from '../shared/agent-integrations';
import { artifactPayload, inspectArtifacts, rememberArtifact, type IntegrationArtifact } from './integration-ownership';
export const WSL_HOOK_HELPER = 'wmux-hook-wsl.sh';
export function wslHookCommand(args: string): string {
  const helper = `\${WMUX_BASH_SCRIPT%/*}/${WSL_HOOK_HELPER}`;
  return `[ ! -f "${helper}" ] || sh "${helper}" ${args}`;
}
export function applyWslClaudeHooks(settings: unknown): any {
  return applyWmuxHookCommands(settings, { tool: tool => wslHookCommand(tool), event: event => wslHookCommand(`--event ${event}`) });
}
export function removeWslClaudeHooks(settings: unknown): any { return removeWmuxHooks(settings); }
export function decodeWslOutput(buf: Buffer): string { return (buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^\uFEFF/, ''); }
export function parseWslDistroList(buf: Buffer): string[] { return decodeWslOutput(buf).split(/\r?\n/).map(line => line.trim()).filter(Boolean); }
export function isSkippedDistro(name: string): boolean { return /^docker-desktop(-data)?$/i.test(name); }
export function isInsideDistro(winPath: string, distro: string): boolean {
  const lower = winPath.toLowerCase();
  const name = distro.toLowerCase();
  return lower.startsWith(`\\\\wsl.localhost\\${name}\\`) || lower.startsWith(`\\\\wsl$\\${name}\\`);
}
export type WslSettingsLocation = { file: string } | { outside: string } | null;
export interface WslBoundary {
  runningDistros(): Promise<string[]>;
  allDistros?(): Promise<string[]>;
  claudeSettingsPath(distro: string): Promise<WslSettingsLocation>;
  writeSettings(distro: string, file: string, before: string | null, text: string): Promise<void>;
}
function runWsl(args: string[]): Promise<Buffer | null> {
  return new Promise(resolve => {
    try { execFile(system32('wsl.exe'), args, { encoding: 'buffer', windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout)); } catch { resolve(null); }
  });
}
async function distroNames(running: boolean): Promise<string[]> {
  if (process.platform !== 'win32' || !fs.existsSync(system32('wsl.exe'))) return [];
  const result = await runWsl(['--list', ...(running ? ['--running'] : []), '--quiet']);
  return result ? parseWslDistroList(result) : [];
}
/**
 * Run only fixed shell code; neither paths nor JSON become shell source. Stage on
 * the Linux filesystem so UNC permissions cannot silently replace Linux metadata.
 * Recheck contents and identity immediately before rename; sh cannot provide a
 * compare-and-swap rename against an uncooperative writer in that final interval.
 */
export const WSL_SETTINGS_WRITE_SCRIPT = `set -eu
PATH=/usr/bin:/bin
export PATH
LC_ALL=C
export LC_ALL
umask 077
file=$1
expected=$2
replacement=$3
fail() { printf '%s\\n' "$*" >&2; exit 1; }
case "$file" in /*) ;; *) fail 'Expected an absolute Linux settings path' ;; esac
case "$file" in */../*|*/./*|*//*|*/..|*/.) fail 'Noncanonical settings path' ;; esac
dir=\${file%/*}
[ -n "$dir" ] || dir=/
check_directory() {
  cursor=$dir
  while :; do
    [ ! -L "$cursor" ] && [ -d "$cursor" ] || fail 'Linked or missing settings directory'
    [ "$cursor" != / ] || break
    cursor=\${cursor%/*}
    [ -n "$cursor" ] || cursor=/
  done
}
check_file() {
  [ ! -L "$file" ] && [ -f "$file" ] || fail 'Expected a nonlinked regular settings file'
  [ "$(stat -c %h -- "$file")" = 1 ] || fail 'Hard-linked settings file'
}
hash_file() { sha256sum < "$1" | cut -d ' ' -f 1; }
snapshot() { stat -c '%d:%i:%h:%u:%g:%f:%s:%y:%z' -- "$file"; }
check_directory
if [ "$expected" = absent ]; then
  [ ! -e "$file" ] && [ ! -L "$file" ] || fail 'Settings changed since review'
else
  check_file
  original=$(snapshot)
  [ "$(hash_file "$file")" = "$expected" ] || fail 'Settings changed since review'
  uid=$(stat -c %u -- "$file")
  gid=$(stat -c %g -- "$file")
  mode=$(stat -c %a -- "$file")
fi
tmp=$(mktemp -- "$dir/.wmux-settings.XXXXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$tmp"
[ "$(hash_file "$tmp")" = "$replacement" ] || fail 'Incomplete settings payload'
if [ "$expected" != absent ]; then
  [ "$(stat -c %u -- "$tmp")" = "$uid" ] || chown -- "$uid" "$tmp"
  [ "$(stat -c %g -- "$tmp")" = "$gid" ] || chgrp -- "$gid" "$tmp"
  chmod -- "$mode" "$tmp"
  [ "$(stat -c '%u:%g:%a' -- "$tmp")" = "$uid:$gid:$mode" ] || fail 'Cannot preserve settings metadata'
else
  chmod 600 -- "$tmp"
  [ "$(stat -c %a -- "$tmp")" = 600 ] || fail 'Cannot create private settings'
fi
check_directory
if [ "$expected" = absent ]; then
  # A no-replace link publishes a new file without overwriting a concurrent create.
  ln -T -- "$tmp" "$file"
else
  check_file
  [ "$(snapshot)" = "$original" ] && [ "$(hash_file "$file")" = "$expected" ] || fail 'Settings changed during write'
  mv -fT -- "$tmp" "$file"
fi
`;

/** Only the already-confirmed UNC path may select the distro-local destination. */
export function wslSettingsWriteArgs(distro: string, file: string, before: string | null, text: string): string[] {
  if (!isInsideDistro(file, distro)) throw new Error('Settings path is outside the selected WSL distro');
  const linux = '/' + file.split('\\').slice(4).join('/');
  if (!linux.endsWith('/.claude/settings.json') || linux.includes('\0')) throw new Error('Invalid WSL settings path');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  return ['-d', distro, '--cd', '/', '--exec', '/bin/sh', '-c', WSL_SETTINGS_WRITE_SCRIPT, 'wmux-settings', linux, before === null ? 'absent' : hash(before), hash(text)];
}

export const defaultWslBoundary: WslBoundary = {
  runningDistros: () => distroNames(true),
  allDistros: () => distroNames(false),
  async writeSettings(distro, file, before, text) {
    const args = wslSettingsWriteArgs(distro, file, before, text);
    if (!(await distroNames(true)).includes(distro)) throw new Error(`WSL distro ${distro} stopped; no files were changed`);
    await new Promise<void>((resolve, reject) => {
      const child = execFile(system32('wsl.exe'), args, { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
        if (error) reject(new Error(`Could not safely write WSL settings: ${stderr.trim() || error.message}`));
        else resolve();
      });
      child.stdin?.on('error', () => { /* An early refusal closes stdin; the process callback reports it. */ });
      child.stdin?.end(text);
    });
  },
  async claudeSettingsPath(distro) {
    if (!(await distroNames(true)).includes(distro)) return null;
    const linux = await runWsl(['-d', distro, '--cd', '~', '--exec', 'pwd', '-P']);
    const linuxPath = linux ? decodeWslOutput(linux).trim() : '';
    if (!linuxPath.startsWith('/') || !(await distroNames(true)).includes(distro)) return null;
    const win = await runWsl(['-d', distro, '--exec', 'wslpath', '-w', linuxPath]);
    const winPath = win ? decodeWslOutput(win).trim() : '';
    return !winPath ? null : isInsideDistro(winPath, distro) ? { file: path.win32.join(winPath, '.claude', 'settings.json') } : { outside: winPath };
  },
};
function artifact(file: string): IntegrationArtifact { return { path: file, kind: 'hooks', expected: JSON.stringify(applyWslClaudeHooks({})) }; }
function entry(file: string): IntegrationEntry {
  return inspectArtifacts([artifact(file)]);
}
export async function listWslIntegrations(boundary: WslBoundary = defaultWslBoundary, selected?: string): Promise<IntegrationTarget[]> {
  const running = await boundary.runningDistros();
  const names = boundary.allDistros ? await boundary.allDistros() : running;
  const targets: IntegrationTarget[] = [];
  const t = integrationT();
  for (const distro of names.filter(name => !isSkippedDistro(name) && (selected === undefined || name === selected))) {
    const target: IntegrationTarget = { id: `wsl:${distro}`, name: `Claude Code — WSL ${distro}`, available: false, status: { paths: [`${distro}:~/.claude/settings.json`], state: 'unavailable', detail: t('settings.agents.detail.wslStopped') } };
    if (running.includes(distro)) {
      try {
        const location = await boundary.claudeSettingsPath(distro);
        if (location && 'file' in location) {
          target.available = fs.lstatSync(path.dirname(location.file), { throwIfNoEntry: false })?.isDirectory() === true;
          if (target.available) target.status = entry(location.file);
          else target.status!.detail = t('settings.agents.detail.wslMissing');
        } else target.status!.detail = t(location && 'outside' in location ? 'settings.agents.detail.wslOutside' : 'settings.agents.detail.wslUnavailable');
      } catch (error: any) {
        target.status = { ...target.status!, state: 'conflict', detail: t('settings.agents.detail.wslFailed').replace('{error}', () => error.message) };
      }
    }
    targets.push(target);
  }
  return targets;
}
export async function changeWslIntegration(distro: string, feature: IntegrationFeature, install: boolean, expected?: IntegrationEntry, boundary: WslBoundary = defaultWslBoundary): Promise<void> {
  if (feature !== 'status') throw new Error('WSL Claude supports status hooks only');
  if (isSkippedDistro(distro) || !(await boundary.runningDistros()).includes(distro)) throw new Error(`WSL distro ${distro} is not running; no files were changed`);
  const location = await boundary.claudeSettingsPath(distro);
  if (!location || 'outside' in location || !fs.lstatSync(path.dirname(location.file), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Claude settings are unavailable inside WSL distro ${distro}`);
  if (!(await boundary.runningDistros()).includes(distro)) throw new Error(`WSL distro ${distro} stopped; no files were changed`);
  const artifacts = [artifact(location.file)];
  const raw = readIntegrationFile(location.file);
  // Ownership, confirmation and the Linux writer all check this same snapshot.
  const before = inspectArtifacts(artifacts, raw);
  if (expected && JSON.stringify(before) !== JSON.stringify(expected)) throw new Error('WSL integration changed since confirmation; review it again');
  if (before.state === 'conflict') throw new Error(before.detail);
  let verified: string | null = null;
  if (install || (raw !== null && artifactPayload(artifacts[0], raw) !== null)) {
    const settings = JSON.parse(raw ?? '{}');
    const next = install ? applyWslClaudeHooks(settings) : removeWslClaudeHooks(settings);
    const text = JSON.stringify(next, null, 2) + '\n';
    if (Buffer.byteLength(text, 'utf8') > MAX_INTEGRATION_FILE_BYTES) throw new Error('Generated WSL settings exceed the 2 MiB integration file limit; no files were changed');
    await boundary.writeSettings(distro, location.file, raw, text);
    if (readIntegrationFile(location.file) !== text) throw new Error('WSL settings changed during verification; no ownership receipt was saved');
    if (install) verified = text;
  }
  rememberArtifact(artifacts[0], verified);
  const after = entry(location.file);
  if (after.state !== (install ? 'installed' : 'absent')) throw new Error(`Could not verify WSL ${distro} hooks ${install ? 'installation' : 'removal'}`);
}
