import { describe, expect, it } from 'vitest';
import { subagentGroup, timedSubagent, type NativeSubagent } from '../../src/shared/native-subagents';

const child = (fields: Partial<NativeSubagent> = {}): NativeSubagent => ({ id: 'child', status: 'accepted', ...fields });

describe('shared native subagent display timing', () => {
  it('groups overlapping launches and advances only after the group settles', () => {
    expect(subagentGroup([])).toBe(1);
    expect(subagentGroup([child({ status: 'completed', group: 1 }), child({ status: 'active', group: 2 })])).toBe(2);
    expect(subagentGroup([child({ group: 2 }), child({ status: 'completed', group: 1 })])).toBe(2);
    expect(subagentGroup([child({ status: 'completed', group: 2 }), child({ status: 'unknown' })])).toBe(3);
  });

  it('keeps result updates on the original clock without adding provider authority', () => {
    const completed = timedSubagent(child({ status: 'completed', startedAt: 1000 }), 1, 2000);
    const updated = timedSubagent({ ...completed, result: 'Full result' }, 2, 8000);
    expect(updated).toEqual({ id: 'child', status: 'completed', group: 1, startedAt: 1000, finishedAt: 2000, result: 'Full result' });
    expect(completed.result).toBeUndefined();
  });

  it.each(['active', 'accepted'] as const)('starts a new clock for an explicitly resumed %s row', status => {
    const row = { ...child({ status, group: 1, startedAt: 1000, finishedAt: 2000 }), token: 'pi-owned', actions: ['resume'] };
    const resumed = timedSubagent(row, 2, 8000);
    expect(resumed).toEqual({ ...row, group: 2, startedAt: 8000, finishedAt: undefined });
    expect(row.finishedAt).toBe(2000);
  });
});
