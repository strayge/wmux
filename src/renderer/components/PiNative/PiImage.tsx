/** A native dialog provides focus containment and Escape without a custom modal framework. */
import { useLayoutEffect, useRef, useState } from 'react';

export default function PiImage({ src, visible }: { src: string; visible: boolean }) {
  const [enlarged, setEnlarged] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    dialog.current?.close();
    setEnlarged(false);
    if (visible) opener.current?.focus();
  };

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el || !enlarged || !visible) {
      if (!visible) setEnlarged(false);
      return;
    }
    el.showModal();
    return () => { if (el.open) el.close(); };
  }, [enlarged, visible]);

  return <>
    <img src={src} alt="Tool output" />
    <button ref={opener} onClick={() => setEnlarged(true)}>View full-size image</button>
    {enlarged && visible && <dialog ref={dialog} className="pi-native__image-dialog" aria-label="Full-size tool output"
      onCancel={e => { e.preventDefault(); dismiss(); }} onClose={() => setEnlarged(false)}>
      <button autoFocus onClick={dismiss}>Close image</button>
      <div className="pi-native__image-scroll"><img src={src} alt="Full-size tool output" /></div>
    </dialog>}
  </>;
}
