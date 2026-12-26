import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
}));

import { handleAgentStateV2, setAnswerWriter } from '../../src/main/agent-state-rpc';
import { resetAgentState } from '../../src/main/agent-state';
import type { SurfaceId } from '../../src/shared/types';

const SID = 'surf-1';

/** Drive a V2 call the way the pipe server does, and await whichever side answers. */
function call(method: string, params: unknown): Promise<{ ok: boolean; result?: any; error?: string }> {
  return new Promise((resolve) => {
    const routed = handleAgentStateV2(
      method,
      params,
      (result: any) => resolve({ ok: true, result }),
      (_code: number, message: string) => resolve({ ok: false, error: message }),
    );
    if (!routed) resolve({ ok: false, error: 'not routed' });
  });
}

let written: Array<{ surfaceId: SurfaceId; payload: { key?: string; text?: string } }>;

beforeEach(() => {
  resetAgentState();
  written = [];
  setAnswerWriter((surfaceId, payload) => { written.push({ surfaceId, payload }); });
});

const CHOICES = [
  { id: 'allow', label: 'Allow', key: '1' },
  { id: 'deny', label: 'Deny', text: 'no' },
];

async function observedPrompt(): Promise<number> {
  return (await call('pane.agent_state', { surfaceId: SID })).result.state.promptId;
}

async function block() {
  await call('pane.report_agent', { surfaceId: SID, awaitingHuman: true, reason: 'permission: Bash', choices: CHOICES });
  return observedPrompt();
}

describe('pane.answer_agent routing (issue #128)', () => {
  it('delivers the declared key to the pane', async () => {
    const promptId = await block();
    const res = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId });
    expect(res.ok).toBe(true);
    expect(written).toEqual([{ surfaceId: SID, payload: { key: '1', text: undefined } }]);
  });

  it('delivers a text payload when that is what the agent declared', async () => {
    const promptId = await block();
    await call('pane.answer_agent', { surfaceId: SID, choiceId: 'deny', promptId });
    expect(written[0].payload.text).toBe('no');
  });

  it('writes NOTHING when the pane is not waiting on anyone', async () => {
    // The guard that keeps this from being a keystroke-injection primitive.
    await call('pane.report_agent', { surfaceId: SID, runDepth: 1 });
    const res = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId: 1 });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not waiting on you/);
    expect(written).toEqual([]);
  });

  it('explains itself when the agent declared no answers', async () => {
    await call('pane.report_agent', { surfaceId: SID, awaitingHuman: true, reason: 'thinking' });
    const res = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId: await observedPrompt() });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/switch to the pane/);
    expect(written).toEqual([]);
  });

  it('refuses an unknown choice rather than sending something else', async () => {
    const promptId = await block();
    const res = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'rm-rf', promptId });
    expect(res.ok).toBe(false);
    expect(written).toEqual([]);
  });

  it('rejects missing or malformed prompt IDs instead of answering the current question', async () => {
    const id = await block();
    for (const promptId of [undefined, null, String(id), 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const res = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId });
      expect(res.error).toMatch(/promptId required/);
    }
    expect(written).toEqual([]);
  });

  it('never treats a malformed choice as a request for the default', async () => {
    await call('pane.report_agent', { surfaceId: SID, awaitingHuman: true, choices: [CHOICES[0]] });
    const promptId = await observedPrompt();
    for (const choiceId of [1, {}, '   ']) {
      const res = await call('pane.answer_agent', { surfaceId: SID, choiceId, promptId });
      expect(res.error).toMatch(/choiceId/);
    }
    expect(written).toEqual([]);
    expect((await call('pane.answer_agent', { surfaceId: SID, promptId })).ok).toBe(true);
  });

  it('a delayed answer cannot consume a new, identical-looking prompt', async () => {
    const old = await block();
    await call('pane.report_agent', { surfaceId: SID, awaitingHuman: false });
    const promptId = await block();
    const { blocked } = (await call('pane.agent_state', {})).result;
    expect(blocked[0].promptId).toBe(promptId);
    const stale = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId: old });
    expect(stale.error).toMatch(/different question/);
    expect(written).toEqual([]);
    expect((await call('pane.answer_agent', { surfaceId: SID, choice: 'deny', promptId })).ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0].payload.text).toBe('no');
    expect((await call('pane.agent_state', { surfaceId: SID })).result.state).toMatchObject({ state: 'blocked', choices: [] });
  });

  it('needs a surface', async () => {
    const res = await call('pane.answer_agent', {});
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/surfaceId required/);
  });

  it('accepts the paneId alias, like the report_* methods', async () => {
    const promptId = await block();
    const res = await call('pane.answer_agent', { paneId: SID, choiceId: 'allow', promptId });
    expect(res.ok).toBe(true);
  });

  it('surfaces a writer failure instead of claiming the answer landed', async () => {
    // An agent can declare a key wmux cannot translate; saying "ok" would leave
    // the user believing they answered a prompt that never saw a keystroke.
    setAnswerWriter(() => { throw new Error('the agent declared an unknown key name: "wat"'); });
    const promptId = await block();
    const res = await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/unknown key name/);
  });

  it('answers only once — the second click finds the choices consumed', async () => {
    const promptId = await block();
    expect((await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId })).ok).toBe(true);
    expect((await call('pane.answer_agent', { surfaceId: SID, choiceId: 'allow', promptId })).ok).toBe(false);
    expect(written).toHaveLength(1);
  });
});

