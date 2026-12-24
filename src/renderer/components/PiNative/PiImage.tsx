/** A native dialog provides focus containment and Escape without a custom modal framework. */
import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';

export default function PiImage({ src, visible }: { src: string; visible: boolean }) {
  const t = useT();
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
    <img src={src} alt={t('pi.image.output')} />
    <button ref={opener} onClick={() => setEnlarged(true)}>{t('pi.image.viewFullSize')}</button>
    {enlarged && visible && <dialog ref={dialog} className="pi-native__image-dialog" aria-label={t('pi.image.fullSize')}
      onCancel={e => { e.preventDefault(); dismiss(); }} onClose={() => setEnlarged(false)}>
      <button autoFocus onClick={dismiss}>{t('pi.image.close')}</button>
      <div className="pi-native__image-scroll"><img src={src} alt={t('pi.image.fullSize')} /></div>
    </dialog>}
  </>;
}
