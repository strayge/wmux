import { describe, expect, it, vi } from 'vitest';
import { CodexItems } from '../../src/main/codex-native-items';
import { reduceCodexEvent, type CodexEvent, type CodexSnapshot } from '../../src/shared/codex-native-state';

function fixture() {
  const events: CodexEvent[] = [];
  let snapshot: CodexSnapshot = {
    surfaceId: 'test', generation: 'generation', seq: 0, phase: 'live',
    projection: { entries: [], subagents: [], requests: [] },
  };
  const items = new CodexItems(event => { events.push(event); snapshot = reduceCodexEvent(snapshot, event); }, 400, true);
  const notify = (method: string, params: Record<string, unknown> = {}) => items.notify(method, { threadId: 'main', turnId: 'turn-1', ...params });
  return {
    items, events, notify,
    start(type: string, id: string, fields: Record<string, unknown> = {}) { notify('item/started', { item: { type, id, ...fields } }); },
    finish(type: string, id: string, fields: Record<string, unknown> = {}) { notify('item/completed', { item: { type, id, ...fields } }); },
    entry(id: string) {
      const entry = snapshot.projection.entries.find(entry => entry.id === id);
      if (!entry) throw new Error(`Missing entry ${id}`);
      return entry;
    },
    get state() { return snapshot.projection; },
  };
}
const change = (path: string, diff = '+new\n-old') => ({ path, diff, kind: { type: 'update', move_path: null } });
const turn = (id: string, items: unknown[], status = 'completed') => ({ id, items, status });

