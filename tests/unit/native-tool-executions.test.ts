import { describe, expect, it } from 'vitest';
import type { NativeEntry } from '../../src/shared/native-agent';
import { emptyPiProjection, type PiNativeSnapshot, type PiRecord } from '../../src/shared/pi-native-state';
import { applyPiRendererBatch, toolExecutionsFor } from '../../src/renderer/components/NativeAgent/native-tool-executions';

const result = (toolCallId: string): NativeEntry => ({ id: `tool:${toolCallId}`, complete: true,
  message: { role: 'toolResult', toolCallId, toolName: 'custom', content: [] } });
const snapshot = (entries: NativeEntry[]): PiNativeSnapshot => ({ surfaceId: 'surf-tools', generation: 'g', seq: 0,
  phase: 'live', projection: { ...emptyPiProjection(), entries } });
const advance = (state: PiNativeSnapshot, ...events: PiRecord[]) => applyPiRendererBatch(state, {
  surfaceId: state.surfaceId, generation: state.generation,
  events: events.map((event, index) => ({ seq: state.seq + index + 1, event })),
});
const textDelta = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'more' } };

describe('renderer tool execution membership', () => {
  it('keeps the same index without reading retained messages during streamed text updates', () => {
    let reads = 0;
    const retained = Array.from({ length: 2000 }, (_, i) => {
      const { id, complete, message } = result(String(i));
      return { id, complete, get message() { reads++; return message; } };
    });
    let state = snapshot([...retained, { id: 'active', complete: false, message: { role: 'assistant', content: [] } }]);
    state.projection.active = 'active';
    const executions = toolExecutionsFor(state.projection.entries);
    expect(executions.size).toBe(2000);
    reads = 0;
    for (let i = 0; i < 50; i++) {
      state = advance(state, textDelta);
      expect(toolExecutionsFor(state.projection.entries)).toBe(executions);
    }
    expect(reads).toBe(0);
    expect(state.projection.entries.at(-1)?.message.content).toEqual([{ type: 'text', text: 'more'.repeat(50) }]);
  });

  it('updates membership on mixed batches and role changes without mutating earlier snapshots', () => {
    let state = snapshot([result('a')]);
    const original = toolExecutionsFor(state.projection.entries);
    state = advance(state, { type: 'tool_execution_end', toolCallId: 'a', result: { content: [] } });
    expect(toolExecutionsFor(state.projection.entries)).toBe(original);
    state = advance(state, textDelta, { type: 'tool_execution_start', toolCallId: 'b', args: {} });
    expect([...toolExecutionsFor(state.projection.entries)]).toEqual(['a', 'b']);
    state = advance(state, { type: 'message_end', message: { role: 'user', toolCallId: 'a', content: 'replacement' } });
    expect([...toolExecutionsFor(state.projection.entries)]).toEqual(['b']);
    expect([...original]).toEqual(['a']);
  });

  it('indexes merged history, same-length reattachments and resets by the actual entries', () => {
    let state = snapshot([result('old')]);
    const old = toolExecutionsFor(state.projection.entries);
    state = advance(state, { type: 'initial_history', messages: [result('added').message] });
    expect(toolExecutionsFor(state.projection.entries)).toEqual(new Set(['old', 'added']));
    expect([...toolExecutionsFor([result('new')])]).toEqual(['new']);
    state = advance(state, { type: 'conversation_reset' });
    expect(toolExecutionsFor(state.projection.entries).size).toBe(0);
    expect([...old]).toEqual(['old']);
  });
});
