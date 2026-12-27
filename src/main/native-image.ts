import { MAX_SCREENSHOTS, MAX_SCREENSHOT_BYTES, type NativeBlock } from '../shared/native-agent';

function invalid(): never { throw new Error('Invalid screenshot image'); }

function dimensions(width: number, height: number): void {
  if (!width || !height || width * height > 40_000_000) throw new Error('Invalid screenshot dimensions');
}

function jpeg(bytes: Buffer): void {
  let at = 2;
  while (at < bytes.length) {
    if (bytes[at++] !== 0xff) invalid();
    while (bytes[at] === 0xff) at++;
    if (at + 3 > bytes.length) invalid();
    const marker = bytes[at++], size = bytes.readUInt16BE(at), end = at + size;
    if (marker < 0xc0 || marker >= 0xd0 && marker <= 0xd9 || size < 2 || end > bytes.length) invalid();
    // SOF markers share a dimension header; DHT, JPG and DAC do not.
    if (marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 8 || !bytes[at + 7] || size !== 8 + 3 * bytes[at + 7]) invalid();
      dimensions(bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3));
      // Permit trailing metadata without interpreting entropy or progressive scan structure.
      if (bytes.indexOf(Buffer.from([0xff, 0xd9]), end) < 0) invalid();
      return;
    }
    if (marker === 0xda) invalid(); // A scan cannot establish the image's dimensions.
    at = end;
  }
  invalid();
}

function webp(bytes: Buffer): void {
  if (bytes.length < 20 || bytes.readUInt32LE(4) !== bytes.length - 8) invalid();
  const kind = bytes.toString('latin1', 12, 16), size = bytes.readUInt32LE(16);
  if (20 + size + (size & 1) > bytes.length) invalid();
  if (kind === 'VP8X') {
    if (size !== 10 || bytes[20] & 0xc1 || bytes.readUIntLE(21, 3)) invalid();
    dimensions(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
  } else if (kind === 'VP8L') {
    if (size < 5 || bytes[20] !== 0x2f) invalid();
    const bits = bytes.readUInt32LE(21);
    if (bits >>> 29) invalid();
    dimensions((bits & 0x3fff) + 1, (bits >>> 14 & 0x3fff) + 1);
  } else if (kind === 'VP8 ') {
    if (size < 10 || bytes[20] & 1 || bytes.toString('hex', 23, 26) !== '9d012a') invalid();
    dimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
  } else invalid();
}

/** Bounded header checks, not a decoder: compressed pixels and metadata stay opaque in main. */
export function nativeImageMime(bytes: Buffer): string {
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    if (bytes.length < 45 || bytes.toString('hex', 8, 16) !== '0000000d49484452'
      || bytes.toString('hex', bytes.length - 12) !== '0000000049454e44ae426082') throw new Error('Invalid screenshot PNG');
    dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) { jpeg(bytes); return 'image/jpeg'; }
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) {
    if (bytes.length < 14 || bytes[bytes.length - 1] !== 0x3b) invalid();
    dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
    return 'image/gif';
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') { webp(bytes); return 'image/webp'; }
  throw new Error('Unsupported screenshot image');
}

export interface NativeImageBudget { count: number; bytes: number }

/** History may contain unavailable URLs or paths; only bounded, verified inline pixels become previews. */
export function nativeHistoryImage(value: unknown, budget: NativeImageBudget): NativeBlock {
  const unavailable: NativeBlock = { type: 'image' };
  if (budget.count >= MAX_SCREENSHOTS) return unavailable;
  let mimeType: unknown, data: unknown;
  if (typeof value === 'string') {
    if (value.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4 + 64) return unavailable;
    const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) return unavailable;
    [, mimeType, data] = match;
  } else if (value && typeof value === 'object') {
    ({ mimeType, data } = value as Record<string, unknown>);
  }
  if (typeof mimeType !== 'string' || !/^image\/(png|jpeg|gif|webp)$/.test(mimeType)
    || typeof data !== 'string' || !data.length || data.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4
    || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return unavailable;
  try {
    const bytes = Buffer.from(data, 'base64');
    if (budget.bytes + bytes.length > MAX_SCREENSHOT_BYTES || bytes.toString('base64') !== data || nativeImageMime(bytes) !== mimeType) return unavailable;
    budget.count++; budget.bytes += bytes.length;
    return { type: 'image', mimeType, data };
  } catch { return unavailable; }
}

/** Keep provider prose/tool metadata intact, but never forward unvalidated image fields. */
function nativeHistoryContent(content: unknown): unknown {
  if (!Array.isArray(content) || !content.some(part => part?.type === 'image')) return content;
  const budget = { count: 0, bytes: 0 };
  return content.map(part => part?.type === 'image' ? nativeHistoryImage(part, budget) : part);
}

export function nativeHistoryRecord(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const content = nativeHistoryContent(record.content);
  return content === record.content ? value : { ...record, content };
}
