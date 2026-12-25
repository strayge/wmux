import { describe, expect, it, vi } from 'vitest';
import { codexBranchEntries, codexBranchPlan, codexPromptDraft } from '../../src/main/codex-native-branch';
import { openCodexBranch, readCodexBranch, type CodexCall } from '../../src/main/codex-native-threads';
import { listCodexSkills } from '../../src/main/codex-native-commands';

const source = '01900000-0000-7000-8000-000000000001';
const fork = '01900000-0000-7000-8000-000000000002';
const target = { host: 'wsl' as const, distro: 'Ubuntu', cwd: '/srv/project' };
const user = (id: string, text = id) => ({ id, type: 'userMessage', content: [{ type: 'text', text, text_elements: [] }] });
const reply = (id: string, phase: string | null = 'final_answer') => ({ id, type: 'agentMessage', text: id, phase });
const turn = (id: string, items = [user(`${id}-user`), reply(`${id}-reply`)], status = 'completed') => ({ id, status, items, itemsView: 'full' });
const turns = [turn('turn-1'), turn('turn-2')];
const thread = (id: string) => ({ id, cwd: target.cwd, ephemeral: false, parentThreadId: null, historyMode: 'paginated',
  status: { type: 'idle' }, path: `/home/test/${id}.jsonl`, turns: [], forkedFromId: id === fork ? source : null });
function fixture(forkTurns: unknown[] = turns.slice(0, 1)) {
  const call = vi.fn<CodexCall>(async (method, params) => {
    if (method === 'thread/read') return { thread: thread(String(params.threadId)) };
    if (method === 'thread/turns/list') return { data: params.threadId === source ? turns : forkTurns, nextCursor: null };
    if (method === 'thread/fork') return { thread: thread(fork), cwd: target.cwd };
    if (method === 'thread/start') return { thread: { ...thread(fork), forkedFromId: null }, cwd: target.cwd };
    throw new Error(`Unexpected ${method}`);
  });
  return call;
}

