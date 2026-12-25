import { StateCreator } from 'zustand';
import { SurfaceId } from '../../shared/types';

export interface AgentMeta {
  agentId: string;
  label: string;
  status?: 'running' | 'exited';
  exitCode?: number;
}

export interface SidebarSubagent {
  id: string;
  name?: string;
  ordinal: number;
  status: 'active' | 'accepted';
}

export interface AgentSlice {
  agentMeta: Map<SurfaceId, AgentMeta>;
  /** Presentation only: children are not roster members or independent focus targets. */
  sidebarSubagents: Map<SurfaceId, SidebarSubagent[]>;
  setSidebarSubagents: (surfaceId: SurfaceId, children: SidebarSubagent[]) => void;
  setAgentMeta: (surfaceId: SurfaceId, meta: AgentMeta) => void;
  removeAgentMeta: (surfaceId: SurfaceId) => void;
  getAgentMeta: (surfaceId: SurfaceId) => AgentMeta | undefined;
}

export const createAgentSlice: StateCreator<AgentSlice, [], [], AgentSlice> = (set, get) => ({
  agentMeta: new Map(),
  sidebarSubagents: new Map(),
  setSidebarSubagents(surfaceId, children) {
    set(state => {
      const previous = state.sidebarSubagents.get(surfaceId) ?? [];
      if (previous.length === children.length && previous.every((child, i) =>
        child.id === children[i].id && child.name === children[i].name && child.ordinal === children[i].ordinal
        && child.status === children[i].status)) return state;
      const sidebarSubagents = new Map(state.sidebarSubagents);
      if (children.length) sidebarSubagents.set(surfaceId, children);
      else sidebarSubagents.delete(surfaceId);
      return { sidebarSubagents };
    });
  },
  setAgentMeta(surfaceId: SurfaceId, meta: AgentMeta): void {
    set((state) => {
      const newMap = new Map(state.agentMeta);
      newMap.set(surfaceId, meta);
      return { agentMeta: newMap };
    });
  },
  removeAgentMeta(surfaceId: SurfaceId): void {
    set((state) => {
      const newMap = new Map(state.agentMeta);
      newMap.delete(surfaceId);
      return { agentMeta: newMap };
    });
  },
  getAgentMeta(surfaceId: SurfaceId): AgentMeta | undefined {
    return get().agentMeta.get(surfaceId);
  },
});