describe('Pi state and alert ordering', () => {
  it('rejects stale input, repeated completions, foreign callers and pre-quit state after release', async () => {
    const surfaceId = 'surf-pi', notify = vi.fn();
    const send = (seq: number, fields: Record<string, unknown>) => {
      let accepted = false;
      handleAgentStateV2('pane.report_agent', { provider: 'pi', surfaceId, caller: surfaceId, seq, ...fields },
        result => { accepted = result.accepted; }, () => { throw new Error('Invalid report'); }, notify);
      return accepted;
    };
    const input = { awaitingHuman: true, reason: 'Confirm?', notify: 'input' };
    expect(send(10, { ...input, caller: 'other' })).toBe(false);
    expect(send(1, { runDepth: 1, awaitingHuman: false })).toBe(true);
    expect(send(3, { awaitingHuman: false })).toBe(true);
    expect(send(2, input)).toBe(false);
    expect(send(4, { notify: 'finished' })).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(send(5, input)).toBe(true);
    expect(send(5, input)).toBe(false);
    expect(send(7, { runDepth: 0 })).toBe(true);
    expect(send(6, { awaitingHuman: false })).toBe(true);
    expect(send(8, { notify: 'finished' })).toBe(true);
    expect(send(8, { notify: 'finished' })).toBe(false);
    expect(send(12, { runDepth: 0, awaitingHuman: false })).toBe(true);
    expect(send(11, input)).toBe(false);
    expect(send(10, { notify: 'finished' })).toBe(false);
    const quit = (seq: number) => call('pane.release_pi_session', { surfaceId, seq, reason: 'quit' });
    expect((await quit(9)).result.released).toBe(false);
    expect((await quit(14)).result.released).toBe(true);
    expect(send(13, input)).toBe(false);
    expect(notify.mock.calls).toEqual([[surfaceId, 'PiInput'], [surfaceId, 'PiFinished']]);
    expect((await call('pane.agent_state', { surfaceId })).result.state.state).toBe('unknown');
  });
});

describe('pane.report_agent choices echo', () => {
  it('reports how many choices were KEPT, so a bad declaration is caught at the source', async () => {
    const res = await call('pane.report_agent', {
      surfaceId: SID,
      awaitingHuman: true,
      choices: [
        { id: 'ok', label: 'Fine', key: '1' },
        { id: 'broken', label: 'No payload' }, // unanswerable — dropped
      ],
    });
    expect(res.result.choices).toBe(1);
  });

  it('omits the count entirely when the report did not mention choices', async () => {
    const res = await call('pane.report_agent', { surfaceId: SID, runDepth: 1 });
    expect(res.result.choices).toBeUndefined();
  });
});

describe('pane.agent_state', () => {
  it('lists the blocked panes with their answers — "which one needs me?" in one call', async () => {
    await block();
    const res = await call('pane.agent_state', {});
    expect(res.result.blocked).toHaveLength(1);
    expect(res.result.blocked[0].choices.map((c: { id: string }) => c.id)).toEqual(['allow', 'deny']);
  });
});