describe('Codex exact stable turn boundaries', () => {
  it('uses the previous finished turn before a prompt and retains through the selected final reply', () => {
    expect(codexBranchPlan(source, turns, 'turn-2-user')).toMatchObject({ lastTurnId: 'turn-1', retained: turns.slice(0, 1), draft: { text: 'turn-2-user' } });
    expect(codexBranchPlan(source, turns, 'turn-1-reply')).toMatchObject({ lastTurnId: 'turn-1', retained: turns.slice(0, 1) });
    expect(codexBranchPlan(source, turns, 'turn-1-user')).toMatchObject({ retained: [], lastTurnId: undefined, draft: { text: 'turn-1-user' } });
  });
  it('allows the first prompt even with later steers, but refuses steer entries and intermediate commentary', () => {
    const steered = turn('steered', [user('first'), reply('comment', 'commentary'), user('steer'), reply('final')]);
    expect(codexBranchEntries(steered)).toEqual({ prompt: 'first', reply: 'final' });
    expect(() => codexBranchPlan(source, [steered], 'steer')).toThrow('boundary');
    expect(() => codexBranchPlan(source, [steered], 'comment')).toThrow('boundary');
    for (const status of ['inProgress', 'failed', 'interrupted']) {
      expect(() => codexBranchPlan(source, [turn('t', [user('u'), reply('a')], status)], 'a')).toThrow('boundary');
    }
    expect(codexBranchEntries({ ...turn('t'), items: [...turn('t').items, { id: 'tool', type: 'commandExecution' }] }).reply).toBeUndefined();
    expect(codexBranchEntries(turn('t', [user('u'), reply('a', 'unknown-phase')])).reply).toBeUndefined();
    expect(codexBranchEntries({ ...turn('t'), error: { message: 'Not a successful answer' } }).reply).toBeUndefined();
  });
  it('refuses missing/duplicate IDs rather than guessing by displayed text', () => {
    expect(() => codexBranchPlan(source, turns, 'missing')).toThrow('missing');
    expect(() => codexBranchPlan(source, [turn('a', [user('same')]), turn('b', [user('same')])], 'same')).toThrow('ambiguous');
  });
  it('restores full untruncated draft text and sniffed inline screenshots, never paths or URLs', () => {
    const text = 'x'.repeat(40000);
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    expect(codexPromptDraft({ ...user('u', text), content: [{ type: 'text', text }, { type: 'image', url: `data:image/png;base64,${image}` }] }))
      .toEqual({ text, images: [new Uint8Array(Buffer.from(image, 'base64'))] });
    for (const part of [{ type: 'localImage', path: '/secret.png' }, { type: 'image', url: 'https://remote/image.png' },
      { type: 'skill', name: 'skill', path: '/skill' }, { type: 'image', url: 'data:image/png;base64,c2VjcmV0' }]) {
      expect(() => codexPromptDraft({ ...user('u'), content: [part] })).toThrow();
    }
  });
  it('hydrates authoritative source items and sends only stable inclusive lastTurnId', async () => {
    const call = fixture();
    const plan = await readCodexBranch(call, target, source, 'turn-2-user');
    const opened = await openCodexBranch(call, target, plan);
    expect(call).toHaveBeenCalledWith('thread/fork', { threadId: source, lastTurnId: 'turn-1', excludeTurns: true });
    expect(opened).toMatchObject({ threadId: fork, turns: turns.slice(0, 1), persisted: true });
    expect(call.mock.calls.some(([, params]) => 'path' in params || 'beforeTurnId' in params || 'sandbox' in params)).toBe(false);
  });
  it('starts an explicitly new empty thread for the first prompt, not an unbounded fork', async () => {
    const call = fixture();
    await openCodexBranch(call, target, codexBranchPlan(source, turns, 'turn-1-user'));
    expect(call).toHaveBeenCalledWith('thread/start', { cwd: target.cwd });
    expect(call.mock.calls.some(([method]) => method === 'thread/fork')).toBe(false);
  });
  it.each([turns, [], [turn('wrong')], [{ ...turns[0], items: [user('turn-1-user', 'substituted'), reply('turn-1-reply')] }]].map(forkTurns => ({ forkTurns })))
    ('rejects ignored boundaries, changed IDs/content and missing fork history (%j)', async ({ forkTurns }) => {
      const call = fixture(forkTurns);
      await expect(openCodexBranch(call, target, codexBranchPlan(source, turns, 'turn-2-user'))).rejects.toThrow();
    });
  it('detects changed source history before writing a fork', async () => {
    const call = fixture();
    await expect(openCodexBranch(call, target, { ...codexBranchPlan(source, turns, 'turn-2-user'), turns: turns.slice(0, 1) })).rejects.toThrow('source history changed');
    expect(call.mock.calls.some(([method]) => method === 'thread/fork')).toBe(false);
  });
});

describe('Codex native skill discovery', () => {
  it('uses the pinned folder and advertises only enabled unambiguous provider-resolved paths', async () => {
    const skill = (name: string, patch = {}) => ({ name, description: `${name} description`, enabled: true, path: `/skills/${name}/SKILL.md`, ...patch });
    const call = vi.fn<CodexCall>(async () => ({ data: [
      { cwd: '/other', skills: [skill('foreign')] },
      { cwd: target.cwd, skills: [skill('good'), skill('off', { enabled: false }), skill('bad/name'), skill('relative', { path: 'relative' }), skill('ambiguous'), skill('ambiguous')] },
    ] }));
    expect([...await listCodexSkills(call, target)]).toEqual([['good', { name: 'good', path: '/skills/good/SKILL.md', description: 'good description' }]]);
    expect(call).toHaveBeenCalledExactlyOnceWith('skills/list', { cwds: [target.cwd], forceReload: true });
  });
});
