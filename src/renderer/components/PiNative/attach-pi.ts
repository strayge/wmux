/** Subscribe first and replay uncovered events, including those received during attach. */
import { applyPiNativeBatch, type PiNativeBridge, type PiNativeSnapshot } from '../../../shared/pi-native-state';
import { attachNative } from '../NativeAgent/attach-native';

export function attachPi(bridge: PiNativeBridge, id: string, publish: (snapshot: PiNativeSnapshot) => void, failure: (error: unknown) => void): () => void {
  return attachNative(bridge, id, publish, failure, applyPiNativeBatch);
}
