import { AGENT_SESSION_FIELD, type SurfaceId } from '../shared/types';
import { getAgentSession, isSessionMissing, SESSION_VALIDATORS } from './agent-state';
import { mapSurfaces } from './claude-resume';

const SESSION_FIELDS = [...Object.values(AGENT_SESSION_FIELD), 'claudeSessionHost'] as const;

/**
 * Stamp the persisted copy only. Reports replace other providers, deliberate
 * exits clear, and silence keeps restored handles — including unopened tabs.
 * A dead PTY's orphaned handle follows the same rules as a live report.
 */
export function stampAgentSessionIds<T>(tree: T): T {
  return mapSurfaces(tree, surface => {
    if (surface.type !== 'terminal') return surface;
    const id = surface.id as SurfaceId;
    const session = getAgentSession(id);
    if (session === undefined) {
      // Only an exact Codex refusal can invalidate a silent tab's recovery id.
      const saved = surface.codexSessionId;
      if (typeof saved !== 'string' || !isSessionMissing(id, 'codex', saved)) return surface;
      const stamped = { ...surface };
      delete stamped.codexSessionId;
      return stamped;
    }

    const next: Partial<Record<typeof SESSION_FIELDS[number], string>> = {};
    if (session && SESSION_VALIDATORS[session.provider](session.sessionId)) {
      const { provider, sessionId, host } = session;
      next[AGENT_SESSION_FIELD[provider]] = provider === 'qwen' ? sessionId.toLowerCase() : sessionId;
      if (provider === 'claude' && host === 'wsl') next.claudeSessionHost = host;
      if (provider === 'codex' && isSessionMissing(id, provider, sessionId)) delete next.codexSessionId;
    }
    if (SESSION_FIELDS.every(field => surface[field] === next[field])) return surface;
    const stamped = { ...surface, ...next };
    for (const field of SESSION_FIELDS) {
      if (next[field] === undefined) delete stamped[field];
    }
    return stamped;
  });
}
