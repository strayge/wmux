import type { SurfaceType } from './types';

export type NativeAgent = 'pi' | 'codex';
export function isNativeAgent(type: SurfaceType | undefined): type is NativeAgent {
  return type === 'pi' || type === 'codex';
}

export type NativeTarget = { host: 'darwin'; cwd: string } | { host: 'windows'; cwd: string } | { host: 'wsl'; distro: string; cwd: string; user?: string };
export function sameNativeTarget(before: NativeTarget | undefined, after: NativeTarget | undefined): boolean {
  if (!before || !after) return before === after;
  return before.host === after.host && before.cwd === after.cwd
    && (before.host !== 'wsl' || after.host === 'wsl' && before.distro === after.distro && before.user === after.user);
}

/** Effective shell/cwd captured at explicit open; origin is evidence, never a target override. */
export interface NativeLaunchContext { host: 'context'; shell?: string; cwd?: string; originSurfaceId?: string }
export type NativeStart = NativeTarget | NativeLaunchContext;
export type NativePhase = 'starting' | 'live' | 'stopping' | 'failed' | 'stopped';
export interface NativeSnapshot<P> {
  surfaceId: string; generation: string; seq: number; target?: NativeTarget;
  phase: NativePhase; projection: P; error?: string;
}
export interface NativeBatch<E> { surfaceId: string; generation: string; events: { seq: number; event: E }[] }
export interface NativeSubscription<S, B> {
  attach(id: string): Promise<S | undefined>;
  onEvents(callback: (batch: B) => void): () => void;
  stop(id: string): Promise<void>;
}

/** Display data only. Neither provider's wire messages can authorize actions in the other. */
export type NativeBlock = { [key: string]: unknown; type: string };
export interface NativeMessage { role: string; content: string | NativeBlock[]; timestamp?: number; toolCallId?: string; [key: string]: unknown }
export interface NativeEntry { id: string; message: NativeMessage; complete: boolean }
