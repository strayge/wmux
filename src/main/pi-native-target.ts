/** Pi compatibility boundary; target classification is provider-neutral. */
import type { PiNativeLaunchContext, PiNativeTarget } from '../shared/pi-native-state';
import { resolveNativeTarget, type NativeTargetDeps } from './native-target';

export type PiNativeTargetDeps = NativeTargetDeps;

/** Preserve Pi's public errors while sharing the authoritative target resolver. */
export async function resolvePiNativeTarget(context: PiNativeLaunchContext, signal: AbortSignal, deps?: PiNativeTargetDeps): Promise<PiNativeTarget> {
  try { return await resolveNativeTarget(context, signal, deps); }
  catch (error) {
    if (error instanceof Error && /[Nn]ative agent/.test(error.message)) {
      error.message = error.message.replaceAll('Native agent', 'Native Pi').replaceAll('native agent', 'native Pi');
    }
    throw error;
  }
}
