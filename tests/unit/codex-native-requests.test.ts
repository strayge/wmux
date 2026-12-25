import { describe, expect, it, vi } from 'vitest';
import { codexRequest } from '../../src/main/codex-native-requests';
import type { CodexAnswer } from '../../src/shared/codex-native-state';

const common = { threadId: 'thread', turnId: 'turn', itemId: 'item', startedAtMs: 42 };
const noChanges = () => undefined;
const command = (extra: Record<string, unknown> = {}) => ({ ...common, kind: 'command', environmentId: null,
  command: 'git status --short', cwd: '/project', reason: 'Inspect the working tree', ...extra });
const permissions = (profile: unknown, extra: Record<string, unknown> = {}) => ({ ...common, environmentId: null,
  cwd: '/project', reason: 'Read an explicit folder', permissions: profile, ...extra });
const file = (extra: Record<string, unknown> = {}) => ({ ...common, reason: 'Apply the reviewed patch', ...extra });
const change = { path: '/project/a.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new' };
const question = (extra: Record<string, unknown> = {}) => ({ id: 'choice', header: 'Direction', question: 'Choose the next step',
  isOther: false, isSecret: false, options: [{ label: 'Review', description: 'Read the diff' }, { label: 'Stop', description: 'Do not continue' }], ...extra });
const questions = (items: unknown[] = [question()]) => ({ threadId: 'thread', turnId: 'turn', itemId: 'question-item',
  isBlocking: true, autoResolutionMs: null, questions: items });
const answers = (id: string, value: string): CodexAnswer => ({ answers: [{ id, value }] });
const malformed = (value: unknown) => value as CodexAnswer;

function pending(method: string, params: Record<string, unknown>, changes: (itemId: string) => unknown = noChanges) {
  const result = codexRequest(method, params, changes);
  expect(result).toBeDefined();
  return result!;
}

