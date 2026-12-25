/** Explicit Codex actions share lifecycle policy with Pi; mounting only attaches. */
import type { CodexBatch, CodexBridge, CodexSnapshot } from '../../../shared/codex-native-state';
import { reduceCodexEvent } from '../../../shared/codex-native-state';
import type { NativeStart } from '../../../shared/native-agent';
import type { PaneId, WorkspaceId, SurfaceId } from '../../../shared/types';
import { attachNative } from '../NativeAgent/attach-native';
import { nativeLifecycle } from '../NativeAgent/open-native';

export function codexBridge(): CodexBridge { return window.wmux.codexNative; }
const lifecycle = nativeLifecycle<CodexSnapshot, CodexBatch>({
  provider: 'codex', label: 'Codex', sessionField: 'codexSessionId', targetField: 'codexTarget',
  session: snapshot => snapshot.sessionId, bridge: () => lifecycleBridge(codexBridge()),
});
function lifecycleBridge(bridge: CodexBridge) {
  return { attach: (id: string) => bridge.attach(id), onEvents: (callback: (batch: CodexBatch) => void) => bridge.onEvents(callback), stop: (id: string) => bridge.stop(id),
    start: (id: string, target: NativeStart, session?: string, restart?: boolean) => bridge.start(id, target, { ...(session !== undefined ? { sessionId: session } : {}), ...(restart ? { restart: true } : {}) }) };
}
export function pinCodexTarget(snapshot: CodexSnapshot): void { lifecycle.pin(snapshot); }
export function refreshCodexMetadata(id: string, bridge = codexBridge()): Promise<void> { return lifecycle.refresh(id, lifecycleBridge(bridge)); }
export function subscribeCodexMetadata(bridge = codexBridge()): () => void { return lifecycle.subscribe(lifecycleBridge(bridge)); }
export function restoreNativeCodexSessions(): void { lifecycle.restore(); }
export function startNativeCodex(id: string, mode: 'new' | 'restore' | 'retry', captured?: NativeStart, bridge = codexBridge()): Promise<void> { return lifecycle.start(id, mode, captured, lifecycleBridge(bridge)); }
export function openNativeCodex(workspaceId: WorkspaceId, paneId: PaneId): SurfaceId | null { return lifecycle.open(workspaceId, paneId); }
export function attachCodex(bridge: CodexBridge, id: string, publish: (snapshot: CodexSnapshot) => void, failure: (error: unknown) => void): () => void {
  return attachNative(bridge, id, publish, failure, (snapshot, batch) => {
    if (batch.surfaceId !== snapshot.surfaceId || batch.generation !== snapshot.generation) return snapshot;
    let next = snapshot;
    for (const { seq, event } of batch.events) {
      if (seq <= next.seq) continue;
      if (seq !== next.seq + 1) throw Error('Native Codex sequence gap; reattach');
      next = { ...reduceCodexEvent(next, event), seq };
    }
    return next;
  });
}
