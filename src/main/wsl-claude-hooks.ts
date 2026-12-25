/** Explicit, target-specific WSL Claude status hooks. No timers or startup reconciliation. */
import { execFile } from 'child_process';
import * as fs from 'fs';
import path from 'path';
import { readIntegrationFile, writeIntegrationFile } from './integration-file';
import { applyWmuxHookCommands, removeWmuxHooks } from './claude-context';
import { system32 } from './system32';
import { integrationT } from './agent-integration-i18n';
import type { IntegrationEntry, IntegrationFeature, IntegrationTarget } from '../shared/agent-integrations';
import { assertArtifactsSafe, inspectArtifacts, rememberArtifacts, removeArtifacts, type IntegrationArtifact } from './integration-ownership';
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
export const defaultWslBoundary: WslBoundary = {
  runningDistros: () => distroNames(true),
  allDistros: () => distroNames(false),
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
  const before = entry(location.file);
  if (expected && JSON.stringify(before) !== JSON.stringify(expected)) throw new Error('WSL integration changed since confirmation; review it again');
  const artifacts = [artifact(location.file)];
  assertArtifactsSafe(artifacts);
  if (install) {
    const settings = JSON.parse(readIntegrationFile(location.file) ?? '{}');
    writeIntegrationFile(location.file, JSON.stringify(applyWslClaudeHooks(settings), null, 2) + '\n');
    rememberArtifacts(artifacts);
  } else removeArtifacts(artifacts);
  const after = entry(location.file);
  if (after.state !== (install ? 'installed' : 'absent')) throw new Error(`Could not verify WSL ${distro} hooks ${install ? 'installation' : 'removal'}`);
}
