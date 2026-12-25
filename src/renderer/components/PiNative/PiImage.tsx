/** A native dialog provides focus containment and Escape without a custom modal framework. */
import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';

export function ImageDialog({ src, label, close }: { src: string | File; label: string; close: () => void }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    const url = typeof src === 'string' ? src : URL.createObjectURL(src);
    image.current!.src = url;
    el.showModal();
    return () => {
      if (el.open) el.close();
      if (typeof src !== 'string') URL.revokeObjectURL(url);
    };
  }, [src]);
  return <dialog ref={dialog} className="pi-native__image-dialog" aria-label={label}
    onCancel={e => { e.preventDefault(); close(); }} onClose={e => { if (!e.currentTarget.open) close(); }}>
    <button autoFocus onClick={close}>{t('pi.image.close')}</button>
    <div className="pi-native__image-scroll"><img ref={image} alt={label} /></div>
  </dialog>;
}

export default function PiImage({ src, visible }: { src: string; visible: boolean }) {
  const t = useT();
  const [enlarged, setEnlarged] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (!visible) setEnlarged(false); }, [visible]);
  return <>
    <img src={src} alt={t('pi.image.output')} />
    <button ref={opener} onClick={() => setEnlarged(true)}>{t('pi.image.viewFullSize')}</button>
    {enlarged && visible && <ImageDialog src={src} label={t('pi.image.fullSize')} close={() => {
      setEnlarged(false);
      opener.current?.focus();
    }} />}
  </>;
}
