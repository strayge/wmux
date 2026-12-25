import type { StateCreator } from 'zustand';
import type { ProgramState } from '../../shared/agent-integrations';

export interface AutomaticStatusPayload { surfaceId: string; state: ProgramState | null }
export interface AutomaticStatusSlice {
  /** Ephemeral untrusted decoration. Never merged into agent state or persisted. */
  automaticStatuses: Record<string, ProgramState>;
  setAutomaticStatus: (payload: AutomaticStatusPayload) => void;
}
const states = new Set(['idle', 'working', 'blocked', 'done', 'error']);
export const createAutomaticStatusSlice: StateCreator<AutomaticStatusSlice> = set => ({
  automaticStatuses: {},
  setAutomaticStatus: ({ surfaceId, state }) => set(previous => {
    if (!surfaceId || (state !== null && !states.has(state))) return previous;
    if (previous.automaticStatuses[surfaceId] === state) return previous;
    const next = { ...previous.automaticStatuses };
    if (state === null) delete next[surfaceId];
    else next[surfaceId] = state;
    return { automaticStatuses: next };
  }),
});
