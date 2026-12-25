// Renderer resume decisions are made only when creating a PTY. The guards live
// beyond React mounts so moving a pane cannot launch its conversation twice.

import { AGENT_SESSION_FIELD, type AgentSessionProvider, type SurfaceRef } from '../../shared/types';
import type { WorkspacePrefs } from '../store/settings-slice';
import { lastAgentLauncher, mergeResume, piResumeRequested } from '../../shared/agent-launcher';

export const RESTORE_PREFERENCE = {
  claude: 'restoreClaudeSessions',
  codex: 'restoreCodexSessions',
  opencode: 'restoreOpencodeSessions',
  agy: 'restoreAgySessions',
  qwen: 'restoreQwenSessions',
  omp: 'restoreOmpSessions',
  pi: 'restorePiSessions',
} as const satisfies Record<AgentSessionProvider, keyof WorkspacePrefs>;

/** Mirrors the absolute, traversal-free path checks in main/omp-resume.ts. */
function isValidOmpHandle(id: string): boolean {
  if (id.length === 0 || id.length > 4096 || /[\0\r\n]/.test(id)) return false;
  if (!id.toLowerCase().endsWith('.jsonl')) return false;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(id)) return false;
  return /^[a-zA-Z]:[\\/]/.test(id) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(id) || id.startsWith('/');
}

/** Main additionally checks containment and readability of local Pi files. */
function isValidPiHandle(id: string, platform: string): boolean {
  if (id.length === 0 || id.length > 4096) return false;
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  if (/[\u0000-\u001f\u007f"]/.test(id)) return false;
  if (!id.toLowerCase().endsWith('.jsonl')) return false;
  if (!(platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(id))
    && !(id.startsWith('/') && !id.startsWith('//') && !id.includes('\\'))) return false;
  return !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(id);
}

/** Revalidate editable persisted handles before they can become shell arguments. */
function isValidHandle(provider: AgentSessionProvider, id: unknown, platform: string): id is string {
  if (typeof id !== 'string') return false;
  switch (provider) {
    case 'claude': return /^[A-Za-z0-9_-]{8,128}$/.test(id);
    case 'codex': return /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(id);
    case 'opencode': return /^ses_[A-Za-z0-9_]{8,120}$/.test(id);
    case 'agy': return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    case 'qwen': return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
    case 'omp': return isValidOmpHandle(id);
    case 'pi': return isValidPiHandle(id, platform);
  }
}

// Never pruned: forgetting a spent surface could resume it again after its
// shell exits and a later split-tree change remounts the terminal.
const resumedSurfaces = new Set<string>();
const forcedResumeSurfaces = new Set<string>();

/** Tests need to isolate the process-wide once-only guard. */
export function resetResumedSurfaces(): void {
  resumedSurfaces.clear();
}

export function hasResumed(surfaceId: string): boolean {
  return resumedSurfaces.has(surfaceId);
}

/** An explicit reopen bypasses restart preferences for its next create only. */
export function forceResumeOnSpawn(surfaceId: string): void {
  forcedResumeSurfaces.add(surfaceId);
}

/**
 * Fold a verified terminal surface's sole handle into its startup commands.
 *
 * Call only at PTY creation with the exact terminal from a fresh store lookup,
 * never on reattachment. A successful merge spends this surface's one resume.
 * Rejected handles, disabled preferences and different launchers leave that
 * guard unspent. Forced reopen intent is consumed on the first attempt,
 * successful or not. An unchanged base retains its original reference.
 */
export function withAgentResume(opts: {
  base: string[] | undefined;
  surface: SurfaceRef;
  preferences: Partial<WorkspacePrefs>;
  shell?: string;
  platform?: string;
  piScoped?: boolean;
  onPiResumeAttempt?: (file: string) => void;
}): string[] | undefined {
  const { base, surface, preferences, shell, platform = 'win32' } = opts;
  const surfaceId = surface.id;
  const forced = forcedResumeSurfaces.delete(surfaceId);
  let handle: { provider: AgentSessionProvider; id: string } | undefined;
  for (const provider of Object.keys(AGENT_SESSION_FIELD) as AgentSessionProvider[]) {
    const id = surface[AGENT_SESSION_FIELD[provider]];
    // Empty Pi intent on macOS must reach main's exact-session refusal, not
    // silently run a base `pi --continue` against some other conversation.
    if (!id && !(provider === 'pi' && (platform === 'darwin' || opts.onPiResumeAttempt) && id !== undefined)) continue;
    if (handle) return base;
    handle = { provider, id: id! };
  }
  if (!handle) return base;
  const { provider, id } = handle;
  if (!forced && !preferences[RESTORE_PREFERENCE[provider]]) return base;

  if (provider === 'pi') {
    if (!piResumeRequested(base)) return base;
    if (platform === 'darwin') opts.onPiResumeAttempt?.(id);
  }
  const deferredPi = provider === 'pi' && platform === 'win32' && opts.onPiResumeAttempt;
  if (!isValidHandle(provider, id, platform) || resumedSurfaces.has(surfaceId)) {
    // Setup-only profiles remain usable, but a bare launcher could open a different conversation.
    return deferredPi && lastAgentLauncher(base ?? []) ? [] : base;
  }
  if (deferredPi) {
    // Only main knows whether a POSIX cwd will substitute WSL for the requested shell.
    deferredPi(id);
    resumedSurfaces.add(surfaceId);
    return base;
  }
  const next = mergeResume(base, provider, id, shell, platform, opts.piScoped);
  if (!next) return base;
  resumedSurfaces.add(surfaceId);
  return next;
}