describe('Codex 0.180.0 item display projection', () => {
  it('offers branch hints only after a turn finishes, not for steers or commentary', () => {
    const f = fixture();
    f.notify('turn/started', { turn: { id: 'turn-1' } });
    f.start('userMessage', 'first', { content: [] });
    f.finish('userMessage', 'first', { content: [{ type: 'text', text: 'First prompt' }] });
    f.finish('agentMessage', 'commentary', { text: 'Working', phase: 'commentary' });
    f.finish('userMessage', 'steer', { content: [{ type: 'text', text: 'A steer' }] });
    f.finish('agentMessage', 'final', { text: 'Finished', phase: 'final_answer' });
    expect(f.state.entries.every(entry => !entry.branch)).toBe(true);
    f.notify('turn/completed', { turn: turn('turn-1', []) });
    expect(f.state.entries.map(entry => [entry.id, entry.branch])).toEqual([
      ['first', 'prompt'], ['commentary', undefined], ['steer', undefined], ['final', 'reply'],
    ]);
  });
  it('does not make failed replies, local-image prompts or answers followed by hidden items branchable', () => {
    const f = fixture();
    f.items.history([
      turn('failed', [{ type: 'userMessage', id: 'path', content: [{ type: 'localImage', path: '/private.png' }] },
        { type: 'agentMessage', id: 'partial', text: 'Partial', phase: 'final_answer' }], 'failed'),
      turn('hidden-tail', [{ type: 'userMessage', id: 'prompt', content: [{ type: 'text', text: 'Valid' }] },
        { type: 'agentMessage', id: 'not-last', text: 'Not last', phase: 'final_answer' }, { type: 'hookPrompt', id: 'hidden', fragments: [] }]),
    ]);
    expect(f.state.entries.filter(entry => entry.branch).map(entry => entry.id)).toEqual(['prompt']);
  });
  it('resets chronological history and deduplicates items by identity without replaying prompts', () => {
    const f = fixture();
    f.start('agentMessage', 'old', { text: 'Old branch' });
    f.items.history([
      turn('past-1', [{ type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'Bonjour **Codex**' }, { type: 'image', url: 'secret-image-url' }] }]),
      turn('past-2', [
        { type: 'agentMessage', id: 'answer', text: 'First snapshot', questions: [{ secret: true, answer: 'SECRET' }] },
        { type: 'agentMessage', id: 'answer', text: 'Authoritative snapshot' },
        { type: 'commandExecution', id: 'unfinished', command: 'pwd', status: 'inProgress' },
        { type: 'functionCallOutput', id: 'input-answer', name: 'functions.request_user_input', output: '{"answers":{"password":"SECRET"}}' },
      ]),
    ]);
    expect(f.state.entries.map(entry => entry.id)).toEqual(['user', 'answer', 'unfinished']);
    expect(f.entry('user').message.content).toBe('Bonjour **Codex**');
    expect(f.entry('answer').message.content).toBe('Authoritative snapshot');
    expect(f.entry('unfinished')).toMatchObject({ complete: true, message: { status: 'unknown' } });
    expect(f.state.requests).toEqual([]);
    expect(JSON.stringify(f.events)).not.toContain('SECRET');
    expect(JSON.stringify(f.events)).not.toContain('secret-image-url');
    f.items.history([]);
    expect(f.state.entries).toEqual([]);
    expect(f.state.subagents).toEqual([]);
    expect(f.state.plan).toEqual([]);
  });

  it.each([
    { name: 'exact single block', texts: ['x'.repeat(32_768)], expected: 'x'.repeat(32_768) },
    { name: 'oversized single block', texts: ['x'.repeat(32_769)], expected: 'x'.repeat(32_768), truncated: true },
    { name: 'exact joined blocks', texts: ['x'.repeat(32_766), 'y'], expected: 'x'.repeat(32_766) + '\ny' },
    { name: 'joined blocks exceeding the bound', texts: ['x'.repeat(32_767), 'y'], expected: 'x'.repeat(32_767) + '\n', truncated: true },
    { name: 'text after a full block', texts: ['x'.repeat(32_768), 'y'], expected: 'x'.repeat(32_768), truncated: true },
  ])('marks user text loss without changing bounded string output: $name', ({ texts, expected, truncated }) => {
    const f = fixture();
    f.finish('userMessage', 'user', { content: texts.map(text => ({ type: 'text', text })) });
    expect(f.entry('user').message.content).toBe(expected);
    expect(f.entry('user').message.truncated).toBe(truncated);
  });

  it('marks historical user text lost past the part limit, not omitted images or empty text', () => {
    const f = fixture();
    const content = Array.from({ length: 128 }, () => ({ type: 'text', text: 'x' }));
    f.items.history([turn('past', [
      { type: 'userMessage', id: 'exact', content },
      { type: 'userMessage', id: 'text', content: [...content, { type: 'text', text: 'lost' }] },
      { type: 'userMessage', id: 'empty', content: [...content, { type: 'text', text: '' }] },
      { type: 'userMessage', id: 'image', content: [...content, { type: 'image', url: 'private' }] },
    ])]);
    for (const id of ['exact', 'text', 'empty', 'image']) {
      expect(f.entry(id).message.content).toBe(Array(128).fill('x').join('\n'));
      expect(f.entry(id).message.truncated).toBe(id === 'text' ? true : undefined);
    }
    expect(JSON.stringify(f.events)).not.toContain('private');
  });

  it('replaces streamed markdown with authoritative completion and ignores duplicate/late data', () => {
    const f = fixture();
    f.start('agentMessage', 'message', { text: '' });
    f.notify('item/agentMessage/delta', { itemId: 'message', delta: '**partial**' });
    f.notify('item/agentMessage/delta', { itemId: 'message', delta: ' text' });
    expect(f.entry('message')).toMatchObject({ complete: false, message: { content: '**partial** text' } });
    f.start('agentMessage', 'message', { text: '' });
    expect(f.entry('message').message.content).toBe('**partial** text');
    f.finish('agentMessage', 'message', { text: '**Final**\n\n```ts\n42\n```' });
    const count = f.events.length;
    f.finish('agentMessage', 'message', { text: 'Replay' });
    f.notify('item/agentMessage/delta', { itemId: 'message', delta: 'Late' });
    f.start('agentMessage', 'message', { text: 'Restart' });
    expect(f.events).toHaveLength(count);
    expect(f.state.entries).toHaveLength(1);
    expect(f.entry('message').message.content).toBe('**Final**\n\n```ts\n42\n```');
  });

  it('projects commands with bounded output, exit status and no terminal stdin', () => {
    const f = fixture();
    f.start('commandExecution', 'command', { command: 'printf "ok"', cwd: '/work', status: 'inProgress', commandActions: [{ secret: 'raw-action' }] });
    f.notify('item/commandExecution/outputDelta', { itemId: 'command', delta: 'preliminary\n' });
    f.notify('item/commandExecution/terminalInteraction', { itemId: 'command', stdin: 'secret-password' });
    f.finish('commandExecution', 'command', { command: 'printf "ok"', cwd: '/work', status: 'failed', aggregatedOutput: 'final error', exitCode: 2, durationMs: 17 });
    expect(f.entry('command')).toMatchObject({ complete: true, message: {
      role: 'toolResult', toolName: 'commandExecution', args: { command: 'printf "ok"', cwd: '/work' },
      content: 'final error', exitCode: 2, isError: true, durationMs: 17,
    } });
    expect(JSON.stringify(f.events)).not.toContain('secret-password');
    expect(JSON.stringify(f.events)).not.toContain('raw-action');
  });

  it('retains full raw approval changes privately while patch updates replace display diffs', () => {
    const f = fixture();
    const initial = [change('a.ts', '+first')];
    f.start('fileChange', 'patch', { changes: initial, status: 'inProgress', raw: 'not-for-ui' });
    expect(f.items.fileChanges('patch')).toBe(initial);
    const updated = [change('a.ts', '+updated'), { path: 'b.ts', diff: '+second', kind: { type: 'update', move_path: 'c.ts' }, private: 'not-for-ui' }];
    f.notify('item/fileChange/patchUpdated', { itemId: 'patch', changes: updated });
    expect(f.items.fileChanges('patch')).toBe(updated);
    expect(f.entry('patch').message.content).toContain('+updated');
    expect(f.entry('patch').message.content).not.toContain('+first');
    expect(f.entry('patch').message.content).toContain('c.ts');
    const full = Array.from({ length: 140 }, (_, index) => change(`file-${index}`, 'x'.repeat(40_000)));
    f.notify('item/fileChange/patchUpdated', { itemId: 'patch', changes: full });
    expect(f.items.fileChanges('patch')).toBe(full);
    expect(f.items.fileChanges('missing')).toBeUndefined();
    expect(String(f.entry('patch').message.content).length).toBeLessThanOrEqual(32_768);
    expect(JSON.stringify(f.events)).not.toContain('not-for-ui');
    f.finish('fileChange', 'patch', { changes: full, status: 'completed' });
    expect(f.items.fileChanges('patch')).toBeUndefined();
    f.items.history([]);
    expect(f.items.fileChanges('patch')).toBeUndefined();
  });

  it('never exposes historical, completed, other-turn or reset file changes as live approval material', () => {
    const f = fixture(), changes = [change('a.ts')];
    f.items.history([turn('past', [{ type: 'fileChange', id: 'historical', changes, status: 'inProgress' }])]);
    expect(f.items.fileChanges('historical')).toBeUndefined();
    f.notify('turn/started', { turn: { id: 'turn-1' } });
    f.start('fileChange', 'pending', { changes, status: 'inProgress' });
    expect(f.items.fileChanges('pending')).toBe(changes);
    f.notify('item/fileChange/patchUpdated', { turnId: 'different-turn', itemId: 'other', changes });
    expect(f.items.fileChanges('other')).toBeUndefined();
    f.notify('turn/completed', { turn: { id: 'turn-1', items: [] } });
    expect(f.items.fileChanges('pending')).toBeUndefined();
    f.notify('turn/started', { turnId: 'turn-2', turn: { id: 'turn-2' } });
    f.notify('item/started', { turnId: 'turn-2', item: { type: 'fileChange', id: 'new', changes, status: 'inProgress' } });
    expect(f.items.fileChanges('new')).toBe(changes);
    f.notify('turn/started', { turnId: 'turn-3', turn: { id: 'turn-3' } });
    expect(f.items.fileChanges('new')).toBeUndefined();
    f.items.history([]);
    expect(f.items.fileChanges('new')).toBeUndefined();
  });

  it('shows only public reasoning summaries and respects summary indices', () => {
    const f = fixture();
    f.start('reasoning', 'reason', { summary: [], content: ['PRIVATE_RAW_REASONING'] });
    f.notify('item/reasoning/summaryPartAdded', { itemId: 'reason', summaryIndex: 1 });
    f.notify('item/reasoning/summaryTextDelta', { itemId: 'reason', summaryIndex: 1, delta: 'Second' });
    f.notify('item/reasoning/summaryPartAdded', { itemId: 'reason', summaryIndex: 1 });
    f.notify('item/reasoning/summaryTextDelta', { itemId: 'reason', summaryIndex: 0, delta: 'First' });
    f.notify('item/reasoning/textDelta', { itemId: 'reason', delta: 'PRIVATE_RAW_REASONING' });
    expect(f.entry('reason').message.content).toEqual([{ type: 'thinking', thinking: 'First\nSecond' }]);
    f.finish('reasoning', 'reason', { summary: ['Public final summary'], content: ['PRIVATE_RAW_REASONING'] });
    expect(f.entry('reason').message.content).toEqual([{ type: 'thinking', thinking: 'Public final summary' }]);
    expect(JSON.stringify(f.events)).not.toContain('PRIVATE_RAW_REASONING');
  });

  it('replaces proposed plan deltas, projects structured plans and updates turn diffs in place', () => {
    const f = fixture();
    f.notify('item/plan/delta', { itemId: 'plan-item', delta: 'Draft' });
    f.finish('plan', 'plan-item', { text: 'Final plan' });
    f.notify('turn/plan/updated', { explanation: 'Provider explanation', plan: [{ step: 'Inspect', status: 'completed' }, { step: 'Implement', status: 'inProgress' }] });
    expect(f.entry('plan-item').message.content).toBe('Final plan');
    expect(f.state.plan).toEqual([{ step: 'Inspect', status: 'completed' }, { step: 'Implement', status: 'inProgress' }]);
    expect(f.entry('codex:turn-plan:turn-1').message.content).toBe('Provider explanation');
    f.notify('turn/diff/updated', { diff: '+first' });
    f.notify('turn/diff/updated', { diff: '+latest' });
    expect(f.state.entries.filter(entry => entry.id === 'codex:turn-diff:turn-1')).toHaveLength(1);
    expect(f.entry('codex:turn-diff:turn-1').message.content).toBe('+latest');
  });

  it('projects recognized tool text without arbitrary arguments, metadata, inaccessible media or secret answers', () => {
    const f = fixture();
    f.start('mcpToolCall', 'mcp', { tool: 'read', server: 'files', status: 'inProgress', arguments: { token: 'SECRET' } });
    f.notify('item/mcpToolCall/progress', { itemId: 'mcp', message: 'Reading…' });
    expect(f.entry('mcp').message.content).toBe('Reading…');
    f.finish('mcpToolCall', 'mcp', { tool: 'read', server: 'files', status: 'completed', result: {
      content: [{ type: 'text', text: 'Read result' }, { type: 'image', data: 'SECRET' }], structuredContent: { password: 'SECRET' }, _meta: { token: 'SECRET' },
    } });
    f.finish('dynamicToolCall', 'dynamic', { tool: 'custom', status: 'completed', success: true, arguments: { password: 'SECRET' }, contentItems: [{ type: 'inputText', text: 'Dynamic result' }, { type: 'inputImage', imageUrl: 'SECRET' }] });
    f.finish('functionCallOutput', 'function', { name: 'tool', output: [{ type: 'input_text', text: 'Function result' }, { type: 'encrypted_content', encrypted_content: 'SECRET' }] });
    f.finish('dynamicToolCall', 'questions', { tool: 'request_user_input', contentItems: [{ type: 'inputText', text: 'SECRET' }] });
    f.finish('mcpToolCall', 'ask', { tool: 'AskUserQuestion', result: { content: [{ type: 'text', text: 'SECRET' }] } });
    f.notify('item/mcpToolCall/progress', { itemId: 'ask', message: 'SECRET' });
    expect(f.entry('mcp').message.content).toEqual([{ type: 'text', text: 'Read result' }, { type: 'image' }]);
    expect(f.entry('dynamic').message.content).toEqual([{ type: 'text', text: 'Dynamic result' }, { type: 'image' }]);
    expect(f.entry('function').message.content).toBe('Function result');
    expect(f.state.entries.map(entry => entry.id)).not.toContain('questions');
    expect(JSON.stringify(f.events)).not.toContain('SECRET');
    f.finish('mcpToolCall', 'error', { tool: 'read', server: 'files', status: 'failed', error: { message: 'Provider failure', extra: 'SECRET' } });
    expect(f.entry('error').message).toMatchObject({ isError: true, content: 'Provider failure' });
  });

  it('projects compaction, review, search and file media as inert display records', () => {
    const f = fixture();
    f.items.history([turn('past', [
      { type: 'contextCompaction', id: 'compact' },
      { type: 'webSearch', id: 'search', query: 'Public query', results: [{ secret: 'SECRET' }] },
      { type: 'imageView', id: 'image', path: '/work/picture.png' },
      { type: 'imageGeneration', id: 'generated', savedPath: '/work/generated.png', result: 'SECRET', imageMetadata: { raw: 'SECRET' } },
      { type: 'sleep', id: 'sleep', durationMs: 100 },
      { type: 'enteredReviewMode', id: 'review', review: 'Review changes' },
      { type: 'hookPrompt', id: 'hook', fragments: [{ text: 'SECRET' }] },
    ])]);
    expect(f.entry('compact').message.role).toBe('compactionSummary');
    expect(f.entry('search').message.content).toBe('Public query');
    expect(f.entry('image').message.content).toEqual([{ type: 'image' }]);
    expect(f.entry('generated').message.content).toContainEqual({ type: 'image' });
    expect(f.entry('image').message.args).toEqual({ path: '/work/picture.png' });
    expect(f.entry('generated').message.args).toEqual({ savedPath: '/work/generated.png' });
    expect(f.entry('review').message.content).toBe('Review changes');
    expect(JSON.stringify(f.events)).not.toContain('SECRET');
  });

  it('retires all active items for a completed turn, incorporating authoritative final items', () => {
    const f = fixture();
    f.start('agentMessage', 'partial', { text: 'Partial' });
    f.start('commandExecution', 'command', { command: 'pwd', status: 'inProgress' });
    f.notify('item/agentMessage/delta', { itemId: 'other-turn', turnId: 'turn-2', delta: 'Still streaming' });
    f.notify('turn/completed', { turn: { id: 'turn-1', items: [{ type: 'agentMessage', id: 'partial', text: 'Final' }] } });
    expect(f.entry('partial')).toMatchObject({ complete: true, message: { content: 'Final' } });
    expect(f.entry('command')).toMatchObject({ complete: true, message: { status: 'unknown' } });
    expect(f.entry('other-turn').complete).toBe(false);
    const count = f.events.length;
    f.notify('item/agentMessage/delta', { itemId: 'late', delta: 'Late' });
    f.start('agentMessage', 'partial', { text: 'Replay' });
    expect(f.events).toHaveLength(count);
  });

  it('only confirms explicit child IDs and does not infer child completion from parent/tool completion', () => {
    const f = fixture();
    f.start('collabAgentToolCall', 'spawn', { tool: 'spawnAgent', status: 'inProgress', senderThreadId: 'main', receiverThreadIds: [], prompt: 'Inspect sources', agentsStates: { impostor: { status: 'running' } } });
    expect(f.items.knowsChild('impostor')).toBe(false);
    f.finish('collabAgentToolCall', 'spawn', { tool: 'spawnAgent', status: 'completed', senderThreadId: 'main', receiverThreadIds: ['child', 'main'], prompt: 'Inspect sources', model: 'test-model', agentsStates: { child: { status: 'running', message: 'Inspecting' } } });
    expect(f.items.knowsChild('child')).toBe(true);
    expect(f.items.knowsChild('main')).toBe(false);
    expect(f.state.subagents).toHaveLength(1);
    expect(f.state.subagents[0]).toMatchObject({ agentId: 'child', status: 'active', activity: 'Inspecting', prompt: 'Inspect sources', model: 'test-model' });
    f.notify('turn/completed', { turn: { id: 'turn-1', items: [] } });
    expect(f.state.subagents[0].status).toBe('active');
    f.notify('item/completed', { turnId: 'turn-2', item: { type: 'collabAgentToolCall', id: 'wait', tool: 'wait', status: 'completed', receiverThreadIds: ['child'], agentsStates: { child: { status: 'completed', message: 'Full result' } } } });
    expect(f.state.subagents).toHaveLength(1);
    expect(f.state.subagents[0]).toMatchObject({ status: 'completed', result: 'Full result' });
    const count = f.events.length;
    f.notify('item/completed', { turnId: 'turn-2', item: { type: 'collabAgentToolCall', id: 'wait', tool: 'wait', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
    expect(f.events).toHaveLength(count);
  });

  it('times overlapping children as one group and starts a fresh clock on a resumed turn', ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const f = fixture();
    vi.setSystemTime(1000);
    f.start('collabAgentToolCall', 'spawn', { tool: 'spawnAgent', receiverThreadIds: ['a', 'b'] });
    expect(f.state.subagents.map(a => a.group)).toEqual([1, 1]);
    f.items.childTurn('a', 'first', 'active');
    vi.setSystemTime(2000);
    f.items.childTurn('a', 'first', 'completed');
    f.finish('subAgentActivity', 'done', { agentThreadId: 'b', kind: 'completed' });
    vi.setSystemTime(8000);
    f.finish('subAgentActivity', 'late', { agentThreadId: 'a', kind: 'completed' });
    expect(f.state.subagents[0]).toMatchObject({ group: 1, startedAt: 1000, finishedAt: 2000 });
    f.items.childTurn('a', 'second', 'active');
    expect(f.state.subagents[0]).toMatchObject({ group: 2, startedAt: 8000, finishedAt: undefined });
  });

  it('does not let a delayed spawn snapshot undo child completion, but allows an explicit resumed run', () => {
    const f = fixture();
    f.start('collabAgentToolCall', 'spawn', { tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } });
    f.finish('subAgentActivity', 'done', { agentThreadId: 'child', kind: 'completed' });
    f.finish('collabAgentToolCall', 'spawn', { tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running', message: 'Stale activity' } } });
    expect(f.state.subagents[0].status).toBe('completed');
    expect(f.state.subagents[0].result).toBeUndefined();
    f.start('collabAgentToolCall', 'resume', { tool: 'resumeAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running', message: 'Resumed activity' } } });
    expect(f.state.subagents[0]).toMatchObject({ status: 'active', activity: 'Resumed activity' });
  });

  it('does not restart a settled child when the parent finishes reporting its start', () => {
    const f = fixture();
    const item = { agentThreadId: 'child', kind: 'started' };
    f.items.childTurn('child', 'early', 'active');
    f.items.childTurn('child', 'early', 'completed');
    f.start('subAgentActivity', 'start', item);
    f.finish('subAgentActivity', 'start', { ...item, agentPath: 'explorer' });
    expect(f.state.subagents[0]).toMatchObject({ status: 'completed', name: 'explorer' });
    f.start('subAgentActivity', 'restart', item);
    expect(f.state.subagents[0].status).toBe('active');
  });

  it('reconstructs child activity/status history without inventing live child sessions', () => {
    const f = fixture();
    f.items.history([turn('past', [
      { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], status: 'completed', agentsStates: { child: { status: 'running', message: 'Last observed activity' } } },
      { type: 'subAgentActivity', id: 'started', agentThreadId: 'other', agentPath: 'explorer', kind: 'started', model: 'child-model' },
    ])]);
    expect(f.state.subagents.map(agent => agent.status)).toEqual(['unknown', 'unknown']);
    f.finish('subAgentActivity', 'done', { agentThreadId: 'other', agentPath: 'explorer', kind: 'completed' });
    expect(f.state.subagents[1]).toMatchObject({ status: 'completed', name: 'explorer', model: 'child-model' });
    f.finish('subAgentActivity', 'interaction', { agentThreadId: 'other', kind: 'interacted' });
    expect(f.state.subagents[1].status).toBe('completed');
    f.items.history([]);
    expect(f.items.knowsChild('child')).toBe(false);
  });

  it('uses current-context token usage instead of cumulative totals and rejects invalid values', () => {
    const f = fixture();
    f.notify('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 9999 }, last: { totalTokens: 120 }, modelContextWindow: 1000 } });
    expect(f.state.usage).toEqual({ tokens: 120, contextWindow: 1000 });
    f.notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: -1 }, modelContextWindow: Infinity } });
    expect(f.state.usage).toEqual({ tokens: 120, contextWindow: 1000 });
    f.items.history([]);
    expect(f.state.usage).toBeUndefined();
  });

  it('merges sparse rate limits and the multi-bucket account read response without leaking account data', () => {
    const f = fixture();
    f.notify('account/rateLimits/updated', {
      rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 123 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 456 } },
      rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 123 } }, extra: { limitId: 'extra', limitName: 'Extra', primary: { usedPercent: 20, windowDurationMins: 60, resetsAt: 789 } } },
      accountId: 'SECRET', credits: { balance: 'SECRET' }, rateLimitUpsell: { raw: 'SECRET' },
    });
    f.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 25, windowDurationMins: null, resetsAt: null }, secondary: null } });
    expect(f.state.limits).toEqual([
      { name: 'Codex', usedPercent: 25, windowMinutes: 300, resetsAt: 123 },
      { name: 'Codex', usedPercent: 40, windowMinutes: 10080, resetsAt: 456 },
      { name: 'Extra', usedPercent: 20, windowMinutes: 60, resetsAt: 789 },
    ]);
    expect(JSON.stringify(f.events)).not.toContain('SECRET');
  });

  it('bounds accumulated UI history and prevents recently evicted item replays', () => {
    const f = fixture();
    for (let index = 0; index < 450; index++) f.finish('agentMessage', `message-${index}`, { text: `Message ${index}` });
    expect(f.state.entries).toHaveLength(400);
    expect(f.state.entries[0].id).toBe('message-50');
    const count = f.events.length;
    f.finish('agentMessage', 'message-0', { text: 'Replay' });
    f.notify('item/agentMessage/delta', { itemId: 'message-0', delta: 'Replay' });
    expect(f.events).toHaveLength(count);
    expect(f.events.some(event => event.type === 'entry' && event.removed?.includes('message-0'))).toBe(true);
    expect(f.events.some(event => event.type === 'history')).toBe(false);
    f.items.history([turn('past', Array.from({ length: 450 }, (_, index) => ({ type: 'agentMessage', id: `past-${index}`, text: `${index}` })))]);
    expect(f.state.entries).toHaveLength(400);
    expect(f.state.entries[0].id).toBe('past-50');
  });

  it('bounds streamed summaries, text and child observations and ignores malformed/unknown payloads', () => {
    const f = fixture();
    const ignored: [string, Record<string, unknown>][] = [
      ['item/started', { item: null }], ['item/completed', { item: { id: 'x', type: 'unknown', raw: 'SECRET' } }],
      ['item/agentMessage/delta', { itemId: {}, delta: 'SECRET' }],
      ['item/reasoning/summaryTextDelta', { itemId: 'invalid', summaryIndex: 1e9, delta: 'SECRET' }],
      ['item/reasoning/summaryTextDelta', { itemId: 'invalid', summaryIndex: -1, delta: 'SECRET' }],
      ['item/reasoning/summaryTextDelta', { itemId: 'invalid', summaryIndex: 0.5, delta: 'SECRET' }],
      ['rawResponseItem/completed', { item: { text: 'SECRET' } }],
    ];
    for (const [method, params] of ignored) f.notify(method, params);
    expect(f.events).toHaveLength(0);
    for (let index = 0; index < 128; index++) f.notify('item/reasoning/summaryTextDelta', { itemId: 'reason', summaryIndex: index, delta: 'x'.repeat(40_000) });
    const blocks = f.entry('reason').message.content;
    expect(Array.isArray(blocks) && String(blocks[0].thinking).length).toBeLessThanOrEqual(32_768);
    for (let index = 0; index < 3; index++) f.notify('item/agentMessage/delta', { itemId: 'text', delta: 'x'.repeat(40_000) });
    expect(String(f.entry('text').message.content)).toHaveLength(32_768);
    for (let index = 0; index < 150; index++) f.finish('subAgentActivity', `activity-${index}`, { agentThreadId: `child-${index}`, agentPath: 'explorer', kind: 'started' });
    expect(f.state.subagents).toHaveLength(128);
    expect(f.items.knowsChild('child-0')).toBe(false);
    expect(f.items.knowsChild('child-149')).toBe(true);
    expect(JSON.stringify(f.events)).not.toContain('SECRET');
  });
});
