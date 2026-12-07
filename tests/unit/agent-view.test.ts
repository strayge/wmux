import { describe, it, expect } from 'vitest';
import { agentsForWorkspace, MORE_KEY } from '../../src/renderer/store/agent-view';
import { SplitNode, SurfaceId, PaneId } from '../../src/shared/types';

const leaf = (paneId: string, surfaceIds: string[]): SplitNode => ({
  type: 'leaf',
  paneId: paneId as PaneId,
  surfaces: surfaceIds.map(id => ({ id, type: 'terminal' } as any)),
  activeSurfaceIndex: 0,
} as SplitNode);

const NOW = 1_000_000;
const obs = (agents: any[], lastUpdate = NOW) => ({ agents, activeSkill: null, lastTool: null, lastUpdate, isDone: false });

describe('agentsForWorkspace', () => {
  it('maps observer agents of the workspace surfaces', () => {
    const tree = leaf('pane-1', ['surf-a']);
    const out = agentsForWorkspace(tree, { 'surf-a': obs([{ name: 'review:bugs', toolUses: 12, tokens: '45k', done: false }]) }, new Map(), NOW);
    expect(out.lines).toEqual([{ key: 'surf-a:review:bugs', name: 'review:bugs', detail: '⚒12 · 45k', done: false, toolUses: 12 }]);
    expect(out).toMatchObject({ total: 1, running: 1 });
  });

  it('hides exited wmux-spawned agents without discarding their count', () => {
    const tree = leaf('pane-1', ['surf-a', 'surf-b']);
    const meta = new Map([
      ['surf-b' as SurfaceId, { agentId: 'ag-1', label: 'worker-1', status: 'exited' as const }],
    ]);
    const out = agentsForWorkspace(tree, {}, meta, NOW);
    expect(out.lines).toEqual([]);
    expect(meta.size).toBe(1);
    expect(out).toMatchObject({ total: 1, running: 0 });
  });

  it('ignores observer data older than 5 minutes (TTL)', () => {
    const tree = leaf('pane-1', ['surf-a']);
    const out = agentsForWorkspace(tree, { 'surf-a': obs([{ name: 'x', toolUses: 1, tokens: '1k', done: false }], NOW - 301_000) }, new Map(), NOW);
    expect(out).toEqual({ lines: [], total: 0, running: 0, shells: 0 });
  });

  it('ignores surfaces that belong to other workspaces', () => {
    const tree = leaf('pane-1', ['surf-a']);
    const out = agentsForWorkspace(tree, { 'surf-other': obs([{ name: 'x', toolUses: 1, tokens: '1k', done: false }]) }, new Map(), NOW);
    expect(out).toEqual({ lines: [], total: 0, running: 0, shells: 0 });
  });

  it('hides completed agents while other agents still run', () => {
    const tree = leaf('pane-1', ['surf-a']);
    const out = agentsForWorkspace(tree, { 'surf-a': obs([
      { name: 'a', toolUses: 1, tokens: '1k', done: true },
      { name: 'b', toolUses: 2, tokens: '2k', done: false },
    ]) }, new Map(), NOW);
    expect(out.lines.map(x => x.name)).toEqual(['b']);
    expect(out).toMatchObject({ total: 2, running: 1 });
  });

  it('caps at 4 lines: 3 agents + a summary of the rest', () => {
    const agents = Array.from({ length: 8 }, (_, i) => ({ name: `ag-${i}`, toolUses: 2, tokens: '1k', done: false }));
    const tree = leaf('pane-1', ['surf-a']);
    const out = agentsForWorkspace(tree, { 'surf-a': obs(agents) }, new Map(), NOW);
    expect(out.lines).toHaveLength(4);
    expect(out.lines[3]).toMatchObject({ key: MORE_KEY, name: '+5 more', detail: '⚒10' });
    // Counts reflect the true merged list, not the capped display lines.
    expect(out.total).toBe(8);
    expect(out.running).toBe(8);
  });

  it('shows exactly 4 agents without a summary; 5 agents become 3 + summary', () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `ag-${i}`, toolUses: 1, tokens: '1k', done: false }));
    const tree = leaf('pane-1', ['surf-a']);

    const four = agentsForWorkspace(tree, { 'surf-a': obs(mk(4)) }, new Map(), NOW);
    expect(four.lines).toHaveLength(4);
    expect(four.lines.some(a => a.key === MORE_KEY)).toBe(false);

    const five = agentsForWorkspace(tree, { 'surf-a': obs(mk(5)) }, new Map(), NOW);
    expect(five.lines).toHaveLength(4);
    expect(five.lines[3]).toMatchObject({ key: MORE_KEY, name: '+2 more' });
    expect(five).toMatchObject({ total: 5, running: 5 });
  });

  it('excludes completed history from overflow rows and tool counts', () => {
    const tree = leaf('pane-1', ['surf-a']);
    const agents = [
      { name: 'r1', toolUses: 1, tokens: '1k', done: false },
      { name: 'r2', toolUses: 1, tokens: '1k', done: false },
      { name: 'r3', toolUses: 1, tokens: '1k', done: false },
      { name: 'd1', toolUses: 3, tokens: '1k', done: true },
      { name: 'd2', toolUses: 4, tokens: '1k', done: true },
    ];
    const out = agentsForWorkspace(tree, { 'surf-a': obs(agents) }, new Map(), NOW);
    expect(out.lines.map(a => a.name)).toEqual(['r1', 'r2', 'r3']);
    expect(out).toMatchObject({ total: 5, running: 3 });
    const active = Array.from({ length: 5 }, (_, i) => ({ name: `active-${i}`, toolUses: 2, tokens: '1k', done: false }));
    const overflow = agentsForWorkspace(tree, { 'surf-a': obs([...active, ...agents.slice(3)]) }, new Map(), NOW);
    expect(overflow.lines[3]).toMatchObject({ key: MORE_KEY, name: '+2 more', done: false, detail: '⚒4' });
  });

  it('merges one observer agent and one wmux agent in the same call', () => {
    const tree = leaf('pane-1', ['surf-a', 'surf-b']);
    const meta = new Map([
      ['surf-b' as SurfaceId, { agentId: 'ag-1', label: 'worker-1', status: 'running' as const }],
    ]);
    const out = agentsForWorkspace(tree, { 'surf-a': obs([{ name: 'obs-agent', toolUses: 3, tokens: '2k', done: false }]) }, meta, NOW);
    expect(out.lines).toHaveLength(2);
    expect(out.lines.map(a => a.key)).toEqual(['surf-a:obs-agent', 'wmux:surf-b']);
    expect(out.lines[1]).toMatchObject({ name: 'worker-1', done: false, paneId: 'pane-1' });
    expect(out).toMatchObject({ total: 2, running: 2 });
  });
});

it('removes a declared subagent immediately on completion and keeps its history', () => {
  const tree = leaf('pane-1', ['surf-a']);
  const agent = { id: 'child-1', name: 'review', toolUses: 2, tokens: '1k', done: false, touchedAt: NOW };
  const activity = { 'surf-a': obs([agent]) };
  expect(agentsForWorkspace(tree, activity, new Map(), NOW).lines).toHaveLength(1);
  agent.done = true;
  expect(agentsForWorkspace(tree, activity, new Map(), NOW)).toEqual({ lines: [], total: 1, running: 0, shells: 0 });
  expect(activity['surf-a'].agents).toEqual([agent]);
});
