// Native file links are explicit, read-only actions under the live conversation's
// exact launch folder. They never create editor grants or execute a file. The
// jail shares Explorer's accepted segment-swap race (see explorer-fs.ts).
import * as fs from 'fs';
import * as path from 'path';
import type { ExplorerErrorCode } from '../shared/types';
import { sameNativeTarget, type NativeAgent, type NativeContext, type NativeFileLinkAction, type NativeFileLinkResult, type NativeSnapshot, type NativeTarget } from '../shared/native-agent';
import { isWslDistroName } from '../shared/wsl-distro';
import { canonical } from './file-grants';
import { resolveInRoot, validateRelPath } from './explorer-fs';
import { readCodeFile } from './code-file';
import { IMAGE_TYPES, MAX_IMAGE_BYTES, sniffImageType } from './markdown-image';

interface FileLinkDeps {
  /** Must check desktop sender, app lock and exact host ownership on every call. */
  snapshot(): Pick<NativeSnapshot<{ conversation?: string; threadId?: string }>, 'generation' | 'phase' | 'target' | 'projection'> | undefined;
  reveal(abs: string): void;
  openFolder(abs: string): Promise<void>;
}
const failure = (code: ExplorerErrorCode): NativeFileLinkResult => ({ kind: 'error', code });

/** Only a main-owned WSL target can authorize the local WSL share namespace. */
export function nativeFileLinkRoot(target: NativeTarget, platform: NodeJS.Platform = process.platform): string | null {
  if (!target.cwd || /[\0\r\n]/.test(target.cwd)) return null;
  if (target.host === 'wsl') {
    if (platform !== 'win32' || !isWslDistroName(target.distro) || !target.cwd.startsWith('/')
      || target.cwd.startsWith('//') || target.cwd.includes('\\') || path.posix.normalize(target.cwd) !== target.cwd) return null;
    const drive = /^\/mnt\/([a-zA-Z])(\/.*)?$/.exec(target.cwd);
    return drive ? `${drive[1].toUpperCase()}:${(drive[2] ?? '/').replace(/\//g, '\\')}`
      : `\\\\wsl.localhost\\${target.distro}${target.cwd.replace(/\//g, '\\')}`;
  }
  if (/^[\\/]{2}/.test(target.cwd)) return null;
  if (target.host === 'windows') return platform === 'win32' && /^[a-z]:[\\/]/i.test(target.cwd) ? target.cwd : null;
  return platform !== 'win32' && path.posix.isAbsolute(target.cwd) ? target.cwd : null;
}

/** A bounded raster read avoids URL decoding names and never permits SVG data. */
function readRaster(abs: string): NativeFileLinkResult | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(abs, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return failure('invalid_path');
    if (stat.size > MAX_IMAGE_BYTES) return null;
    const buf = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buf.length) {
      const count = fs.readSync(fd, buf, read, buf.length - read, read);
      if (!count) break;
      read += count;
    }
    const bytes = buf.subarray(0, read);
    const mime = sniffImageType(bytes);
    if (!mime || mime === 'image/svg+xml') return null;
    return { kind: 'image', src: `data:${mime};base64,${bytes.toString('base64')}` };
  } catch { return failure('read_failed'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Rechecking identity after disk awaits prevents stale conversations from reading or revealing. */
export async function nativeFileLink(
  provider: NativeAgent,
  context: NativeContext,
  relPath: string,
  action: NativeFileLinkAction,
  deps: FileLinkDeps,
): Promise<NativeFileLinkResult> {
  if (provider !== 'pi' && provider !== 'codex') return failure('invalid_path');
  if (action === 'open-root') {
    if (relPath !== '') return failure('invalid_path');
  } else if ((action !== 'open' && action !== 'reveal') || typeof relPath !== 'string' || !relPath || relPath.length > 4096
    || relPath.includes('\\') || [...relPath].some(char => char.charCodeAt(0) < 32)
    || relPath.split('/').some(part => !part || part === '.' || part === '..') || validateRelPath(relPath)) return failure('invalid_path');
  if (!context || typeof context.generation !== 'string' || !context.generation
    || typeof context.conversation !== 'string' || !context.conversation) return failure('denied');
  let target: NativeTarget | undefined;
  const check = () => {
    const snapshot = deps.snapshot();
    const conversation = provider === 'pi' ? snapshot?.projection.conversation ?? snapshot?.generation : snapshot?.projection.threadId;
    if (!snapshot || snapshot.phase !== 'live' || !snapshot.target || snapshot.generation !== context.generation
      || conversation !== context.conversation || target && !sameNativeTarget(target, snapshot.target)) throw new Error('Stale native file link');
    return snapshot.target;
  };
  try { target = structuredClone(check()); } catch { return failure('denied'); }
  const root = nativeFileLinkRoot(target);
  if (!root) return failure('no_root');
  try {
    const realRoot = await fs.promises.realpath(root);
    check();
    // Keep resolved roots local, except for the exact trusted WSL share.
    if (/^[\\/]{2}/.test(realRoot)) {
      const prefix = target.host === 'wsl' ? `\\\\wsl.localhost\\${target.distro}\\`.toLowerCase() : '';
      if (!prefix || !realRoot.toLowerCase().startsWith(prefix)) return failure('outside_root');
    }
    if (action === 'open-root') {
      const stat = await fs.promises.lstat(realRoot);
      check();
      if (!stat.isDirectory()) return failure('not_a_directory');
      await deps.openFolder(realRoot);
      return { kind: 'revealed' };
    }
    const resolved = await resolveInRoot(realRoot, relPath, 'file');
    check();
    if ('error' in resolved) return failure(resolved.code);
    const realFile = await fs.promises.realpath(resolved.abs);
    check();
    if (canonical(realFile) !== canonical(resolved.abs)) return failure('outside_root');
    if (action === 'open') {
      const ext = path.extname(realFile).toLowerCase();
      const preview = ext in IMAGE_TYPES && ext !== '.svg' ? readRaster(realFile) : ext === '.svg' ? null : readCodeFile(realFile);
      check();
      if (preview && 'kind' in preview) return preview;
      if (preview && !('error' in preview)) return { kind: ext === '.md' || ext === '.markdown' || ext === '.mdx' ? 'markdown' : 'text', content: preview.content };
      if (preview && preview.code !== 'binary' && preview.code !== 'too_large') return failure(preview.code);
    }
    check();
    deps.reveal(realFile);
    return { kind: 'revealed' };
  } catch (error) {
    try { check(); } catch { return failure('denied'); }
    const code = (error as NodeJS.ErrnoException)?.code;
    return failure(code === 'ENOENT' ? 'not_found' : code === 'EACCES' || code === 'EPERM' ? 'denied' : 'read_failed');
  }
}
