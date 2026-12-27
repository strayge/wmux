import { useCallback, useLayoutEffect, useRef, useState, type ClipboardEvent, type RefObject } from 'react';
import { MAX_SCREENSHOTS, MAX_SCREENSHOT_BYTES, type NativeCommand } from '../../../shared/native-agent';
import { useT } from '../../i18n';
import type { PiPresentation } from '../../utils/pi-native-presentation';
import { ImageDialog } from './NativeImage';
import { useNativeCommands } from './NativeCommands';
import { dropPoint, droppedParts } from './native-file-drop';

type Screenshots = NonNullable<PiPresentation['screenshots']>;
type Editor = HTMLTextAreaElement | HTMLDivElement;

/** A dropped file can lack an OS MIME association. Main validates the actual bytes. */
function isImage(file: File) {
  if (!file.type || file.type === 'application/octet-stream') return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
  return /^image\/(png|jpeg|webp|gif)$/.test(file.type);
}

export function promptImages(screenshots: Screenshots): Promise<Uint8Array[]> {
  return Promise.all(screenshots.map(async ({ file }) => new Uint8Array(await file.arrayBuffer())));
}

/** Both providers receive one text block followed by the images in chip order. */
export function promptText(draft: string, screenshots: Screenshots): string {
  if (!screenshots.length || !draft.trim()) return draft;
  let text = '', start = 0;
  for (const [i, { offset }] of screenshots.entries()) {
    text += draft.slice(start, offset);
    if (/\S$/.test(text)) text += ' ';
    text += `[Image #${i + 1}]`;
    if (/\S/.test(draft.charAt(offset))) text += ' ';
    start = offset;
  }
  return text + draft.slice(start);
}

/** Only nodes created here represent files. Neither pasted text nor clipboard HTML can name one. */
const chipFiles = new WeakMap<Node, File>();
function chip(file: File) {
  const node = document.createElement('span');
  node.className = 'native-screenshot';
  node.contentEditable = 'false';
  const open = document.createElement('button');
  open.type = 'button';
  open.setAttribute('aria-haspopup', 'dialog');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '×';
  node.append(open, remove);
  chipFiles.set(node, file);
  return node;
}

/** Chromium can wrap pasted lines in divs even in plaintext-only mode. Walk the
 * same structure for offsets, clipboard prose and send order, skipping chip UI. */
function prose(root: Node, screenshots?: Screenshots) {
  let text = '';
  const visit = (parent: Node) => {
    let previous: Node | undefined;
    for (const node of parent.childNodes) {
      if (node instanceof Text && !node.data) continue;
      if (previous && (previous instanceof HTMLDivElement || node instanceof HTMLDivElement)) text += '\n';
      previous = node;
      if (node instanceof Text) {
        // Shift+Enter at the end adds a second newline to host the caret.
        if (node.data === '\n' && !node.nextSibling && text.endsWith('\n')) continue;
        text += node.data;
      } else if (node instanceof HTMLBRElement) {
        if (node.nextSibling) text += '\n';
      } else if (node instanceof HTMLElement && node.classList.contains('native-screenshot')) {
        const file = chipFiles.get(node);
        if (file) screenshots?.push({ file, offset: text.length });
      } else visit(node);
    }
  };
  visit(root);
  return text;
}
function placeCaret(node: ChildNode, after: boolean) {
  const parent = node.parentNode!;
  const index = [...parent.childNodes].indexOf(node);
  getSelection()?.collapse(parent, after ? index + 1 : index);
}
function caretOffset(el: HTMLDivElement, point?: Range) {
  const selection = getSelection();
  const before = document.createRange();
  before.selectNodeContents(el);
  if (point) before.setEnd(point.startContainer, point.startOffset);
  else if (selection?.focusNode && el.contains(selection.focusNode)) before.setEnd(selection.focusNode, selection.focusOffset);
  return prose(before.cloneContents()).length;
}
/** Replacing the leading token must not steal a selection or an edit in its middle. */
function commandCaretAtEnd(el: Editor) {
  if (el instanceof HTMLTextAreaElement) return el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
  const selection = getSelection();
  return !!selection?.isCollapsed && !!selection.focusNode && el.contains(selection.focusNode)
    && caretOffset(el) === prose(el).length;
}
function copyText(event: ClipboardEvent<HTMLDivElement>) {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (![...event.currentTarget.querySelectorAll('.native-screenshot')].some(node => range.intersectsNode(node))) return;
  // Cutting an in-memory attachment to the system clipboard would silently lose it.
  event.preventDefault();
  if (event.type === 'copy') event.clipboardData.setData('text/plain', prose(range.cloneContents()));
}

