import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { IconClose } from '../SplitPane/icons';

/** Native light dismissal distinguishes a backdrop click from dragging a text selection outside. */
export default function NativePreviewDialog({ kind, label, close, children }: {
  kind: 'file' | 'image'; label: string; close: () => void; children: ReactNode;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => { if (el.open) el.close(); };
  }, []);
  const button = <button type="button" className="native-agent__preview-close" autoFocus
    aria-label={t(kind === 'image' ? 'pi.image.close' : 'titlebar.close')} onClick={close}><IconClose /></button>;
  return <dialog ref={dialog} data-browser-cover closedby="any" aria-label={label}
    className={kind === 'image' ? 'native-agent__image-dialog' : 'native-agent__file'}
    onCancel={e => { e.preventDefault(); close(); }} onClose={e => { if (!e.currentTarget.open) close(); }}>
    {kind === 'image' ? button : <header>{label}{button}</header>}
    {children}
  </dialog>;
}
