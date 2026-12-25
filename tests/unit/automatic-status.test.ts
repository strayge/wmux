import { describe, it, expect, vi } from 'vitest';
import { AutomaticStatusParser, AUTOMATIC_STATUS_REPLY } from '../../src/main/automatic-status';
import { createStore } from 'zustand/vanilla';
import { createAutomaticStatusSlice } from '../../src/renderer/store/automatic-status-slice';
import { resolveStatusText, statusClassFor, stateDotClassFor, type StatusTextInputs } from '../../src/renderer/components/Sidebar/workspace-status';

const osc = (body: string) => `\x1b]7501;${body}\x1b\\`;
const tmux = (data: string) => `\x1bPtmux;${data.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`;
function reader() {
  const report = vi.fn();
  const reply = vi.fn();
  let now = 0;
  const parser = new AutomaticStatusParser(report, reply, () => now);
  return { parser, report, reply, advance: () => { now += 1000; } };
}

describe('live automatic status scanner', () => {
  it('handles every chunk boundary, BEL and tmux passthrough', () => {
    for (const sequence of [osc('state=working'), '\x1b]7501;state=working\x07', tmux(osc('state=working'))]) {
      for (let split = 0; split <= sequence.length; split++) {
        const { parser, report } = reader();
        parser.feed(sequence.slice(0, split));
        parser.feed(sequence.slice(split));
        expect(report.mock.calls).toEqual([['working']]);
      }
    }
  });

  it('answers only exact probes, with fixed bytes, rate limited before later terminal discovery', () => {
    const { parser, reply, advance } = reader();
    parser.feed(osc('?') + '\x1b[c' + osc('?') + osc(' ?') + osc('?:state=working'));
    expect(reply.mock.calls).toEqual([[AUTOMATIC_STATUS_REPLY]]);
    advance();
    parser.feed(tmux(osc('?')));
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it('ignores child records, malformed control strings, oversized reports and arbitrary embedded OSC', () => {
    const { parser, report, reply } = reader();
    for (const sequence of [
      osc('id=child:state=blocked'), osc('state=working:state=blocked'), osc('state=other'),
      osc('state=working:msg=' + 'A'.repeat(5000)), osc('state=working\x1b]7501;?'),
      '\x1bP' + osc('state=blocked') + '\x1b\\',
      '\x1bPtmux;' + osc('state=blocked') + '\x1b\\',
      osc('?\n'),
    ]) parser.feed(sequence);
    expect(report).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    parser.feed(osc('state=done:msg=YQ==:kind=permission'));
    expect(report.mock.calls).toEqual([['done']]);
  });

  it('clears on root clear, shell prompt, terminal reset and leaving alternate screen', () => {
    const { parser, report } = reader();
    parser.feed(osc('state=clear') + '\x1b]133;A\x07' + '\x1bc' + '\x1b[?1049l');
    expect(report.mock.calls).toEqual([[null], [null], [null], [null]]);
    parser.feed('\x1b]7501;state=');
    parser.reset();
    parser.feed('working\x07');
    expect(report).toHaveBeenCalledTimes(4);
  });
});

describe('display-only automatic state', () => {
  it('stores no metadata and removes cleared snapshots without touching native state', () => {
    const store = createStore(createAutomaticStatusSlice);
    store.getState().setAutomaticStatus({ surfaceId: 's', state: 'blocked' });
    expect(store.getState().automaticStatuses).toEqual({ s: 'blocked' });
    store.getState().setAutomaticStatus({ surfaceId: 's', state: null });
    expect(store.getState().automaticStatuses).toEqual({});
  });

  it('uses the same fallback in sidebar words, colour and dot, below native state', () => {
    const input: StatusTextInputs = { runningAgentCount: 0, sessionCount: 0, workingSessions: 0,
      blockedSessions: 0, currentToolLabel: null, automaticState: 'blocked', shellState: 'running' };
    const t = ((_key: string, fallback: string) => fallback) as never;
    expect(resolveStatusText(input, t)).toBe('Needs you');
    expect(statusClassFor(input)).toBe('workspace-row__status--blocked');
    expect(stateDotClassFor(input, false)).toBe('workspace-row__state-dot--blocked');
    input.workingSessions = 1;
    expect(resolveStatusText(input, t)).toBe('Running…');
    expect(statusClassFor(input)).toBe('workspace-row__status--working');
    expect(stateDotClassFor(input, false)).toBe('workspace-row__state-dot--running');
    input.statusOverride = 'idle';
    expect(resolveStatusText(input, t)).toBe('Idle');
  });
});