export default function NativeComposer({ presentation, editor, label, active, focused, refresh, send, history, commands, commandContext, localCommands, textOnly = false, placeholder }: {
  presentation: PiPresentation; editor: RefObject<Editor | null>; label: string;
  active: boolean; focused?: boolean; refresh: () => void; send: () => void;
  history?: () => string[]; commands?: () => Promise<NativeCommand[]>; commandContext?: string; localCommands?: NativeCommand[]; textOnly?: boolean; placeholder?: string;
}) {
  const t = useT();
  const composing = useRef(false);
  const rendered = useRef<Screenshots | undefined>(undefined);
  const focusAfter = useRef<File | number | undefined>(undefined);
  const setEditor = useCallback((el: Editor | null) => {
    const previous = editor.current;
    if (!el) composing.current = false; // A replaced editor may never receive compositionend.
    if (!el && previous instanceof HTMLTextAreaElement && previous === document.activeElement) {
      presentation.editorSelection = { start: previous.selectionStart, end: previous.selectionEnd, top: previous.scrollTop };
      presentation.editorFocused = true;
    }
    if (!el && previous instanceof HTMLDivElement && previous.contains(document.activeElement)) {
      focusAfter.current ??= caretOffset(previous);
    }
    editor.current = el;
  }, [editor, presentation]);
  const [preview, setPreview] = useState<File>();
  const { draft, screenshots } = presentation;
  useLayoutEffect(() => {
    const el = editor.current;
    if (!active || !presentation.editorFocused || !(el instanceof HTMLTextAreaElement)) return;
    const selection = presentation.editorSelection;
    // A delayed discard can remount Main after the user has started typing elsewhere.
    if (focused && document.activeElement === document.body) el.focus({ preventScroll: true });
    if (selection) { el.setSelectionRange(selection.start, selection.end); el.scrollTop = selection.top; }
  }, [active, focused, presentation, editor]);
  const changed = () => {
    // Browsing back to empty isn't an edit, but a follow-up may have been queued or erased.
    presentation.recall = undefined;
    if (presentation.commandPending) presentation.commandPending.draftEdited = true;
    refresh();
  };
  const browsing = presentation.recall;
  const recall = browsing && !screenshots && draft === browsing.items[browsing.index] ? browsing : undefined;
  useLayoutEffect(() => {
    if (!recall && presentation.recall === browsing) presentation.recall = undefined;
  }, [presentation, recall, browsing]);
  const [commandFocus, setCommandFocus] = useState(false);
  const [commandCaret, setCommandCaret] = useState(false);
  const commandMenu = useNativeCommands({
    draft, commands, context: commandContext, local: localCommands,
    enabled: active && commandFocus && commandCaret && !screenshots?.length && !recall,
    insert: text => {
      presentation.draft = text;
      const el = editor.current;
      if (el instanceof HTMLTextAreaElement) {
        el.value = text;
        el.focus();
        el.setSelectionRange(text.length, text.length);
      } else if (el) {
        el.textContent = text;
        el.focus();
        getSelection()?.collapse(el, el.childNodes.length);
      }
      changed();
    },
  });
  const previewIndex = screenshots?.findIndex(s => s.file === preview) ?? -1;
  const name = (i: number) => t('native.screenshot').replace('{n}', String(i + 1));

  // Chromium owns selection, composition and ordinary edits. Rebuild only on mount or
  // an external draft change, never while typing or streaming an agent response.
  useLayoutEffect(() => {
    if (!active || previewIndex < 0) setPreview(undefined);
    const el = editor.current!;
    const focus = focusAfter.current;
    focusAfter.current = undefined;
    if (el instanceof HTMLTextAreaElement) {
      rendered.current = undefined;
      if (active && typeof focus === 'number') {
        el.focus();
        el.setSelectionRange(focus, focus);
      }
      return;
    }
    if (!screenshots) return;
    if (rendered.current !== screenshots) {
      if (active && typeof focus === 'number') el.focus();
      const caret = active && el === document.activeElement
        ? Math.min(typeof focus === 'number' ? focus : caretOffset(el), draft.length) : undefined;
      const nodes: Node[] = [];
      let start = 0;
      for (const { file, offset } of screenshots) {
        nodes.push(document.createTextNode(draft.slice(start, offset)), chip(file));
        start = offset;
      }
      nodes.push(document.createTextNode(draft.slice(start)));
      el.replaceChildren(...nodes);
      if (caret !== undefined) {
        const index = screenshots.filter(s => s.offset <= caret).length;
        getSelection()?.collapse(nodes[index * 2], caret - (screenshots[index - 1]?.offset ?? 0));
      }
      rendered.current = screenshots;
    }
    el.querySelectorAll<HTMLElement>('.native-screenshot').forEach((node, i) => {
      const [open, remove] = node.querySelectorAll('button');
      const text = `Image #${i + 1}`;
      if (open.textContent !== text) open.textContent = text;
      open.ariaLabel = name(i);
      open.title = t('pi.image.viewFullSize');
      remove.title = remove.ariaLabel = t('native.removeScreenshot').replace('{n}', String(i + 1));
      node.dataset.index = String(i);
      if (focus === chipFiles.get(node)) {
        el.focus();
        placeCaret(node, true);
        node.scrollIntoView({ block: 'nearest' });
      }
    });
  }, [active, draft, screenshots, previewIndex, t, editor]);

  const readEditor = (el: HTMLDivElement) => {
    const next: Screenshots = [];
    const text = prose(el, next);
    // Replacing the last chip during IME input must not unmount the composing element.
    presentation.draft = text;
    presentation.screenshots = next.length || composing.current ? next : undefined;
    // Chromium joins editable blocks by copying the later line as text, losing its files.
    rendered.current = !composing.current && el.querySelector('div') ? undefined : presentation.screenshots;
    changed();
  };

  const attach = (el: Editor, incoming: File[], drop?: React.DragEvent<Editor>) => {
    if (!active || !incoming.length) return;
    if (textOnly) { presentation.promptNotice = { key: 'native.btw.textOnly' }; refresh(); return; }
    // Only an explicit drop may put local paths into the prompt, never a clipboard paste.
    const items = incoming.map(file => {
      if (!drop) return file;
      const path = window.wmux.shell.getPathForFile(file);
      return !path && isImage(file) ? file : path;
    });
    const images = items.filter(item => typeof item !== 'string');
    const selection = getSelection();
    // A live document range can also move the textarea's selection in Chromium.
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : document.createRange();
    if (!el.contains(range.commonAncestorContainer)) { range.selectNodeContents(el); range.collapse(false); }
    // A file drop inserts at a point; unlike paste it must never erase a selection.
    const point = drop && dropPoint(el, drop);
    if (drop && el instanceof HTMLDivElement) {
      range.collapse(false);
      if (point && el.contains(point.offsetNode)) {
        const node = point.offsetNode;
        const chip = (node instanceof Element ? node : node.parentElement)?.closest('.native-screenshot');
        if (chip) range.setStartAfter(chip);
        else range.setStart(node, point.offset);
        range.collapse(true);
      }
    }
    const chips = el.querySelectorAll('.native-screenshot');
    const kept = (presentation.screenshots ?? []).filter((_, i) => range.collapsed || !chips[i] || !range.intersectsNode(chips[i]));
    const files = [...kept.map(s => s.file), ...images];
    if (items.includes('')) {
      presentation.promptNotice = { key: 'markdown.error.noPath' };
    } else if (images.some(file => !file.size || !isImage(file))) {
      presentation.promptNotice = { key: 'native.screenshotInvalid' };
    } else if (files.length > MAX_SCREENSHOTS || files.reduce((sum, file) => sum + file.size, 0) > MAX_SCREENSHOT_BYTES) {
      presentation.promptNotice = { key: 'native.screenshotLimit' };
    } else {
      presentation.promptNotice = '';
      const offset = el instanceof HTMLTextAreaElement
        ? (drop ? (point?.offsetNode === el ? point.offset : el.selectionEnd) : el.selectionStart)
        : images.length === items.length ? 0 : caretOffset(el, range);
      const parts = droppedParts(items, draft, offset);
      const last = parts.at(-1)!;
      if (el instanceof HTMLTextAreaElement) {
        let text = el.value.slice(0, offset);
        const inserted: Screenshots = [];
        for (const part of parts) {
          if (typeof part === 'string') text += part;
          else inserted.push({ file: part, offset: text.length });
        }
        presentation.draft = text + el.value.slice(drop ? offset : el.selectionEnd);
        presentation.screenshots = inserted.length ? inserted : undefined;
        focusAfter.current = typeof last === 'string' ? text.length : last;
        changed();
        return;
      } else {
        const fragment = document.createDocumentFragment();
        fragment.append(...parts.map(part => typeof part === 'string' ? part : chip(part)));
        const end = fragment.lastChild!;
        range.deleteContents();
        range.insertNode(fragment);
        if (typeof last === 'string') {
          el.focus();
          placeCaret(end, true);
        } else focusAfter.current = last;
        readEditor(el);
        return;
      }
    }
    refresh();
  };

  const common = {
    'aria-label': label, title: t('pi.sendHint'), placeholder, ...commandMenu.aria,
    onFocus: (e: React.FocusEvent<Editor>) => {
      presentation.editorFocused = true;
      setCommandFocus(!composing.current);
      setCommandCaret(commandCaretAtEnd(e.currentTarget));
    },
    onBlur: (e: React.FocusEvent<Editor>) => {
      const el = e.currentTarget;
      if (el instanceof HTMLTextAreaElement) presentation.editorSelection = { start: el.selectionStart, end: el.selectionEnd, top: el.scrollTop };
      presentation.editorFocused = false; setCommandFocus(false);
    },
    onSelect: (e: React.SyntheticEvent<Editor>) => {
      setCommandCaret(commandCaretAtEnd(e.currentTarget));
      const el = e.currentTarget;
      if (el instanceof HTMLTextAreaElement) presentation.editorSelection = { start: el.selectionStart, end: el.selectionEnd, top: el.scrollTop };
    },
    onPaste: (e: ClipboardEvent<Editor>) => {
      // A copied spreadsheet range can include a bitmap alongside the actual cells.
      if (!e.clipboardData.files.length || e.clipboardData.getData('text/plain')) return;
      e.preventDefault();
      attach(e.currentTarget, Array.from(e.clipboardData.files));
    },
    onDragOver: (e: React.DragEvent<Editor>) => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = active ? 'copy' : 'none';
    },
    onDrop: (e: React.DragEvent<Editor>) => {
      if (!e.dataTransfer.files.length && e.currentTarget instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      attach(e.currentTarget, Array.from(e.dataTransfer.files), e);
    },
    onCompositionStart: () => { composing.current = true; setCommandFocus(false); },
    onCompositionEnd: (e: React.CompositionEvent<Editor>) => {
      composing.current = false;
      setCommandFocus(e.currentTarget === document.activeElement);
      setCommandCaret(commandCaretAtEnd(e.currentTarget));
      if (e.currentTarget instanceof HTMLDivElement) readEditor(e.currentTarget);
    },
    onKeyDown: (e: React.KeyboardEvent<Editor>) => {
      if (composing.current && e.key === 'Escape') e.stopPropagation();
      if (e.target !== e.currentTarget || composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (active && history && !screenshots && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
          && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && commandCaretAtEnd(e.currentTarget)
          && (recall || !draft && e.key === 'ArrowUp')) {
        // Freeze the sequence while browsing so a newly arrived turn cannot move the cursor.
        const items = recall?.items ?? history().slice();
        if (!items.length) return;
        e.preventDefault(); e.stopPropagation();
        const index = Math.max(0, (recall?.index ?? items.length) + (e.key === 'ArrowUp' ? -1 : 1));
        presentation.recall = index < items.length ? { items, index } : undefined;
        presentation.draft = items[index] ?? '';
        refresh();
        return;
      }
      if (commands && !screenshots?.length && (e.key === 'Escape' || commandCaretAtEnd(e.currentTarget)) && commandMenu.onKeyDown(e)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault(); send();
      }
    },
  };
  if (!screenshots) return <><textarea {...common} ref={setEditor} value={draft}
    onChange={e => { presentation.draft = e.target.value; changed(); }} />{commandMenu.popup}</>;
  return <>
    <div {...common} ref={setEditor} role="textbox" aria-multiline="true" contentEditable="plaintext-only"
      onInput={e => readEditor(e.currentTarget)} onCopy={copyText} onCut={copyText}
      onMouseDown={e => { if ((e.target as Element).closest('button')) e.preventDefault(); }}
      onClick={e => {
        const button = (e.target as Element).closest('button');
        const node = button?.parentElement;
        const file = node && chipFiles.get(node);
        if (!node || !file) return;
        const el = e.currentTarget;
        el.focus();
        if (button === node.firstChild) setPreview(file);
        else {
          placeCaret(node, false);
          node.remove();
          readEditor(el);
        }
      }} />
    {commandMenu.popup}
    {active && preview && previewIndex >= 0 && <ImageDialog src={preview} label={name(previewIndex)} close={() => setPreview(undefined)} />}
  </>;
}
