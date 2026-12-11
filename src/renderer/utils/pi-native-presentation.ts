/** Transient document state survives reparenting, never session serialization. */
export interface PiPresentation {
  draft: string;
  subagents?: {
    generation: string;
    selected?: string;
    expanded: boolean;
    order: string[];
    listTop: number;
    scroll: Map<string, number>;
    tailHeight?: number;
    nonEditorTailHeight?: number;
  };
  editorHeight?: number;
  startPending?: boolean;
  startOwner?: string;
  startError?: string;
  requestTarget?: import('../../shared/pi-native-state').PiNativeStart;
  metadataToken?: number;
  startRevision?: number;
  dialogs: Map<string, { value: string; pending?: boolean }>;
  dialogNotice?: string;
  promptPending?: boolean;
  promptNotice?: string;
  onPromptSettled?: () => void;
  follow: boolean;
  top: number;
  anchor?: { id: string; offset: number };
  expanded: Set<string>;
}
const states = new Map<string, PiPresentation>();
export function piPresentation(id: string): PiPresentation {
  let state = states.get(id);
  if (!state) {
    state = { draft: '', dialogs: new Map(), follow: true, top: 0, expanded: new Set() };
    states.set(id, state);
  }
  return state;
}
export function isCurrentPiPresentation(id: string, state: PiPresentation): boolean {
  return states.get(id) === state;
}
export function disposePiPresentation(id: string): void { states.delete(id); }
