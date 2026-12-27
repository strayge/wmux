import { describe, expect, it } from 'vitest';
import { CodexItems } from '../../src/main/codex-native-items';
import { nativeHistoryImage, nativeHistoryRecord } from '../../src/main/native-image';
import { reduceCodexEvent, type CodexEvent, type CodexSnapshot } from '../../src/shared/codex-native-state';
import { MAX_SCREENSHOT_BYTES } from '../../src/shared/native-agent';

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = { type: 'image', mimeType: 'image/png', data };
const url = `data:image/png;base64,${data}`;
const unavailable = { type: 'image' };
function fixture(maxEntries = 50_000, allowImages = true, maxBytes?: number) {
  const events: CodexEvent[] = [];
  let snapshot: CodexSnapshot = { surfaceId: 's', generation: 'g', seq: 0, phase: 'live', projection: { entries: [], subagents: [], requests: [] } };
  const items = new CodexItems(event => { events.push(event); snapshot = reduceCodexEvent(snapshot, event); }, maxEntries, allowImages, maxBytes);
  return { items, events, entries: () => snapshot.projection.entries };
}

describe('bounded native history media', () => {
  it('accepts only canonical raster bytes with matching MIME and strips provider metadata', () => {
    expect(nativeHistoryImage({ ...image, url: 'https://private', path: '/private', secret: 'SECRET' }, { count: 0, bytes: 0 })).toEqual(image);
    expect(nativeHistoryImage(url, { count: 0, bytes: 0 })).toEqual(image);
    const huge = Buffer.from(data, 'base64'); huge.writeUInt32BE(0xffffffff, 16);
    for (const value of ['https://private/image', 'file:///private', '/private/image',
      { ...image, mimeType: 'image/gif' }, { ...image, data: 'AAAA' }, { ...image, data: data + '\n' },
      { ...image, data: huge.toString('base64') }, { type: 'image', mimeType: 'image/svg+xml', data }]) {
      expect(nativeHistoryImage(value, { count: 0, bytes: 0 })).toEqual(unavailable);
    }
  });

  it('shares prompt count and byte limits across images in one message or tool result', () => {
    const record = { role: 'toolResult', content: [{ type: 'text', text: 'caption' }, ...Array(5).fill(image)] };
    expect(nativeHistoryRecord(record)).toEqual({ role: 'toolResult', content: [{ type: 'text', text: 'caption' }, ...Array(4).fill(image), unavailable] });
    const budget = { count: 0, bytes: MAX_SCREENSHOT_BYTES - Buffer.from(data, 'base64').length };
    expect(nativeHistoryImage(image, budget)).toEqual(image);
    expect(nativeHistoryImage(image, budget)).toEqual(unavailable);
    expect(budget.bytes).toBe(MAX_SCREENSHOT_BYTES);
  });

  it('preserves authenticated user and supported tool images but never arbitrary provider data', () => {
    const f = fixture();
    f.items.history([{ id: 'turn', status: 'completed', items: [
      { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'look' }, { type: 'image', url }, { type: 'localImage', path: '/PRIVATE' }] },
      { id: 'mcp', type: 'mcpToolCall', tool: 'read', result: { content: [{ ...image, secret: 'SECRET' }], structuredContent: { secret: 'SECRET' } } },
      { id: 'dynamic', type: 'dynamicToolCall', tool: 'read', contentItems: [{ type: 'inputImage', imageUrl: url }] },
      { id: 'function', type: 'functionCallOutput', name: 'read', output: [{ type: 'input_image', image_url: url }] },
      { id: 'secret', type: 'mcpToolCall', tool: 'ask_user', result: { content: [image] } },
    ] }]);
    expect(f.entries()[0].message).toMatchObject({ imageCount: 2, content: [{ type: 'text', text: 'look' }, image, unavailable] });
    for (const entry of f.entries().slice(1)) expect(entry.message.content).toEqual([image]);
    expect(f.entries().map(entry => entry.id)).toEqual(['user', 'mcp', 'dynamic', 'function']);
    expect(JSON.stringify(f.events)).not.toMatch(/PRIVATE|SECRET/);
    const child = fixture(64, false, 256 * 1024);
    child.items.history([{ id: 'turn', status: 'completed', items: [
      { id: 'user', type: 'userMessage', content: [{ type: 'image', url }] },
      { id: 'mcp', type: 'mcpToolCall', tool: 'read', result: { content: [image] } },
    ] }]);
    expect(JSON.stringify(child.events)).not.toContain(data);
  });

  it('only shows an unavailable generated image after successful completion', () => {
    const f = fixture();
    const item = { type: 'imageGeneration', id: 'draw' };
    f.items.notify('item/started', { turnId: 'live', item: { ...item, status: 'inProgress' } });
    expect(f.entries()[0].message.content).toBe('');
    f.items.notify('item/completed', { turnId: 'live', item: { ...item, status: 'failed', failure: { message: 'Cancelled' } } });
    expect(f.entries()[0].message.content).toBe('Cancelled');
    f.items.notify('item/completed', { turnId: 'live', item: { ...item, id: 'retry', status: 'completed' } });
    expect(f.entries()[1].message.content).toEqual([unavailable]);
  });

  it('never offers branch actions for truncated prompts or replies', () => {
    const f = fixture();
    f.items.history([{ id: 'turn', status: 'completed', items: [
      { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'x'.repeat(32_769) }] },
      { id: 'reply', type: 'agentMessage', text: 'x'.repeat(32_769), phase: 'final_answer' },
    ] }]);
    expect(f.entries().every(entry => entry.message.truncated && !entry.branch)).toBe(true);
  });

  it('keeps bounded parent history without per-item history replay and prunes with small ordered deltas', () => {
    const f = fixture();
    const items = Array.from({ length: 50_000 }, (_, i) => ({ id: `item-${i}`, type: 'agentMessage', text: String(i) }));
    f.items.history([{ id: 'turn', status: 'completed', items }]);
    expect(f.entries()).toHaveLength(50_000);
    expect(f.events.filter(event => event.type === 'history')).toHaveLength(1);
    expect(f.events.filter(event => event.type === 'entry')).toHaveLength(0);
    expect(f.entries()[0].id).toBe('item-0');
    f.items.notify('item/completed', { turnId: 'next', item: { id: 'latest', type: 'agentMessage', text: 'new' } });
    expect(f.entries()).toHaveLength(50_000);
    expect(f.entries()[0].id).toBe('item-1');
    expect(f.events.at(-1)).toMatchObject({ type: 'entry', removed: ['item-0'] });
    const bounded = fixture(3, false, 1000);
    for (let i = 0; i < 10; i++) bounded.items.notify('item/completed', { turnId: 'live', item: { id: String(i), type: 'agentMessage', text: 'x'.repeat(300) } });
    expect(bounded.entries().length).toBeLessThan(3);
    expect(bounded.entries().at(-1)?.id).toBe('9');
    expect(bounded.events.every(event => event.type === 'entry')).toBe(true);
    expect(bounded.events.some(event => event.type === 'entry' && event.removed?.length)).toBe(true);
    const count = bounded.events.length;
    bounded.items.notify('item/completed', { turnId: 'live', item: { id: '0', type: 'agentMessage', text: 'replay' } });
    expect(bounded.events).toHaveLength(count);
    expect(bounded.entries().map(entry => entry.id)).not.toContain('0');
  });
});
