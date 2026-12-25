/** Subscribe before reading the projection; reattach on gaps without launching a runtime. */
import type { NativeBatch, NativeSnapshot } from '../../../shared/native-agent';

export function attachNative<S extends NativeSnapshot<unknown>, B extends NativeBatch<unknown>>(
  bridge: { attach(id: string): Promise<S | undefined>; onEvents(callback: (batch: B) => void): () => void },
  id: string, publish: (snapshot: S) => void, failure: (error: unknown) => void,
  apply: (snapshot: S, batch: B) => S,
): () => void {
  let alive = true;
  let snapshot: S | undefined;
  let pending: B[] = [];
  let attaching = false;
  const retired = new Set<string>();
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
      if (next.surfaceId !== id) throw Error('Native agent attachment surface mismatch');
      if (retired.has(next.generation)) return;
      if (!snapshot || next.generation !== snapshot.generation || next.seq >= snapshot.seq) {
        if (snapshot && next.generation !== snapshot.generation) retired.add(snapshot.generation);
        snapshot = next;
      }
      const batches = pending;
      pending = [];
      for (let i = 0; i < batches.length; i++) {
        if (retired.has(batches[i].generation)) continue;
        if (batches[i].generation !== snapshot.generation) {
          if (!rechecking) pending.push(batches[i]);
          continue;
        }
        try { snapshot = apply(snapshot, batches[i]); }
        catch { pending.push(...batches.slice(i)); break; }
      }
      publish(snapshot);
    } catch (error) { if (alive) failure(error); }
    finally { attaching = false; }
    if (alive && pending.length && !rechecking) void attach(true);
  };
  const unsubscribe = bridge.onEvents(batch => {
    if (!alive || batch.surfaceId !== id || retired.has(batch.generation)) return;
    if (attaching || !snapshot || pending.length || batch.generation !== snapshot.generation) {
      pending.push(batch); void attach(); return;
    }
    try { snapshot = apply(snapshot, batch); publish(snapshot); }
    catch { pending.push(batch); void attach(); }
  });
  void attach();
  return () => { alive = false; pending = []; unsubscribe(); };
}
