/** Display fields only. Pi loads the standalone build; history must never import live authority. */
import type { PiSubagent } from './pi-native-subagents';
import type { NativeBlock, NativeMessage } from './native-agent';

type Fields = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value : undefined;

function clean(value: unknown, limit: number) {
  if (typeof value !== 'string') return;
  const clipped = value.length > limit ? value.slice(0, limit - 1) + '…' : value;
  return clipped.replace(/(?![\n\t])\p{Cc}/gu, '');
}
const callId = (value: unknown) => typeof value === 'string' && value.length <= 512 && !/\p{Cc}/u.test(value) ? value : undefined;

/** Image bytes travel separately. Never pass through provider metadata, file paths as image sources or signed reasoning. */
export function childMessage(value: unknown, imageRef: (part: Fields, index: number) => string | undefined): NativeMessage | undefined {
  const source = value as Fields | undefined;
  const role = source?.role;
  if (!source || source.display === false || (role !== 'user' && role !== 'assistant' && role !== 'toolResult')) return;
  const content: NativeBlock[] = [];
  let remaining = 16384;
  const parts = typeof source.content === 'string' ? [{ type: 'text', text: source.content }] : source.content;
  if (Array.isArray(parts)) for (const [index, part] of parts.slice(0, 100).entries()) {
    if (part?.type === 'image' && role === 'toolResult') {
      const imageId = imageRef(part, index);
      if (imageId) content.push({ type: 'image', imageId });
      continue;
    }
    if (remaining <= 0) continue;
    if (part?.type === 'text' || (role === 'assistant' && part?.type === 'thinking' && !part.redacted)) {
      const key = part.type === 'text' ? 'text' : 'thinking';
      const body = clean(part[key], key === 'thinking' ? Math.min(8192, remaining) : remaining);
      if (body) { content.push({ type: part.type, [key]: body }); remaining -= body.length; }
    } else if (role === 'assistant' && part?.type === 'toolCall') {
      const name = clean(part.name, 100);
      if (!name) continue;
      // Scalar arguments cover Pi's command, path and range summaries without carrying nested payloads.
      const args: Fields = {};
      const id = callId(part.id);
      remaining -= name.length + (id?.length ?? 0);
      if (remaining > 0 && part.arguments && typeof part.arguments === 'object' && !Array.isArray(part.arguments)) {
        for (const [key, arg] of Object.entries(part.arguments).slice(0, 32)) {
          if (!/^[a-zA-Z][\w-]{0,63}$/.test(key)) continue;
          if (typeof arg === 'string') args[key] = clean(arg, Math.min(4096, remaining));
          else if (typeof arg === 'boolean' || Number.isFinite(arg)) args[key] = arg;
          else continue;
          remaining -= key.length + String(args[key]).length;
          if (remaining <= 0) break;
        }
      }
      content.push({ type: 'toolCall', id, name, arguments: args });
    }
  }
  const message: NativeMessage = { role, content };
  if (role === 'toolResult') {
    message.toolName = clean(source.toolName, 100);
    message.toolCallId = callId(source.toolCallId);
    message.isError = source.isError === true;
    if (message.toolName === 'edit') {
      const details = source.details as Fields | undefined;
      message.details = { diff: clean(details?.diff, 4096), patch: clean(details?.patch, 4096) };
    }
  } else if (role === 'assistant' && (source.stopReason === 'error' || source.stopReason === 'aborted')) {
    message.stopReason = source.stopReason;
    message.errorMessage = clean(source.errorMessage, 2048);
  } else if (!content.length) return;
  return message;
}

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
