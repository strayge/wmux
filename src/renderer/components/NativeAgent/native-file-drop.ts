import { MAX_SCREENSHOTS, MAX_SCREENSHOT_BYTES } from '../../../shared/native-agent';

/** A dropped file can lack an OS MIME association. Main validates the actual bytes. */
export function isImage(file: File) {
  if (!file.type || file.type === 'application/octet-stream') return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
  return /^image\/(png|jpeg|webp|gif)$/.test(file.type);
}

export function screenshotError(files: File[]) {
  if (files.some(file => !file.size || !isImage(file))) return 'native.screenshotInvalid';
  if (files.length > MAX_SCREENSHOTS || files.reduce((sum, file) => sum + file.size, 0) > MAX_SCREENSHOT_BYTES) return 'native.screenshotLimit';
}

/** Chromium maps the entire top padding to offset zero, even to the right of the text. */
export function dropPoint(el: HTMLElement, event: { clientX: number; clientY: number }) {
  const top = el.getBoundingClientRect().top + (parseFloat(getComputedStyle(el).paddingTop) || 0);
  return document.caretPositionFromPoint?.(event.clientX, Math.max(event.clientY, top + 1));
}

/** Keep path boundaries readable without changing the order of interleaved image chips. */
export function droppedParts(items: (string | File)[], text: string, offset: number) {
  return items.map((item, i) => {
    if (typeof item !== 'string') return item;
    // A root-level POSIX path would otherwise look like a slash command.
    const path = /[\s"]|^\/[^/]+$/.test(item) ? `"${item.replaceAll('"', '\\"')}"` : item;
    const left = i > 0 || /\S/.test(text.charAt(offset - 1));
    const right = i === items.length - 1 && /\S/.test(text.charAt(offset));
    return (left ? ' ' : '') + path + (right ? ' ' : '');
  });
}
