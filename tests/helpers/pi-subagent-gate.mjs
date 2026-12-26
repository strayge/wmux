/** Offline model for the opt-in Native Pi bridge tests. No bridge or provider RPC emulation. */
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';

const held = new Set();
function offlineModel(definition, context, options) {
  const stream = createAssistantMessageEventStream();
  // Edxeth adds a roster reminder after the user prompt.
  const last = context.messages.findLast(m => !JSON.stringify(m.content).includes('<system-reminder>')) ?? context.messages.at(-1);
  const text = typeof last.content === 'string' ? last.content
    : last.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const call = last.role === 'user' && text.startsWith('CALL ') ? JSON.parse(text.slice(5)) : undefined;
  const message = {
    role: 'assistant', api: definition.api, provider: definition.provider, model: definition.id, timestamp: Date.now(),
    content: call ? [{ type: 'toolCall', id: randomUUID(), ...call }] : [{ type: 'text', text: text === 'HOLD LONG' ? 'x'.repeat(30000) + ' ending' : 'ok' }],
    stopReason: call ? 'toolUse' : 'stop',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const finish = () => {
    held.delete(finish);
    options?.signal?.removeEventListener('abort', abort);
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.end(message);
  };
  const abort = () => {
    held.delete(finish);
    const error = { ...message, content: [], stopReason: 'aborted', errorMessage: 'Request was aborted' };
    stream.push({ type: 'error', reason: 'aborted', error });
    stream.end(error);
  };
  if (!call && last.role === 'user' && text.includes('HOLD')) {
    held.add(finish);
    if (options?.signal?.aborted) abort(); else options?.signal?.addEventListener('abort', abort, { once: true });
  } else globalThis.queueMicrotask(finish);
  return stream;
}

export default function gate(pi) {
  pi.registerProvider('offline', {
    baseUrl: 'http://offline.invalid', apiKey: 'offline', api: 'wmux-offline', streamSimple: offlineModel,
    models: [{ id: 'gate', name: 'Gate', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
  pi.registerCommand('gate-dialog', { handler: async (_, ctx) => {
    if (await ctx.ui.confirm('Genuine dialog', 'Release offline model?')) for (const finish of held) finish();
  } });
}
