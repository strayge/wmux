import type { CodexBridge, CodexSnapshot } from '../../../shared/codex-native-state';
import type { NativeContext } from '../../../shared/native-agent';
import type { PiNativeBridge, PiNativeSnapshot } from '../../../shared/pi-native-state';

export type NativeConnection = { provider: 'pi'; bridge: PiNativeBridge } | { provider: 'codex'; bridge: CodexBridge };
export type SessionSnapshot = PiNativeSnapshot | CodexSnapshot;

export function nativeContext(snapshot: SessionSnapshot): NativeContext {
  const p = snapshot.projection;
  return 'busy' in p ? { generation: snapshot.generation, conversation: p.conversation ?? snapshot.generation, turnId: p.steerRun }
    : { generation: snapshot.generation, conversation: p.threadId ?? '', turnId: p.turnId };
}

/** Within one surface, acknowledgements may outlive their turn but not their conversation. */
export function sameNativeConversation(a: NativeContext, b: NativeContext): boolean {
  return a.generation === b.generation && a.conversation === b.conversation;
}

/** An idle submit must never become a steer against a newly started turn. */
export function sameNativeTurn(a: NativeContext, b: NativeContext): boolean {
  return sameNativeConversation(a, b) && a.turnId === b.turnId;
}
