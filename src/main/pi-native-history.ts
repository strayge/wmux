/**
 * Read-only discovery of Pi 1.10.0's default per-cwd JSONL store. Terminal and
 * native sessions share this format; no Pi runtime or extension is loaded.
 * Custom --session-dir stores are deliberately outside this picker. Discovery
 * samples bounded heads/tails, not entire transcripts, and selection repeats
 * the file/folder proof rather than trusting display data from the renderer.
 * Pi forks and persisted subagents both use parentSession with no reliable
 * discriminator, so both are conservatively omitted.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { NativeHistoryItem, NativeTarget } from '../shared/native-agent';
import { getPiAgentDir } from './pi-context';
import { wslNativeInvocation } from './native-launch';
import { posixShellQuote } from './shell-quote';

/** Main-only session identity; the picker receives only NativeHistoryItem display data. */
export interface PiHistoryItem extends NativeHistoryItem { sessionId: string }
interface HistoryRequest { cwd: string; allFolders: boolean; item?: PiHistoryItem }

/**
 * Self-contained so the exact same bounded reader runs in the captured WSL
 * user's Node. Keep runtime dependencies inside the parameters/body.
 */
async function readHistory(
  io: typeof fs, paths: typeof path, root: string, request: HistoryRequest, signal?: AbortSignal,
): Promise<PiHistoryItem[]> {
  const windows = paths.sep === '\\';
  const deadline = Date.now() + 4500;
  const expired = (): boolean => Date.now() > deadline;
  let remainingBytes = 48 * 1024 * 1024;
  const check = (): void => {
    signal?.throwIfAborted();
    if (request.item && expired()) throw new Error('Pi history discovery timed out');
  };
  const key = (value: string): string => windows ? value.toLowerCase() : value;
  const same = (left: string, right: string): boolean => key(left) === key(right);
  const validPath = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096
    // Restore handles are also shell arguments; use the existing safe subset.
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f"]/.test(value) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(value)
    && (windows ? /^[A-Za-z]:\\/.test(value) : value.startsWith('/') && !value.startsWith('//') && !value.includes('\\'))
    && paths.normalize(value) === value;
  const plainDirectory = async (directory: string): Promise<void> => {
    check();
    if (!validPath(directory)) throw new Error('Invalid Pi history directory');
    const stat = await io.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !same(await io.realpath(directory), directory)) {
      throw new Error('Pi history directory moved or is a symbolic link');
    }
  };
  const slug = (cwd: string): string => `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  const title = (text: string): string => text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
  const unavailable = (): never => { throw new Error('Pi history session changed or is unavailable'); };
  check();
  if (!validPath(root) || !validPath(request.cwd)) throw new Error('Invalid Pi history target');
  if (request.item && (!validPath(request.item.id) || !validPath(request.item.cwd)
    || typeof request.item.sessionId !== 'string' || !Number.isFinite(request.item.updatedAt) || request.item.updatedAt < 0)) unavailable();
  try { await plainDirectory(root); }
  catch (error) {
    check();
    if (!request.item && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('Pi history store is unavailable', { cause: error });
  }
  let folder = request.cwd;
  const candidates: { file: string; modified: number }[] = [];
  let visited = 0;
  const collect = async (directory: string): Promise<void> => {
    await plainDirectory(directory);
    const entries = await io.opendir(directory);
    for await (const entry of entries) {
      check();
      if (expired() || ++visited > 4096) break;
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue;
      const file = paths.join(directory, entry.name);
      if (!validPath(file)) continue;
      const stat = await io.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && Number.isFinite(stat.mtimeMs)) {
        candidates.push({ file, modified: stat.mtimeMs });
      }
    }
  };
  if (request.item) {
    const relative = paths.relative(root, request.item.id).split(paths.sep);
    if (relative.length !== 2 || !/^--.*--$/.test(relative[0]) || !relative[1].endsWith('.jsonl')
      || relative.some(part => part === '..' || part === '.')) unavailable();
    await plainDirectory(paths.dirname(request.item.id));
    candidates.push({ file: request.item.id, modified: request.item.updatedAt });
  } else if (!request.allFolders) {
    try {
      // Pi buckets use the physical process cwd. Resolve only the launch folder, never a stored path.
      if (process.platform === 'darwin') folder = await io.realpath(folder);
      await collect(paths.join(root, slug(folder)));
    } catch (error) { check(); if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  } else {
    const entries = await io.opendir(root);
    let directories = 0;
    for await (const entry of entries) {
      check();
      if (expired() || ++directories > 256 || visited >= 4096) break;
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^--.*--$/.test(entry.name)) continue;
      try { await collect(paths.join(root, entry.name)); }
      catch { check(); /* An inaccessible or displaced bucket cannot authorize a session. */ }
    }
  }
  candidates.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file));
  const result: PiHistoryItem[] = [];
  let sampled = 0;
  for (const candidate of candidates) {
    check();
    if (expired() || remainingBytes <= 0) break;
    let handle: Awaited<ReturnType<typeof io.open>> | undefined;
    try {
      const file = candidate.file;
      const before = await io.lstat(file);
      if (!before.isFile() || before.isSymbolicLink() || before.size <= 0 || !same(await io.realpath(file), file)) continue;
      handle = await io.open(file, io.constants.O_RDONLY | (io.constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat();
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs) continue;
      // Cheap header screening keeps recent subagents from consuming the
      // transcript budget and hiding ordinary terminal/native conversations.
      const prefix = Buffer.alloc(Math.min(before.size, 4096, remainingBytes));
      const prefixRead = await handle.read(prefix, 0, prefix.length, 0);
      remainingBytes -= prefixRead.bytesRead;
      const headerEnd = prefix.indexOf(10);
      const firstLine = prefix.subarray(0, headerEnd < 0 ? prefixRead.bytesRead : headerEnd).toString('utf8');
      const header = JSON.parse(firstLine);
      if (!header || header.type !== 'session' || ![1, 2, 3].includes(header.version ?? 1)
        || typeof header.id !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,254}[A-Za-z0-9])?$/.test(header.id)
        || header.id.startsWith('subagent-') || header.parentSession != null
        || !validPath(header.cwd) || typeof header.timestamp !== 'string' || !Number.isFinite(Date.parse(header.timestamp))
        || !same(paths.basename(paths.dirname(file)), slug(header.cwd))) continue;
      if (!request.allFolders && !same(header.cwd, folder)) continue;
      if (++sampled > 500) break;
      let prompt = '';
      let name = '';
      let hasUserMessage = false;
      const inspect = (line: string): void => {
        const entry = JSON.parse(line);
        if (!entry || typeof entry !== 'object' || typeof entry.type !== 'string') throw new Error('Invalid Pi history entry');
        if (entry.type === 'session_info') name = typeof entry.name === 'string' ? title(entry.name) : '';
        if (entry.type === 'message' && entry.message?.role === 'user') {
          hasUserMessage = true;
          if (prompt) return;
          const content = entry.message.content;
          const value = typeof content === 'string' ? content : Array.isArray(content)
            ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join(' ') : '';
          prompt = title(value);
        }
      };
      let pending: Buffer = prefix.subarray(headerEnd < 0 ? prefixRead.bytesRead : headerEnd + 1, prefixRead.bytesRead);
      let scanned = prefixRead.bytesRead;
      const consume = (): void => {
        let start = 0;
        let end: number;
        while ((end = pending.indexOf(10, start)) >= 0) {
          const line = pending.subarray(start, end).toString('utf8');
          if (line.trim()) inspect(line);
          start = end + 1;
        }
        pending = pending.subarray(start);
      };
      consume();
      while (!hasUserMessage && scanned < before.size && scanned < 1024 * 1024 && remainingBytes > 0) {
        check();
        if (expired()) break;
        const chunk = Buffer.alloc(Math.min(64 * 1024, before.size - scanned, 1024 * 1024 - scanned, remainingBytes));
        const read = await handle.read(chunk, 0, chunk.length, scanned);
        if (!read.bytesRead) break;
        scanned += read.bytesRead;
        remainingBytes -= read.bytesRead;
        pending = Buffer.concat([pending, chunk.subarray(0, read.bytesRead)]);
        consume();
      }
      if (scanned === before.size && pending.length) inspect(pending.toString('utf8'));
      if (!hasUserMessage && scanned < before.size) {
        // Pi's own JSON.stringify ordering identifies screenshot/huge-prompt
        // user entries without reading their potentially enormous payloads.
        hasUserMessage = /^\s*\{\s*"type"\s*:\s*"message"\s*,(?:\s*"(?:id|parentId|timestamp)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|null)\s*,)*\s*"message"\s*:\s*\{\s*"role"\s*:\s*"user"\s*,\s*"content"\s*:/.test(pending.subarray(0, 4096).toString('utf8'));
      }
      if (!hasUserMessage) continue;
      if (before.size > scanned && remainingBytes > 0) {
        const tailLength = Math.min(16 * 1024, before.size - scanned, remainingBytes);
        const tail = Buffer.alloc(tailLength);
        const tailRead = await handle.read(tail, 0, tailLength, before.size - tailLength);
        remainingBytes -= tailRead.bytesRead;
        const tailText = tail.subarray(0, tailRead.bytesRead).toString('utf8');
        const tailLines = tailText.split('\n');
        tailLines.shift(); // The first tail line can begin inside a JSON string.
        if (!tailText.endsWith('\n')) tailLines.pop(); // A live writer may be appending.
        for (const line of tailLines) if (line.trim()) inspect(line);
      }
      const after = await io.lstat(file);
      if (!after.isFile() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino
        || after.size !== before.size || after.mtimeMs !== before.mtimeMs || !same(await io.realpath(file), file)) continue;
      if (request.item) {
        if (request.item.cwd !== header.cwd || request.item.updatedAt !== after.mtimeMs || request.item.sessionId !== header.id) unavailable();
        await plainDirectory(header.cwd);
        await plainDirectory(paths.dirname(file));
      }
      result.push({ id: file, title: name || prompt || `Pi session ${header.id.slice(0, 8)}`, cwd: header.cwd, updatedAt: after.mtimeMs, sessionId: header.id });
      if (result.length >= 500) break;
    } catch { check(); }
    finally { await handle?.close(); }
  }
  check();
  if (request.item && result.length !== 1) unavailable();
  return result;
}

/** Fail closed on cross-host requests; discovery never falls back to another OS or distro. */
async function history(target: NativeTarget, request: HistoryRequest, signal: AbortSignal): Promise<PiHistoryItem[]> {
  signal.throwIfAborted();
  if (!target || target.host !== 'windows' && target.host !== 'darwin' && target.host !== 'wsl') throw new Error('Unsupported Pi history host');
  if (target.host !== 'wsl') {
    if (process.platform !== (target.host === 'windows' ? 'win32' : 'darwin')) throw new Error('Pi history host does not match this computer');
    return readHistory(fs, path, path.join(getPiAgentDir(), 'sessions'), request, signal);
  }
  const code = `const fs=require('fs/promises'),p=require('path'),os=require('os');
