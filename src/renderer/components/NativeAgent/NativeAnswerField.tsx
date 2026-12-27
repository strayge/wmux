import { useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEventHandler } from 'react';
import type { Translator } from '../../i18n';
import { dropPoint, droppedParts } from './native-file-drop';

type Field = HTMLInputElement | HTMLTextAreaElement;
type Props = {
  t: Translator; 'aria-label': string; value: string; onValue: (text: string) => void; canDrop: () => boolean;
  multiline?: boolean; type?: 'text' | 'password'; maxLength?: number; placeholder?: string; title?: string;
  disabled?: boolean; hidden?: boolean; autoComplete?: string; spellCheck?: boolean; onKeyDown?: KeyboardEventHandler<Field>;
};

/** A drop edits only the owning answer draft. Submission and request identity stay with the provider. */
export default function NativeAnswerField({ t, onValue, canDrop, multiline, ...props }: Props) {
  const [error, setError] = useState<'markdown.error.noPath' | 'explorer.error.invalid_path' | number>();
  const caret = useRef<{ el: Field; offset: number } | undefined>(undefined);
  const editable = (el: Field) => props.type !== 'password' && !el.matches(':disabled') && canDrop();
  useLayoutEffect(() => {
    const next = caret.current;
    caret.current = undefined;
    if (!next || !next.el.isConnected || !editable(next.el)) return;
    next.el.focus({ preventScroll: true });
    next.el.setSelectionRange(next.offset, next.offset);
  });
  const change = (text: string) => { setError(undefined); onValue(text); };
  const drop = (e: DragEvent<Field>) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    const el = e.currentTarget;
    if (!editable(el)) return;
    const paths = Array.from(e.dataTransfer.files, file => window.wmux.shell.getPathForFile(file));
    if (paths.includes('')) return setError('markdown.error.noPath');
    // Single-line inputs strip line breaks, which would display a different path than we send.
    if (!multiline && paths.some(path => /[\r\n]/.test(path))) return setError('explorer.error.invalid_path');
    const point = dropPoint(el, e);
    const offset = point?.offsetNode === el ? point.offset : el.selectionEnd ?? el.value.length;
    const insert = droppedParts(paths, el.value, offset).join('');
    const length = el.value.length + insert.length;
    if (props.maxLength !== undefined && length > props.maxLength) return setError(length);
    caret.current = { el, offset: offset + insert.length };
    change(el.value.slice(0, offset) + insert + el.value.slice(offset));
  };
  const Tag = multiline ? 'textarea' : 'input';
  return <>
    <Tag {...props} onChange={e => change(e.currentTarget.value)} onDrop={drop} onDragOver={e => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = editable(e.currentTarget) ? 'copy' : 'none';
    }} />
    {!props.hidden && error !== undefined && <small role="alert">{typeof error === 'number'
      ? `${props['aria-label']}: ${error} / ${props.maxLength}` : t(error)}</small>}
  </>;
}
