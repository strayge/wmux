/** Explicit actions and saved-session hydration launch; React mounting only attaches. */
import type { PaneId, SurfaceId, WorkspaceId } from '../../../shared/types';
import type { PiNativeBatch, PiNativeBridge, PiNativeSnapshot, PiNativeStart } from '../../../shared/pi-native-state';
import { nativeLifecycle } from '../NativeAgent/open-native';

export function piBridge(): PiNativeBridge { return window.wmux.piNative as PiNativeBridge; }
function lifecycleBridge(bridge: PiNativeBridge) {
  return { attach: (id: string) => bridge.attach(id), onEvents: (callback: (batch: PiNativeBatch) => void) => bridge.onEvents(callback), stop: (id: string) => bridge.stop(id),
    start: (id: string, target: PiNativeStart, session?: string, restart?: boolean) => bridge.start(id, target, { ...(session !== undefined ? { sessionFile: session } : {}), ...(restart ? { restart: true } : {}) }) };
}
const lifecycle = nativeLifecycle<PiNativeSnapshot, PiNativeBatch>({
  provider: 'pi', label: 'Pi', sessionField: 'piSessionFile', targetField: 'piTarget',
  session: snapshot => snapshot.sessionFile, bridge: () => lifecycleBridge(piBridge()),
});
export function pinPiTarget(snapshot: PiNativeSnapshot): void { lifecycle.pin(snapshot); }
export function refreshPiMetadata(id: string, bridge = piBridge()): Promise<void> { return lifecycle.refresh(id, lifecycleBridge(bridge)); }
export function subscribePiMetadata(bridge = piBridge()): () => void { return lifecycle.subscribe(lifecycleBridge(bridge)); }
export function restoreNativePiSessions(): void { lifecycle.restore(); }
export function startNativePi(id: string, mode: 'restore' | 'retry' | 'new', captured?: PiNativeStart, bridge = piBridge()): Promise<void> { return lifecycle.start(id, mode, captured, lifecycleBridge(bridge)); }
export function openNativePi(workspaceId: WorkspaceId, paneId: PaneId): SurfaceId | null { return lifecycle.open(workspaceId, paneId); }
