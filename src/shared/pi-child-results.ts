/** Display fields only. Pi loads the standalone build; history must never import live authority. */
import type { PiSubagent } from './pi-native-subagents';

type Fields = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value : undefined;

export function agentStatus(value: unknown): PiSubagent['status'] | undefined {
  switch (value) {
    case 'running': return 'active';
    case 'background': case 'queued': return 'accepted';
    case 'completed': case 'steered': return 'completed';
    case 'error': case 'failed': return 'failed';
    case 'stopped': case 'aborted': case 'cancelled': return 'stopped';
    default: return undefined;
  }
}

/** Extra spellings from lowercase providers are not valid parent completion records. */
export function childStatus(value: unknown): PiSubagent['status'] {
  switch (value) {
    case 'active': return 'active';
    case 'started': case 'pending': return 'accepted';
    case 'complete': return 'completed';
    case 'rejected': return 'failed';
    case 'killed': return 'stopped';
    default: return agentStatus(value) ?? 'unknown';
  }
}

export function edxethResult(child: Fields, args?: Fields) {
  return { prompt: text(child.task) ?? text(args?.task), description: text(child.title) ?? text(args?.title),
    result: text(child.summary), error: text(child.error) };
}

/** A detach receipt is not a result, and an interrupted exit code cannot settle a child. */
export function nicoResult(result?: Fields, progress?: PiSubagent['status']) {
  const status: PiSubagent['status'] = result?.stopped ? 'stopped' : result?.detached || result?.interrupted ? 'unknown'
    : progress ?? (typeof result?.exitCode !== 'number' ? 'unknown' : result.exitCode === 0 ? 'completed' : 'failed');
  return { status, result: result?.detached ? undefined : text(result?.finalOutput), error: text(result?.error) };
}
