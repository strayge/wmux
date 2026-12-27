import { describe, expect, it } from 'vitest';
import { emptyPiProjection, reducePiEvent, type PiRecord } from '../../src/shared/pi-native-state';
import { isPiSubagentRecord } from '../../src/shared/pi-native-subagents';

const args = { subagent_type: 'Explore', description: 'Inspect sources', prompt: 'Read only the renderer.' };
const details = { agentId: 'agent-a', displayName: 'Explore', description: 'Inspect sources', modelName: 'test-model', toolUses: 2, tokens: '1.2k token', durationMs: 42 };
const result = (status: string, extra = {}) => ({ content: [{ type: 'text', text: 'Public output' }], details: { ...details, status, ...extra } });
const record = (id = 'completed-1', agentId = 'agent-a', extra = {}) => ({ type: 'custom', id, parentId: null, customType: 'subagents:record', data: { id: agentId, type: 'Explore', status: 'completed', result: 'Full final answer', startedAt: 100, completedAt: 400, ...extra } });
function fixture() {
  let state = emptyPiProjection(), seq = 0;
  return {
    feed(event: PiRecord) { state = reducePiEvent(state, event, String(++seq)); return state; },
    get state() { return state; },
    get agents() { return state.subagents ?? []; },
  };
}
const start = (id = 'call-1', input: Record<string, unknown> = args): PiRecord => ({ type: 'tool_execution_start', toolName: 'Agent', toolCallId: id, args: input });
const finish = (status = 'background', id = 'call-1', extra = {}): PiRecord => ({ type: 'tool_execution_end', toolName: 'Agent', toolCallId: id, result: result(status, extra) });
const notice = (id = 'agent-a', extra = {}): PiRecord => ({ type: 'message_end', message: { role: 'custom', customType: 'subagent-notification', content: 'Finished', details: { id, status: 'completed', resultPreview: 'Preview', ...extra } } });

