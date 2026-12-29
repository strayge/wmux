// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import GitPanel from '../../src/renderer/components/Git/GitPanel';
import { toggledGitPanel } from '../../src/renderer/components/Git/open-git';
import { useStore } from '../../src/renderer/store';
import type { PaneId, WorkspaceInfo } from '../../src/shared/types';

const paneId = 'pane-term' as PaneId;
function workspace(): WorkspaceInfo {
  return {
    id: 'ws-1', title: 'project', cwd: '/fallback', shell: '', pinned: false, unreadCount: 0,
    splitTree: {
      type: 'leaf', paneId, activeSurfaceIndex: 0,
      surfaces: [
        { id: 'surf-term', type: 'terminal', currentCwd: '/project' },
        { id: 'surf-git', type: 'git', cwd: '/other' },
      ],
    },
  } as WorkspaceInfo;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useStore.setState({ workspaces: [] });
});

describe('titlebar Git panel', () => {
  it('pins once and restores the review without touching the split tree or explicit Git tabs', () => {
    const ws = workspace();
    const tree = structuredClone(ws.splitTree);
    expect(toggledGitPanel(ws, null).cwd).toBe('/fallback');
    ws.gitPanel = { ...toggledGitPanel(ws, paneId), gitMode: 'graph', height: 0.48, maximized: true };
    ws.gitPanel = toggledGitPanel(ws, paneId);
    expect(ws.gitPanel.open).toBe(false);
    ws.gitPanel = toggledGitPanel(ws, null);
    expect(ws.gitPanel).toEqual({ open: true, cwd: '/project', gitMode: 'graph', height: 0.48, maximized: false });
    expect(ws.splitTree).toEqual(tree);
    useStore.getState().replaceAllWorkspaces([ws]);
    expect(useStore.getState().workspaces[0].gitPanel).toEqual(ws.gitPanel);
  });

  it('routes through a live surface, pauses when hidden and refreshes on reopen', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const view = vi.fn().mockResolvedValue({ ok: false, code: 'not_repo', error: 'not a repository' });
    vi.stubGlobal('wmux', { git: { view } });
    const ws = workspace();
    ws.gitPanel = toggledGitPanel(ws, paneId);
    useStore.setState({ workspaces: [ws] });
    const container = document.createElement('div');
    const root = createRoot(container);
    const onClose = vi.fn();
    const render = (active = true) => act(async () => {
      root.render(h(GitPanel, { workspace: ws, active, querySurfaceId: 'surf-term', onClose }));
    });
    try {
      await render(false);
      expect(view).not.toHaveBeenCalled();
      await render();
      expect(view).toHaveBeenCalledWith({ op: 'repo', cwd: '/project', surfaceId: 'surf-term' });
      const panel = container.querySelector<HTMLElement>('.git-panel')!;
      expect(panel.style.height).toBe('35%');
      expect(container.querySelector('.split-divider--vertical')).not.toBeNull();
      act(() => panel.querySelector('button')!.click());
      expect(useStore.getState().workspaces[0].gitPanel?.maximized).toBe(true);
      ws.gitPanel = toggledGitPanel(ws, paneId);
      await render();
      expect(panel.hidden).toBe(true);
      expect(container.querySelector('.split-divider')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(view).toHaveBeenCalledTimes(1);
      ws.gitPanel = toggledGitPanel(ws, paneId);
      await render();
      expect(panel.hidden).toBe(false);
      expect(view).toHaveBeenCalledTimes(2);
      expect(view.mock.lastCall?.[0]).not.toHaveProperty('poll');
    } finally {
      act(() => root.unmount());
    }
  });
});
