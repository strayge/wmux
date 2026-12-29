import { useCallback, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from 'react';

type Kind = 'model' | 'effort';
type Picker<Context> = { kind: Kind; x: number; y: number; owner: HTMLElement; context: Context };

/** Session commands must wait for the current controls, never for a previous conversation's picker. */
export function useSessionPending(pending: boolean, onPending: (pending: boolean) => void) {
  useLayoutEffect(() => {
    onPending(pending);
    return () => onPending(false);
  }, [onPending, pending]);
}

/** Providers retain mutation guards and feedback; only the open catalog owns its load result. */
export function useNativePicker<Model, Context>(current: () => boolean, onError: (error: unknown) => void) {
  const [picker, setPicker] = useState<Picker<Context>>();
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(false);
  const loadId = useRef(0);
  const close = useCallback(() => { loadId.current++; setPicker(undefined); setLoading(false); }, []);
  const open = async (kind: Kind, owner: HTMLElement, context: Context, load?: () => Promise<Model[] | void>) => {
    const request = ++loadId.current;
    const rect = owner.getBoundingClientRect();
    setPicker({ kind, owner, context, x: rect.right - (kind === 'model' ? 360 : 240), y: rect.top - 4 });
    setModels([]); setLoading(!!load);
    if (!load) return;
    const active = () => request === loadId.current && current();
    try {
      const available = await load();
      if (active() && available) setModels(available);
    } catch (error) { if (active()) onError(error); }
    finally { if (active()) setLoading(false); }
  };
  const select = (action: () => void) => {
    if (!picker) return;
    close();
    if (picker.owner.isConnected) picker.owner.focus({ preventScroll: true });
    action();
  };
  return { picker, models, loading, open, close, select };
}

export function NativePickerButton({ kind, active, open, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  kind: Kind; active?: Kind; open: (kind: Kind, owner: HTMLElement) => void;
}) {
  return <button type="button" className={`native-agent__${kind}`} aria-haspopup={kind === 'model' ? 'dialog' : 'listbox'}
    aria-expanded={active === kind} onClick={event => open(kind, event.currentTarget)} {...props} />;
}
