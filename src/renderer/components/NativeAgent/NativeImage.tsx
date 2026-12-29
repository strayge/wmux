import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import NativePreviewDialog from './NativePreviewDialog';

export function ImageDialog({ src, label, close }: { src: string | File; label: string; close: () => void }) {
  const t = useT();
  const image = useRef<HTMLImageElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [canZoom, setCanZoom] = useState(false);
  useLayoutEffect(() => {
    const url = typeof src === 'string' ? src : URL.createObjectURL(src);
    const img = image.current!;
    img.src = url;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      setCanZoom(img.naturalWidth > img.clientWidth || img.naturalHeight > img.clientHeight);
    });
    observer?.observe(img);
    return () => {
      observer?.disconnect();
      if (typeof src !== 'string') URL.revokeObjectURL(url);
    };
  }, [src]);
  return <NativePreviewDialog kind="image" label={label} close={close}>
    <div className="native-agent__image-scroll">
      <button type="button" className="native-agent__image-zoom" aria-label={t('pi.image.viewFullSize')} aria-pressed={zoomed} disabled={!zoomed && !canZoom} onClick={() => setZoomed(!zoomed)}>
        <img ref={image} alt={label} />
      </button>
    </div>
  </NativePreviewDialog>;
}

export type ChildImageLoader = (id: string, signal: AbortSignal) => Promise<string>;

type ImageProps = { visible: boolean } & ({ src: string; imageId?: never; load?: never } | { src?: never; imageId: string; load: ChildImageLoader });

export default function NativeImage({ src, visible, imageId, load }: ImageProps) {
  const t = useT();
  const [enlarged, setEnlarged] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  const [loaded, setLoaded] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => { setInvalid(false); }, [src, imageId, loaded]);
  useLayoutEffect(() => { if (!visible) setEnlarged(false); }, [visible]);
  useLayoutEffect(() => {
    if (!load || !visible) return;
    const el = opener.current!;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      // Preserve the row's footprint when evicting offscreen pixels, including above the scroll anchor.
      if (!entry.isIntersecting) el.style.height = `${el.getBoundingClientRect().height}px`;
      setNear(entry.isIntersecting);
    }, { root: el.closest('.native-agent__log'), rootMargin: '100px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [load, visible]);
  const wanted = visible && (near || enlarged);
  useEffect(() => {
    if (!load || !wanted) { setLoaded(undefined); return; }
    const controller = new AbortController();
    void load(imageId, controller.signal).then(url => {
      if (!controller.signal.aborted) setLoaded(url);
    }, () => { if (!controller.signal.aborted) setLoaded(''); });
    return () => controller.abort();
  }, [imageId, load, wanted, retry]);
  const url = invalid ? undefined : src ?? loaded;
  const failed = loaded === '' || invalid && !!load;
  const unavailable = invalid && !load;
  return <>
    <button ref={opener} type="button" className="native-agent__image-preview" aria-haspopup="dialog" data-deferred={!!load || undefined}
      aria-label={t(unavailable ? 'pi.unsupportedImage' : failed ? 'pi.retry' : 'pi.image.viewFullSize')} disabled={!url && !failed}
      onClick={() => { if (url) setEnlarged(true); else { setLoaded(undefined); setRetry(n => n + 1); } }}>
      {url ? <img src={url} loading="lazy" alt={t('pi.image.output')} onError={() => { setInvalid(true); setEnlarged(false); }} onLoad={load ? () => { if (opener.current) opener.current.style.height = ''; } : undefined} />
        : t(unavailable ? 'pi.unsupportedImage' : failed ? 'pi.retry' : 'pi.loading')}
    </button>
    {url && enlarged && visible && <ImageDialog src={url} label={t('pi.image.fullSize')} close={() => {
      setEnlarged(false);
      opener.current?.focus({ preventScroll: true });
    }} />}
  </>;
}
