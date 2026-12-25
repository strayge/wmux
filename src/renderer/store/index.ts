import { create } from 'zustand';
import type { AgentPreferences } from '../../shared/agent-integrations';
import type { UpdatePrefs } from '../../shared/update-prefs';
import { WorkspaceSlice, createWorkspaceSlice } from './workspace-slice';
import { SettingsSlice, createSettingsSlice } from './settings-slice';
import { NotificationSlice, createNotificationSlice } from './notification-slice';
import { SurfaceSlice, createSurfaceSlice } from './surface-slice';
import { AgentSlice, createAgentSlice } from './agent-slice';
import { OrchestrationSlice, createOrchestrationSlice } from './orchestration-slice';
import { ProgressSlice, createProgressSlice } from './progress-slice';
import { AgentStateSlice, createAgentStateSlice } from './agent-state-slice';
import { PromptSlice, createPromptSlice } from './prompt-slice';
import { OscTitleSlice, createOscTitleSlice } from './osc-title-slice';
import { BrowserTitleSlice, createBrowserTitleSlice } from './browser-title-slice';
import { surfaceIds } from './browser-identity';
import { createAutomaticStatusSlice, type AutomaticStatusSlice, type AutomaticStatusPayload } from './automatic-status-slice';

export type WmuxStore = WorkspaceSlice & SettingsSlice & NotificationSlice & SurfaceSlice & AgentSlice & OrchestrationSlice & ProgressSlice & AgentStateSlice & PromptSlice & OscTitleSlice & BrowserTitleSlice & AutomaticStatusSlice;

export const useStore = create<WmuxStore>()((...args) => ({
  ...createWorkspaceSlice(...args),
  ...createSettingsSlice(...args),
  ...createNotificationSlice(...args),
  ...createSurfaceSlice(...args),
  ...createAgentSlice(...args),
  ...createOrchestrationSlice(...args),
  ...createProgressSlice(...args),
  ...createAgentStateSlice(...args),
  ...createPromptSlice(...args),
  ...createOscTitleSlice(...args),
  ...createBrowserTitleSlice(...args),
  ...createAutomaticStatusSlice(...args),
}));

// Reflect preferences saved in another window without writing them back.
if (typeof window !== 'undefined') {
  window.wmux?.integration?.onPreferencesChanged?.((agentPreferences: AgentPreferences) => {
    useStore.setState({ agentPreferences });
  });
  // Subscribe before seeding: an older async snapshot must not overwrite live
  // deltas, including tombstones, but still seeds other (possibly hidden) panes.
  let changedDuringSeed: Set<string> | null = new Set();
  window.wmux?.pty?.onAutomaticStatus?.((payload: AutomaticStatusPayload) => {
    changedDuringSeed?.add(payload.surfaceId);
    useStore.getState().setAutomaticStatus(payload);
  });
  void window.wmux?.pty?.listAutomaticStatuses?.().then((payloads: AutomaticStatusPayload[]) => {
    for (const payload of payloads) {
      if (!changedDuringSeed?.has(payload.surfaceId)) useStore.getState().setAutomaticStatus(payload);
    }
  }).catch(() => {}).finally(() => { changedDuringSeed = null; });
  window.wmux?.settings?.onUpdatePrefsChanged?.((updatePrefs: UpdatePrefs) => {
    useStore.setState({ updatePrefs });
  });
}

// A removed logical browser retires its credentials. Hiding, hibernation and
// moving between panel/tree retain the identity and never reach this close path.
useStore.subscribe((state, previous) => {
  if (state.workspaces === previous.workspaces || typeof window === 'undefined' || !window.wmux?.browser?.retireProfile) return;
  if (state.workspaces.length === previous.workspaces.length && state.workspaces.every((ws, i) =>
    ws.splitTree === previous.workspaces[i].splitTree && ws.browserSurfaceId === previous.workspaces[i].browserSurfaceId)) return;
  const live = surfaceIds(state.workspaces, 'browser');
  for (const id of surfaceIds(previous.workspaces, 'browser')) {
    if (!live.has(id)) void window.wmux.browser.retireProfile(id).catch(() => {});
  }
});
