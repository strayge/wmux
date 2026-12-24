/** Subscribe first and replay uncovered events, including those received during attach. */
import { applyPiNativeBatch, type PiNativeBatch, type PiNativeBridge, type PiNativeSnapshot } from '../../../shared/pi-native-state';

export function attachPi(bridge: PiNativeBridge, id: string, publish: (s: PiNativeSnapshot) => void, failure: (e: unknown) => void): () => void {
  let alive = true;
  let snapshot: PiNativeSnapshot | undefined;
  let pending: PiNativeBatch[] = [];
  let attaching = false;
  const attach = async (rechecking = false): Promise<void> => {
    if (attaching || !alive) return;
    attaching = true;
    try {
      const next = await bridge.attach(id);
      if (!alive) return;
      if (!next) {
        if (pending.length && !rechecking) queueMicrotask(() => void attach(true));
        return;
      }
      if (!snapshot || next.generation !== snapshot.generation || next.seq >= snapshot.seq) snapshot = next;
      const batches = pending;
      pending = [];
      for (let i = 0; i < batches.length; i++) {
        if (batches[i].generation !== snapshot.generation) {
          if (!rechecking) pending.push(batches[i]);
          continue;
        }
        try { snapshot = applyPiNativeBatch(snapshot, batches[i]); }
        catch { pending.push(...batches.slice(i)); break; }
      }
      publish(snapshot);
    } catch (e) { if (alive) failure(e); }
    finally { attaching = false; }
    if (alive && pending.length && !rechecking) void attach(true);
  };
  const unsubscribe = bridge.onEvents(batch => {
    if (!alive || batch.surfaceId !== id) return;
    if (attaching || !snapshot || pending.length || batch.generation !== snapshot.generation) {
      pending.push(batch); void attach(); return;
    }
    try { snapshot = applyPiNativeBatch(snapshot, batch); publish(snapshot); }
    catch { pending.push(batch); void attach(); }
  });
  void attach();
  return () => { alive = false; pending = []; unsubscribe(); };
}