describe('read-only Native Pi subagent evidence', () => {
  it('keeps elapsed time anchored to submission when a queued worker starts later', () => {
    const f = fixture();
    f.feed({ ...start(), observedAt: 1000 });
    const row = { id: 'child:one', agentId: 'agent-a', token: 'one', toolCallId: 'call-1', model: 'worker-model', thinkingLevel: 'off' };
    f.feed({ type: 'subagent_live', row: { ...row, status: 'active', startedAt: 4000 }, observedAt: 4001 });
    f.feed({ ...finish('background', 'call-1', { tags: ['thinking: high'] }), observedAt: 4002 });
    expect(f.agents).toMatchObject([{ startedAt: 1000, model: 'worker-model', thinkingLevel: 'off', status: 'active' }]);
  });
  it('joins delayed tool correlation without mistaking a background receipt or old record for live status', () => {
    const f = fixture(); f.feed(start());
    const row = { id: 'child:one', agentId: 'agent-a', provider: 'strayge', token: 'one', inspect: true, status: 'active' };
    f.feed({ type: 'subagent_live', row });
    f.feed({ type: 'subagent_live', row: { ...row, toolCallId: 'call-1' } });
    f.feed(finish()); f.feed(notice()); f.feed({ type: 'subagent_record', entry: record() });
    expect(f.agents).toMatchObject([{ id: 'tool:call-1', token: 'one', status: 'active', prompt: args.prompt }]);
    f.feed({ type: 'subagent_live', row: { ...row, toolCallId: 'call-1', status: 'completed', inspect: false } });
    f.feed(start('call-2', { ...args, resume: 'agent-a' }));
    f.feed({ type: 'subagent_live', row: { ...row, id: 'child:two', token: 'two', toolCallId: 'call-2' } });
    f.feed({ type: 'subagent_record', entry: record('late') });
    expect(f.agents.map(a => [a.token, a.status, a.inspect])).toEqual([['one', 'completed', false], ['two', 'active', true]]);
    f.feed({ type: 'questions_reset' });
    expect(f.agents).toEqual([]);
  });
  it('retains full results behind a bounded preview and never settles a newer attempt from it', () => {
    const f = fixture(); f.feed(start());
    const full = 'x'.repeat(30000) + 'ending';
    const row = { id: 'child:token', token: 'token', toolCallId: 'call-1', agentId: 'agent-a', status: 'completed', result: full.slice(0, 16384), truncated: true, turnLimit: true };
    f.feed({ type: 'subagent_live', row });
    f.feed({ type: 'subagent_record', entry: record('done', 'agent-a', { result: full }) });
    f.feed({ type: 'subagent_live', row: { ...row, inspect: false } });
    expect(f.agents).toMatchObject([{ result: full, truncated: false, turnLimit: true }]);
  });
  it('distinguishes launch acceptance and foreground activity from completion', () => {
    const f = fixture(); f.feed(start());
    f.feed({ type: 'tool_execution_update', toolCallId: 'call-1', partialResult: result('running', { activity: 'queued — waiting for a foreground slot' }) });
    expect(f.agents[0]).toMatchObject({ id: 'tool:call-1', agentId: 'agent-a', status: 'active', activity: 'queued — waiting for a foreground slot', prompt: args.prompt });
    expect(f.state.entries[0].message.details).toMatchObject({ agentId: 'agent-a' });
    f.feed(finish()); f.feed({ type: 'agent_settled' });
    expect(f.agents[0]).toMatchObject({ status: 'accepted', background: true });
    expect(f.agents[0].result).toBeUndefined();
  });
  it('does not turn a successful unstructured Agent tool return into child completion', () => {
    const f = fixture(); f.feed(start());
    f.feed({ type: 'tool_execution_end', toolCallId: 'call-1', result: { content: [{ type: 'text', text: 'Agent started' }] } });
    expect(f.agents[0].status).toBe('unknown');
  });
  it('uses completion records for final output and ignores duplicate record delivery', () => {
    const f = fixture(); f.feed(start()); f.feed(finish());
    f.feed({ type: 'subagent_record', entry: record() });
    expect(f.agents).toHaveLength(1);
    expect(f.agents[0]).toMatchObject({ status: 'completed', result: 'Full final answer', durationMs: 300, completionId: 'completed-1' });
    f.feed({ type: 'subagent_record', entry: record() });
    expect(f.agents).toHaveLength(1);
    f.feed(notice());
    expect(f.agents[0].result).toBe('Full final answer');
  });
  it('coalesces a child that finishes before its background launch result arrives', () => {
    const f = fixture(); f.feed(start()); f.feed({ type: 'subagent_record', entry: record() });
    f.feed(finish());
    expect(f.agents).toHaveLength(1);
    expect(f.agents[0]).toMatchObject({ id: 'tool:call-1', status: 'completed', prompt: args.prompt, result: 'Full final answer' });
  });
  it('keeps an early failure diagnostic when launch acceptance arrives later', () => {
    const f = fixture(); f.feed(start());
    f.feed({ type: 'subagent_record', entry: record('error-1', 'agent-a', { status: 'error', error: 'Provider rate limit', result: '' }) });
    f.feed(finish());
    expect(f.agents).toHaveLength(1);
    expect(f.agents[0]).toMatchObject({ status: 'failed', error: 'Provider rate limit' });
  });
  it('recognizes turn-limited wrap-up as a terminal result', () => {
    const f = fixture(); f.feed(start()); f.feed(finish('steered'));
    expect(f.agents[0]).toMatchObject({ status: 'completed', result: 'Public output', turnLimit: true });
    expect(f.agents[0].activity).toBeUndefined();
    f.feed({ type: 'subagent_record', entry: record('limit-1', 'agent-a', { status: 'steered' }) });
    expect(f.agents[0]).toMatchObject({ status: 'completed', result: 'Full final answer' });
  });
  it('leaves absent names for the renderer in both tool and standalone completion observations', () => {
    const f = fixture(); f.feed(start('unnamed', {}));
    expect(f.agents[0].name).toBeUndefined();
    const entry = record('unnamed-record', 'other-agent', { type: undefined, status: 'steered' });
    f.feed({ type: 'subagent_record', entry });
    expect(f.agents[1]).toMatchObject({ status: 'completed', turnLimit: true });
    expect(f.agents[1].name).toBeUndefined(); expect(f.agents[1].activity).toBeUndefined();
    expect(entry.data.status).toBe('steered'); expect(entry.data.type).toBeUndefined();
    f.feed(finish('background', 'unnamed', { displayName: undefined }));
    f.feed({ type: 'subagent_record', entry: record() });
    expect(f.agents[0].name).toBe('Explore');
  });
  it('preserves literal provider names and activity when observing a turn limit', () => {
    const f = fixture(); f.feed(start('call-1', { name: 'Agent' }));
    f.feed(finish('steered', 'call-1', { displayName: 'Agent', activity: 'Provider activity' }));
    f.feed({ type: 'subagent_record', entry: record('limit-1', 'agent-a', { status: 'steered' }) });
    expect(f.agents[0]).toMatchObject({ name: 'Agent', activity: 'Provider activity', turnLimit: true });
    expect(f.state.entries.find(entry => entry.message.toolCallId === 'call-1')?.message.details).toMatchObject({ status: 'steered', displayName: 'Agent', activity: 'Provider activity' });
    f.feed({ type: 'subagent_record', entry: record('literal-name', 'other-agent', { type: 'Agent' }) });
    expect(f.agents[1].name).toBe('Agent');
  });
  it('never applies an old grouped notice or duplicate record to a resumed run', () => {
    const f = fixture(); f.feed(start()); f.feed(finish()); f.feed({ type: 'subagent_record', entry: record() });
    f.feed(start('call-2', { ...args, resume: 'agent-a' } as typeof args)); f.feed(finish('background', 'call-2'));
    f.feed(notice('unrelated', { others: [{ id: 'agent-a', status: 'completed', resultPreview: 'Old preview' }] }));
    f.feed({ type: 'subagent_record', entry: record() });
    expect(f.agents.map(a => a.status)).toEqual(['completed', 'accepted']);
    f.feed({ type: 'subagent_record', entry: record('completed-2', 'agent-a', { result: 'New answer', startedAt: 500, completedAt: 900 }) });
    expect(f.agents.map(a => a.result)).toEqual(['Full final answer', 'New answer']);
  });
  it('uses grouped notification previews only for unambiguous original runs', () => {
    const f = fixture(); f.feed(start()); f.feed(finish()); f.feed(start('call-2')); f.feed(finish('background', 'call-2', { agentId: 'agent-b' }));
    f.feed(notice('agent-a', { others: [{ id: 'agent-b', status: 'error', resultPreview: 'Failed check' }] }));
    expect(f.agents.map(a => a.status)).toEqual(['completed', 'failed']);
    expect(f.agents.map(a => a.result)).toEqual(['Preview', 'Failed check']);
  });
  it('reports parent loss as unknown, without claiming a child was killed', () => {
    const f = fixture(); f.feed(start()); f.feed(finish()); f.feed({ type: 'runtime_closed' });
    expect(f.agents[0].status).toBe('unknown');
    f.feed({ type: 'subagent_record', entry: record() });
    expect(f.agents[0].status).toBe('completed');
  });
  it('restores arguments from assistant tool calls and marks old launches unconfirmed', () => {
    const f = fixture(); f.feed({ type: 'initial_history', messages: [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'Agent', arguments: args }] },
      { role: 'toolResult', toolCallId: 'call-1', toolName: 'Agent', ...result('background', { tags: ['background', 'thinking: high (asked xhigh)'] }) },
    ] });
    expect(f.agents[0]).toMatchObject({ status: 'unknown', description: args.description, prompt: args.prompt, thinkingLevel: 'high' });
  });
  it('recognizes lowercase provider spellings without widening parent completion records', () => {
    const f = fixture();
    const children = ['complete', 'killed', 'rejected', 'active'].map(id => ({ id, agent: 'fixture', name: id, status: id }));
    f.feed({ type: 'initial_history', messages: [{ role: 'toolResult', toolCallId: 'batch', toolName: 'subagent', details: { children } }] });
    expect(f.agents.map(a => a.status)).toEqual(['completed', 'stopped', 'failed', 'unknown']);
    for (const { status } of children) expect(isPiSubagentRecord(record('entry', 'agent', { status }))).toBe(false);
  });
  it('restores lowercase child results without authority or conflating siblings from one invocation', () => {
    const f = fixture();
    const child = (id: string) => ({ id, agent: 'fixture', name: id, status: 'completed', summary: `result ${id}`, sessionFile: 'private', token: 'forged', actions: ['stop'] });
    const history = { type: 'initial_history', messages: [
      { role: 'toolResult', toolCallId: 'batch', toolName: 'subagent', details: { children: [child('a'), child('b')] } },
      { role: 'toolResult', toolCallId: 'workflow', toolName: 'subagent', details: { mode: 'workflow', runId: 'workflow', results: [
        { agent: 'fixture', runId: 'one', index: 0, exitCode: 0, finalOutput: 'done' },
        { agent: 'fixture', runId: 'two', index: 0, exitCode: -2, detached: true, finalOutput: 'receipt' },
      ] } },
      { role: 'toolResult', toolCallId: 'run', toolName: 'subagent', ...result('completed', { subagentType: 'Explore' }) },
    ] };
    f.feed(history); f.feed(history);
    expect(f.agents.map(a => [a.agentId, a.status, a.result])).toEqual([
      ['a', 'completed', 'result a'], ['b', 'completed', 'result b'], ['one:0', 'completed', 'done'], ['two:0', 'unknown', undefined], ['agent-a', 'completed', 'Public output'],
    ]);
    expect(JSON.stringify(f.agents)).not.toMatch(/private|forged|"actions"|"token"/);
    f.feed({ type: 'subagent_live', row: { id: 'child:live', provider: 'edxeth', agentId: 'b', token: 'live', toolCallId: 'batch', status: 'active' } });
    f.feed(history);
    expect(f.agents).toHaveLength(5);
    expect(f.agents[0].token).toBeUndefined();
    expect(f.agents[1]).toMatchObject({ agentId: 'b', token: 'live', status: 'active' });
  });
  it('retains explicit foreground final results but never extracts thinking blocks', () => {
    const f = fixture(); f.feed(start());
    f.feed({ ...finish('completed'), result: { ...result('completed'), content: [{ type: 'thinking', thinking: 'Never render this' }, { type: 'text', text: 'Final answer' }] } });
    expect(f.agents[0]).toMatchObject({ status: 'completed', result: 'Final answer' });
    expect(JSON.stringify(f.agents)).not.toContain('Never render');
  });
  it('does not admit unrelated or malformed records or invent numeric metadata', () => {
    expect(isPiSubagentRecord({ ...record(), customType: 'other' })).toBe(false);
    expect(isPiSubagentRecord(record('bad', 'agent-a', { status: 'future-status' }))).toBe(false);
    const f = fixture(); f.feed({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'other' });
    expect(f.state.subagents).toBeUndefined();
    f.feed(start()); f.feed(finish('background', 'call-1', { toolUses: -1, durationMs: Infinity, tokens: {} }));
    expect(f.agents[0].toolUses).toBeUndefined(); expect(f.agents[0].durationMs).toBeUndefined(); expect(f.agents[0].tokens).toBeUndefined();
  });
});