if(process.platform!=='linux'||process.versions.electron)throw Error('Pi history requires Linux Node');
let agent=process.env.PI_CODING_AGENT_DIR?.trim();
if(agent==='~')agent=os.homedir();else if(agent?.startsWith('~/'))agent=p.join(os.homedir(),agent.slice(2));
if(!agent||!p.isAbsolute(agent))agent=p.join(os.homedir(),'.pi','agent');
const request=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));
(${readHistory.toString()})(fs,p,p.join(agent,'sessions'),request).then(items=>process.stdout.write(JSON.stringify(items))).catch(()=>{process.stderr.write('Pi history is unavailable');process.exitCode=1;});`;
  const script = `set -eu
unset CDPATH
cd -- "$1"
shift
node=$(command -v node)
case "$node" in /*) ;; *) exit 1;; esac
case "$node" in /mnt/*|*.exe|*.cmd) exit 1;; esac
exec "$node" -e ${posixShellQuote(code)} "$1"`;
  const invocation = wslNativeInvocation(target, script, [Buffer.from(JSON.stringify(request)).toString('base64')]);
  const output = await promisify(execFile)(invocation.file, invocation.args, {
    cwd: invocation.cwd, env: invocation.env, signal, timeout: 6000, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  signal.throwIfAborted();
  const items = JSON.parse(output.stdout);
  if (!Array.isArray(items) || items.length > 500 || items.some(item => !item || typeof item.id !== 'string'
    || !item.id.startsWith('/') || typeof item.cwd !== 'string' || !item.cwd.startsWith('/')
    || typeof item.title !== 'string' || item.title.length > 120 || typeof item.sessionId !== 'string'
    || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,254}[A-Za-z0-9])?$/.test(item.sessionId) || !Number.isFinite(item.updatedAt))) throw new Error('Invalid Pi history response');
  return items;
}

/** Loading the empty-tab picker must not launch Pi or modify any session. */
export async function listPiHistory(target: NativeTarget, allFolders: boolean, signal: AbortSignal): Promise<PiHistoryItem[]> {
  if (typeof allFolders !== 'boolean') throw new Error('Invalid Pi history filter');
  return history(target, { cwd: target?.cwd, allFolders }, signal);
}

/** A selected row is not a capability: recheck its exact path, revision and existing cwd. */
export async function validatePiHistory(target: NativeTarget, item: PiHistoryItem, signal: AbortSignal): Promise<void> {
  if (!item || typeof item !== 'object') throw new Error('Invalid Pi history selection');
  const items = await history(target, { cwd: target?.cwd, allFolders: true, item }, signal);
  if (items.length !== 1 || items[0].id !== item.id || items[0].cwd !== item.cwd
    || items[0].updatedAt !== item.updatedAt || items[0].sessionId !== item.sessionId) {
    throw new Error('Pi history session changed or is unavailable');
  }
}
