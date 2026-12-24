import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceId } from '../../src/shared/types';
vi.mock('../../src/renderer/hooks/useTerminal', () => ({ surfaceTerminalRegistry: new Map(), showPaneNotice: () => {} }));
vi.mock('../../src/renderer/topology-publisher', () => ({ startTopologyPublisher: () => {} }));
import { useStore } from '../../src/renderer/store';
import { createLeaf } from '../../src/renderer/store/split-utils';
import { initPipeBridge } from '../../src/renderer/pipe-bridge';
let active: WorkspaceId, other: WorkspaceId;
const bridge = () => window as any;
const read = (id: WorkspaceId) => useStore.getState().workspaces.find(ws => ws.id === id)!;
beforeEach(() => {
  vi.stubGlobal('window', {});
  useStore.setState({ workspaces: [], activeWorkspaceId: null, browserTitles: {} });
  active = useStore.getState().createWorkspace({ title: 'Active', browserOpen: true, splitTree: createLeaf() });
  other = useStore.getState().createWorkspace({ title: 'Other', browserOpen: false, splitTree: createLeaf() });
  initPipeBridge();
});
afterEach(() => vi.unstubAllGlobals());
it('lists stable panel identities and custom tab titles without opening or selecting workspaces', () => {
  const ws = read(other); if (ws.splitTree.type !== 'leaf') throw new Error('expected leaf');
  const id = useStore.getState().addSurface(other, ws.splitTree.paneId, 'browser', { url: 'https://example.com', customTitle: 'Custom' })!;
  useStore.getState().setBrowserTitle(id, 'Page title');
  // A hidden panel still owns an open browser; discovery must not show it.
  useStore.getState().updateWorkspaceMetadata(active, { browserOpen: false });
  const rows = bridge().__wmux_listBrowsers();
  expect(read(active).browserOpen).toBe(false);
  expect(rows).toContainEqual(expect.objectContaining({ surfaceId: read(active).browserSurfaceId, panel: true, workspaceId: active }));
  expect(rows).toContainEqual(expect.objectContaining({ surfaceId: id, title: 'Custom', workspaceId: other, workspaceName: 'Other' }));
  expect(read(other).browserOpen).toBe(false);
  expect(useStore.getState().activeWorkspaceId).toBe(active);
});
it('resolves caller context strictly and opens a fresh web tab on each request', () => {
  const ws = read(other); if (ws.splitTree.type !== 'leaf') throw new Error('expected leaf');
  const caller = ws.splitTree.surfaces[0].id;
  expect(bridge().__wmux_browserWorkspace(caller)).toEqual({ workspaceId: other });
  expect(bridge().__wmux_browserWorkspace('closed')).toBeNull();
  expect(bridge().__wmux_openBrowser(other, 'https://example.com', 'closed').error).toMatch(/Caller/);
  const one = bridge().__wmux_openBrowser(other, 'https://example.com', caller);
  const two = bridge().__wmux_openBrowser(other, 'https://example.com', caller);
  expect(one.surfaceId).toMatch(/^surf-/);
  expect(two.surfaceId).not.toBe(one.surfaceId);
  expect(bridge().__wmux_listBrowsers().filter((row: any) => row.workspaceId === other)).toHaveLength(2);
});