describe('Codex 0.180 server-initiated requests', () => {
  it('creates opaque independent tokens, with no wire id or lifecycle ownership', () => {
    const first = pending('item/commandExecution/requestApproval', command());
    const second = pending('item/commandExecution/requestApproval', command());
    expect(first.request.token).toMatch(/^[a-f0-9-]{36}$/);
    expect(first.request.token).not.toBe(second.request.token);
    expect(first.request).toMatchObject({ threadId: 'thread', turnId: 'turn', kind: 'command', canAllow: true });
    expect(first.answer({ decision: 'allow' })).toEqual({ decision: 'accept' });
    expect(first.answer({ decision: 'decline' })).toEqual({ decision: 'decline' });
  });

  it('shows the complete command, cwd, reason, environment, actions and proposed amendments but approves only once', () => {
    const params = command({ approvalId: 'callback-id', environmentId: 'remote-environment',
      command: `printf '%s' '${'long command '.repeat(400)}'`, commandActions: [{ type: 'unknown', command: 'printf' }],
      proposedExecpolicyAmendment: ['printf'], networkApprovalContext: { host: 'example.test', protocol: 'https' },
      proposedNetworkPolicyAmendments: [{ host: 'example.test', action: 'allow' }] });
    const result = pending('item/commandExecution/requestApproval', params);
    expect(result.request.kind).toBe('command');
    if (result.request.kind === 'questions') throw new Error('Wrong request kind');
    expect(result.request.reason).toBe(params.reason);
    expect(result.request.detail).toContain(JSON.stringify(params, null, 2));
    expect(result.answer({ decision: 'allow' })).toEqual({ decision: 'accept' });
    for (const value of ['acceptForSession', 'cancel', 'acceptWithExecpolicyAmendment']) {
      expect(() => result.answer(malformed({ decision: value }))).toThrow('Invalid Codex request answer');
    }
    expect(() => result.answer(malformed({ decision: 'allow', permissions: { network: { enabled: true } } }))).toThrow();
  });

  it.each([{ command: undefined }, { command: null }, { command: '' }, { cwd: null }, { kind: 'writeStdin' }])(
    'makes unavailable/ambiguous command details decline-only: %j', extra => {
      const result = pending('item/commandExecution/requestApproval', command(extra));
      expect(result.request).toMatchObject({ canAllow: false });
      expect(() => result.answer({ decision: 'allow' })).toThrow();
      expect(result.answer({ decision: 'decline' })).toEqual({ decision: 'decline' });
      if (result.request.kind !== 'questions') result.request.canAllow = true;
      expect(() => result.answer({ decision: 'allow' })).toThrow();
    });

  it('honors availableDecisions from a live 0.180.0 experimental handshake without granting an amendment', () => {
    const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['printf', 'approved'] } };
    const request = (availableDecisions: unknown[]) => pending('item/commandExecution/requestApproval', command({ availableDecisions }));
    expect(request(['accept', amendment, 'cancel']).answer({ decision: 'allow' })).toEqual({ decision: 'accept' });
    expect(() => request([amendment, 'cancel']).answer({ decision: 'allow' })).toThrow();
  });

  it('supports documented missing-kind compatibility and human commands, not parsed-action-only approval', () => {
    expect(pending('item/commandExecution/requestApproval', command({ kind: undefined })).answer({ decision: 'allow' })).toEqual({ decision: 'accept' });
    expect(pending('item/commandExecution/requestApproval', command({ kind: 'humanCommand' })).answer({ decision: 'allow' })).toEqual({ decision: 'accept' });
    expect(pending('item/commandExecution/requestApproval', command({ command: null, commandActions: [{ type: 'read', command: 'cat', name: 'file', path: '/project/file' }] })).request).toMatchObject({ canAllow: false });
  });

  it('uses the exact requested item raw changes array and displays the full patch including renames', () => {
    const changes = [change, { path: '/project/new', kind: { type: 'add' }, diff: '+created' },
      { path: '/project/deleted', kind: { type: 'delete' }, diff: '-deleted' },
      { path: '/project/moved', kind: { type: 'update', move_path: '/project/renamed' }, diff: '+moved' }];
    const lookup = vi.fn(() => changes);
    const result = pending('item/fileChange/requestApproval', file(), lookup);
    expect(lookup).toHaveBeenCalledExactlyOnceWith('item');
    expect(result.request).toMatchObject({ kind: 'file', canAllow: true, reason: 'Apply the reviewed patch' });
    if (result.request.kind === 'questions') throw new Error('Wrong request kind');
    expect(result.request.detail).toContain(JSON.stringify({ ...file(), changes }, null, 2));
    expect(result.answer({ decision: 'allow' })).toEqual({ decision: 'accept' });
    expect(result.answer({ decision: 'decline' })).toEqual({ decision: 'decline' });
  });

  it.each([undefined, null, [], [{ ...change, diff: '' }]])('keeps unavailable file details decline-only: %j', changes => {
    const result = pending('item/fileChange/requestApproval', file(), () => changes);
    expect(result.request).toMatchObject({ canAllow: false });
    expect(() => result.answer({ decision: 'allow' })).toThrow();
    expect(result.answer({ decision: 'decline' })).toEqual({ decision: 'decline' });
  });

  it('never grants a session root and rejects malformed changes rather than approving a different shape', () => {
    const result = pending('item/fileChange/requestApproval', file({ grantRoot: '/project' }), () => [change]);
    expect(result.request).toMatchObject({ canAllow: false });
    expect(() => result.answer({ decision: 'allow' })).toThrow();
    for (const changes of [{ changes: [change] }, [change, { ...change, diff: 1 }], [{ ...change, kind: { type: 'update' } }], [{ path: '/project' }]]) {
      expect(codexRequest('item/fileChange/requestApproval', file(), () => changes)).toBeUndefined();
    }
  });

  it('grants only original explicit filesystem paths for this turn without changing subsequent review policy', () => {
    const profile = { network: { enabled: false }, fileSystem: { read: ['/project/reference'], write: ['/project/output'],
      entries: [{ path: { type: 'path', path: '/project/private' }, access: 'deny' }], globScanMaxDepth: 3 } };
    const params = permissions(profile);
    const result = pending('item/permissions/requestApproval', params);
    expect(result.request).toMatchObject({ kind: 'permissions', canAllow: true });
    if (result.request.kind === 'questions') throw new Error('Wrong request kind');
    expect(result.request.detail).toContain(JSON.stringify(params, null, 2));
    profile.fileSystem.write.push('/');
    expect(result.answer({ decision: 'allow' })).toEqual({ permissions: { network: { enabled: false }, fileSystem: {
      read: ['/project/reference'], write: ['/project/output'], entries: [{ path: { type: 'path', path: '/project/private' }, access: 'deny' }], globScanMaxDepth: 3,
    } }, scope: 'turn' });
    const first = result.answer({ decision: 'allow' }) as { permissions: { fileSystem: { write: string[] } } };
    first.permissions.fileSystem.write.push('/');
    expect(result.answer({ decision: 'allow' })).not.toEqual(first);
    expect(result.answer({ decision: 'decline' })).toEqual({ permissions: {}, scope: 'turn' });
  });

  it('supports concrete Windows paths and path entries without legacy grants', () => {
    const profile = { network: null, fileSystem: { read: null, write: null,
      entries: [{ path: { type: 'path', path: 'C:\\project\\output' }, access: 'write' }] } };
    const result = pending('item/permissions/requestApproval', permissions(profile));
    expect(result.request).toMatchObject({ canAllow: true });
    expect(result.answer({ decision: 'allow' })).toEqual({ permissions: { fileSystem: profile.fileSystem }, scope: 'turn' });
  });

  it.each([
    { network: { enabled: true }, fileSystem: null },
    { network: null, fileSystem: null },
    { network: null, fileSystem: { read: [], write: [] } },
    ...['/', 'C:\\', 'C:/', '\\\\server\\share', '//server/share', '\\drive-relative', '\\\\.\\pipe\\name',
      '/project/..', 'relative/path', '/project/*'].map(path => ({ network: null, fileSystem: { read: [path], write: null } })),
    { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: 'glob_pattern', pattern: '/project/**' }, access: 'write' }] } },
    { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'write' }] } },
  ])('declines empty, network or broad/ambiguous permission scopes: %j', profile => {
    const result = pending('item/permissions/requestApproval', permissions(profile));
    expect(result.request).toMatchObject({ canAllow: false });
    expect(() => result.answer({ decision: 'allow' })).toThrow();
    expect(result.answer({ decision: 'decline' })).toEqual({ permissions: {}, scope: 'turn' });
  });

  it('returns exact answer labels and permitted free text, preserves secret values without logging', () => {
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const result = pending('item/tool/requestUserInput', questions([question(), question({ id: 'other', isOther: true }),
      question({ id: 'secret', isSecret: true, options: null })]));
    expect(result.request).toMatchObject({ kind: 'questions', questions: [{ other: false }, { other: true }, { secret: true, other: true }] });
    expect(result.answer({ answers: [{ id: 'secret', value: '  not-a-real-secret  ' }, { id: 'choice', value: 'Review' }, { id: 'other', value: 'My own plan' }] }))
      .toEqual({ answers: { choice: { answers: ['Review'] }, other: { answers: ['My own plan'] }, secret: { answers: ['  not-a-real-secret  '] } } });
    expect(() => result.answer(answers('secret', 'never-echo-this'))).toThrow('Invalid Codex request answer');
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    log.mockRestore(); error.mockRestore();
  });

  it('binds answers to the original questions, not mutable UI or server arrays', () => {
    const params = questions();
    const result = pending('item/tool/requestUserInput', params);
    (params.questions[0] as ReturnType<typeof question>).options[0].label = 'Injected';
    if (result.request.kind !== 'questions') throw new Error('Wrong request kind');
    result.request.questions[0].options.push({ label: 'Injected', description: '' });
    result.request.questions[0].other = true;
    expect(() => result.answer(answers('choice', 'Injected'))).toThrow();
    expect(result.answer(answers('choice', 'Review'))).toEqual({ answers: { choice: { answers: ['Review'] } } });
  });

  it.each([
    { decision: 'allow' }, { answers: [] }, { answers: [{ id: 'unknown', value: 'Review' }] },
    { answers: [{ id: 'choice', value: 'review' }] }, { answers: [{ id: 'choice', value: ' Review ' }] },
    { answers: [{ id: 'choice', value: '' }] }, { answers: [{ id: 'choice', value: ['Review'] }] },
    { answers: [{ id: 'choice', value: 'Review', extra: true }] },
    { answers: [{ id: 'choice', value: 'Review' }, { id: 'choice', value: 'Stop' }] },
    { answers: [{ id: 'choice', value: 'Review' }], session: true },
  ])('rejects malformed, incomplete or unauthorized question answers: %j', value => {
    const result = pending('item/tool/requestUserInput', questions());
    expect(() => result.answer(malformed(value))).toThrow('Invalid Codex request answer');
  });

  it('rejects duplicate answer ids even when the answer count matches and handles prototype-like ids safely', () => {
    const result = pending('item/tool/requestUserInput', questions([question(), question({ id: 'second' })]));
    expect(() => result.answer({ answers: [{ id: 'choice', value: 'Review' }, { id: 'choice', value: 'Stop' }] })).toThrow();
    const prototype = pending('item/tool/requestUserInput', questions([question({ id: '__proto__' })]));
    const response = prototype.answer(answers('__proto__', 'Review')) as { answers: Record<string, unknown> };
    expect(Object.hasOwn(response.answers, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(response.answers)).toBe(Object.prototype);
  });

  it.each([
    [], [question(), question()], [question({ options: [{ label: 'Same', description: '' }, { label: 'Same', description: '' }] })],
    [question({ options: [], isOther: false })], [question({ isSecret: 'yes' })], [question({ options: [{ label: 'Review' }] })],
  ].map(items => ({ items })))('rejects malformed or ambiguous question definitions: %j', ({ items }) => {
    expect(codexRequest('item/tool/requestUserInput', questions(items), noChanges)).toBeUndefined();
  });

  it('rejects unsupported, invalid-envelope and malformed known requests without arbitrary operations', () => {
    const lookup = vi.fn(noChanges);
    for (const method of ['mcpServer/elicitation/request', 'account/chatgptAuthTokens/refresh', 'item/tool/call', 'execCommandApproval']) {
      expect(codexRequest(method, command(), lookup)).toBeUndefined();
    }
    expect(lookup).not.toHaveBeenCalled();
    for (const extra of [{ threadId: '' }, { turnId: null }, { itemId: 7 }, { startedAtMs: NaN }, { reason: {} },
      { kind: null }, { kind: 'unknown' }, { environmentId: 3 }, { command: 4 }, { commandActions: [{ type: 'write', command: 'x' }] },
      { networkApprovalContext: { host: 'test', protocol: 'ftp' } }, { proposedNetworkPolicyAmendments: [{ host: 'test', action: 'unknown' }] }, { unknownGrant: true }]) {
      expect(codexRequest('item/commandExecution/requestApproval', command(extra), lookup)).toBeUndefined();
    }
    for (const profile of [{}, { network: {}, fileSystem: null }, { network: null, fileSystem: { read: [], write: [], entries: [{ path: { type: 'path', path: '/' }, access: 'execute' }] } },
      { network: null, fileSystem: { read: [], write: [], extraScope: '/' } }]) {
      expect(codexRequest('item/permissions/requestApproval', permissions(profile), lookup)).toBeUndefined();
    }
    expect(codexRequest('item/tool/requestUserInput', { ...questions(), isBlocking: 'true' }, lookup)).toBeUndefined();
    expect(codexRequest('item/tool/requestUserInput', { ...questions(), autoResolutionMs: -1 }, lookup)).toBeUndefined();
  });
});
