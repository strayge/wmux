/** A native dialog provides focus containment and Escape without a custom modal framework. */
import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { IconClose } from '../SplitPane/icons';

export function ImageDialog({ src, label, close }: { src: string | File; label: string; close: () => void }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [canZoom, setCanZoom] = useState(false);
  useLayoutEffect(() => {
    const el = dialog.current!;
    const url = typeof src === 'string' ? src : URL.createObjectURL(src);
    const img = image.current!;
    img.src = url;
    el.showModal();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      setCanZoom(img.naturalWidth > img.clientWidth || img.naturalHeight > img.clientHeight);
    });
    observer?.observe(img);
    return () => {
      observer?.disconnect();
      if (el.open) el.close();
      if (typeof src !== 'string') URL.revokeObjectURL(url);
    };
  }, [src]);
  return <dialog ref={dialog} className="pi-native__image-dialog" aria-label={label}
    onClick={e => { if (e.target === e.currentTarget) close(); }}
    onCancel={e => { e.preventDefault(); close(); }} onClose={e => { if (!e.currentTarget.open) close(); }}>
    <button type="button" className="pi-native__image-close" autoFocus aria-label={t('pi.image.close')} onClick={close}><IconClose /></button>
    <div className="pi-native__image-scroll">
      <button type="button" className="pi-native__image-zoom" aria-label={t('pi.image.viewFullSize')} aria-pressed={zoomed} disabled={!zoomed && !canZoom} onClick={() => setZoomed(!zoomed)}>
        <img ref={image} alt={label} />
      </button>
    </div>
  </dialog>;
}

export default function PiImage({ src, visible }: { src: string; visible: boolean }) {
  const t = useT();
  const [enlarged, setEnlarged] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (!visible) setEnlarged(false); }, [visible]);
  return <>
    <button ref={opener} type="button" className="pi-native__image-preview" aria-haspopup="dialog" aria-label={t('pi.image.viewFullSize')} onClick={() => setEnlarged(true)}>
      <img src={src} loading="lazy" alt={t('pi.image.output')} />
    </button>
    {enlarged && visible && <ImageDialog src={src} label={t('pi.image.fullSize')} close={() => {
      setEnlarged(false);
      opener.current?.focus({ preventScroll: true });
    }} />}
  </>;
}
