/* global process, Buffer, AbortController, setTimeout, clearTimeout, queueMicrotask */
// Native Pi 1.10. Only a directly addressed service can expose child controls.
// A tool's source and ping identify a monitoring adapter, NOT an exclusive RPC recipient.
// Pi broadcasts to every listener. Never send a mutation (including result consumption).
import { createHash, randomUUID } from 'node:crypto';
import { observeChildren } from './wmux-child-providers.js';
import { agentStatus, childMessage } from './pi-child-results.js';
import { constants } from 'node:fs';
import { providerOf } from './wmux.js';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const registry = () => globalThis[Symbol.for('pi-subagents:manager')];
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit).replace(/(?![\n\t])\p{Cc}/gu, '') : undefined;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;

// Mirror output-file.ts without calling sessionTaskDir: the provider helper mkdirs and chmods.
function outputPath(ctx, id) {
  const session = ctx.sessionManager.getSessionId();
  const cwd = ctx.cwd.replace(/[/\\]/g, '-').replace(/^[A-Za-z]:-/, '').replace(/^-+/, '');
  if (!ctx.sessionManager.getSessionFile() || !identifier(session) || !identifier(id) || cwd === '.' || cwd === '..') return;
  return path.join(`pi-subagents-${process.getuid?.() ?? 0}`, cwd, session, 'tasks', `${id}.output`);
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Keep one selected child's compact history, never its raw JSONL or base64. Only advance past complete records. */
function appendRecords(buffer, offset, history, cwd) {
  const { attempt } = history;
  let end = buffer.lastIndexOf(10);
  if (end < 0) return;
  const cursor = offset + end + 1;
  const added = [];
  for (let i = 0; i < 200 && end > 0; i++) {
    const start = buffer.lastIndexOf(10, end - 1) + 1;
    if (!start && offset !== history.cursor) break;
    const line = buffer.subarray(start, end);
    end = start - 1;
    if (!line.length) continue;
    const entry = JSON.parse(line.toString('utf8'));
    if (attempt.sessionFile) {
      if (entry.type !== 'message') continue;
    } else if (entry.isSidechain !== true || entry.agentId !== attempt.row.agentId || entry.cwd !== cwd) throw new Error();
    const images = new Map();
    const message = childMessage(entry.message, (part, index) => {
      if (typeof part.data !== 'string' || !part.data.length || part.data.length > 8 * 1024 * 1024
        || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(part.mimeType)) return;
      const id = randomUUID();
      images.set(id, index);
      return id;
    });
    if (!message) continue;
    const row = { offset: offset + start, message };
    added.push({ row, cost: JSON.stringify(row).length + 1, images, length: line.length, hash: images.size ? digest(line) : undefined });
  }
  let budget = 192 * 1024 - 2;
  const rows = [...history.rows, ...added.reverse()].slice(-200);
  let first = rows.length;
  while (first && (budget -= rows[first - 1].cost) >= 0) first--;
  history.rows = rows.slice(first);
  history.cursor = cursor;
}

/** Read only a bounded range of the provider's exact child file. Never follow a changed file. */
async function snapshot(ctx, history, imageId) {
  const { attempt } = history;
  const parent = ctx.sessionManager.getSessionFile();
  if (!parent || attempt.invalid) throw new Error();
  const root = attempt.sessionFile ? path.dirname(parent) : tmpdir();
  let relative = outputPath(ctx, attempt.row.agentId);
  if (attempt.sessionFile) {
    const name = path.basename(attempt.file);
    if (!/^[\w-]+\.jsonl$/.test(name) || attempt.file === parent || attempt.sessionFile !== parent) throw new Error();
    relative = attempt.row.provider === 'gotgenes' ? path.join(path.basename(parent, '.jsonl'), 'tasks', name) : name;
  }
  if (!relative || attempt.file !== path.join(root, relative)) throw new Error();
  const expected = path.join(await realpath(root), relative);
  if (await realpath(attempt.file) !== expected) throw new Error();
  const file = await open(expected, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    const matches = other => stat.dev === other.dev && stat.ino === other.ino;
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || !matches(await lstat(expected, { bigint: true }))
      || (process.getuid && stat.uid !== BigInt(process.getuid()))) throw new Error();
    if (attempt.stat && (!matches(attempt.stat) || stat.size < attempt.stat.size)) {
      attempt.invalid = true;
      throw new Error();
    }
    attempt.stat = stat;
    const size = Number(stat.size);
    if (attempt.sessionFile) {
      const head = Buffer.alloc(Math.min(size, 65536));
      await file.read(head, 0, head.length, 0);
      const [first, second] = head.toString('utf8').split('\n');
      const header = JSON.parse(first);
      if (header.type !== 'session' || !identifier(header.id) || header.id === ctx.sessionManager.getSessionId()) throw new Error();
      if (attempt.row.provider === 'gotgenes') {
        if (header.parentSession !== ctx.sessionManager.getSessionId() || !expected.endsWith(`_${header.id}.jsonl`)) throw new Error();
      } else {
        const meta = JSON.parse(second);
        if (header.parentSession !== parent || meta.customType !== 'pi-subagents_launch_metadata' || meta.data?.noSession !== false
          || meta.data.name !== attempt.row.name || meta.data.agent !== attempt.agent) throw new Error();
      }
    }
    // Only an opaque ID from this attempt's retained rows can select a range.
    const image = imageId !== undefined && history.rows.find(item => item.images.has(imageId));
    if (imageId !== undefined && !image) throw new Error();
    const cursor = history.cursor;
    const offset = image ? image.row.offset : Math.max(cursor, size - 16 * 1024 * 1024);
    const buffer = Buffer.alloc(image ? image.length : size - offset);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length || await realpath(attempt.file) !== expected || !matches(await lstat(expected, { bigint: true }))) throw new Error();
    if (image) {
      if (digest(buffer) !== image.hash) throw new Error();
      const part = JSON.parse(buffer.toString('utf8')).message.content[image.images.get(imageId)];
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(part.data)) throw new Error();
      return { image: { id: imageId, data: part.data, mimeType: part.mimeType } };
    }
    // A timed-out inspection may finish after the next one has already advanced the cursor.
    if (history.cursor !== cursor) throw new Error();
    appendRecords(buffer, offset, history, ctx.cwd);
    if (!history.rows.length) throw new Error();
    return { transcript: history.rows.map(item => item.row) };
  } finally { await file.close(); }
}

export function installSubagents(pi) {
  const nonce = process.env.WMUX_NATIVE_SUBAGENTS;
  if (!uuid.test(nonce ?? '')) return;
  const key = `wmux:subagents:${nonce}`;
  let dispose, observeTool, previous, parentService;
  pi.on('session_shutdown', () => { dispose?.(); previous = undefined; });
  for (const type of ['tool_execution_start', 'tool_execution_update', 'tool_execution_end']) {
    pi.on(type, event => { if (['Agent', 'subagent', 'subagent_resume'].includes(event.toolName)) observeTool?.(event); });
  }
  pi.on('message_end', event => { if (['subagent_ping', 'subagent_result'].includes(event.message?.customType)) observeTool?.(event); });
  return (ctx, context) => {
    dispose?.();
    if (ctx.mode !== 'rpc') return;
    const provider = providerOf(pi), owner = registry();
    if (!provider) return;
    const family = provider === 'strayge' || provider === 'tintinweb';
    if (family && typeof owner?.getRecord !== 'function') return;
    // Child extensions can replace or delete the global. A tree reset is not a new parent.
    if (!previous && provider === 'gotgenes') parentService = globalThis[Symbol.for('@gotgenes/pi-subagents:service')];
    const lifetime = new AbortController(), { signal } = lifetime;
    const session = ctx.sessionManager.getSessionId();
    const attempts = new Map(), resumes = new Map(), calls = new Map(), subscriptions = [];
    const carry = previous?.session === session && previous.owner === owner ? previous.attempts : undefined;
    previous = { session, owner, attempts };
    let enabled = false, timer, probe, history;
    const current = () => !signal.aborted && (!family || registry() === owner) && ctx.sessionManager.getSessionId() === session;
    dispose = () => {
      lifetime.abort();
      clearTimeout(probe);
      clearTimeout(timer);
      for (const off of subscriptions) off();
      observeTool = undefined;
    };
    const publish = data => {
      if (enabled && current()) ctx.ui.setStatus(key, JSON.stringify({ context, ...data }));
    };
    const adapter = family ? { valid } : observeChildren({ provider, pi, ctx, session, attempts, service: parentService,
      current, signal, text, count, identifier, publish: row => publish({ row }) });
    if (!family) {
      enabled = true;
      observeTool = adapter.observe;
      void arm();
      return;
    }
    function update(id, toolCallId, info, activity) {
      if (!current() || !identifier(id)) return;
      const record = owner.getRecord(id);
      // Upstream also publishes nested and workflow children. They are never registry-backed
      // top-level records and only get a progress/result view.
      const source = record ?? (provider === 'tintinweb' && (info?.parentAgentId || info?.workflowId) ? info : undefined);
      if (!source || source.id !== id || source.saved || record?.rootSessionId && record.rootSessionId !== session) return;
      let attempt = attempts.get(id);
      const queued = source.status === 'queued';
      const replaced = attempt && (record ? attempt.record?.deref() !== record || !attempt.queued && (queued || attempt.controller !== record.abortController)
        : info.startedAt !== attempt.startedAt);
      if (replaced) {
        if (!record && info.startedAt < attempt.startedAt) return;
        const old = attempt.row;
        publish({ row: { ...old, status: ['active', 'accepted'].includes(old.status) ? 'unknown' : old.status, inspect: false } });
        attempt = undefined;
      }
      if (!attempt) {
        // Never keep a discarded child session alive just to retain a display row.
        attempt = { key: id, record: record && new WeakRef(record), startedAt: source.startedAt, row: { token: randomUUID(), provider, agentId: id } };
        attempts.set(id, attempt);
      }
      // Foreground partial results have no child ID. Only join a single matching in-flight
      // launch; parallel lookalikes must wait for the definitive tool result.
      if (!toolCallId && !attempt.row.toolCallId && record) {
        if (calls.has(record.toolCallId)) toolCallId = record.toolCallId;
        else if (record.isBackground === false) {
          const matches = [...calls].filter(([, args]) => !args.resume && args.subagent_type === record.type && args.description === record.description);
          if (matches.length === 1) toolCallId = matches[0][0];
        }
      }
      attempt.queued = queued;
      attempt.controller = record?.abortController;
      // Foreground resumes leave the old outputFile field in place without attaching a writer.
      if (resumes.has(toolCallId) && record?.toolCallId !== toolCallId) attempt.noTranscript = true;
      const relative = !queued && !attempt.noTranscript && record?.rootSessionId === session && record.outputFile && outputPath(ctx, id);
      attempt.file = relative && record.outputFile === path.join(tmpdir(), relative) ? record.outputFile : undefined;
      const row = { ...attempt.row, name: text(source.type, 160), description: text(source.description, 2048), status: agentStatus(source.status) ?? 'unknown',
        model: text(source.invocation?.modelName ?? source.invocation?.modelId, 256), thinkingLevel: text(source.invocation?.thinking, 16),
        startedAt: queued ? undefined : count(source.startedAt),
        toolUses: count(source.toolUses), durationMs: count(source.durationMs ?? source.completedAt - source.startedAt),
        turnLimit: source.status === 'steered', truncated: source.result?.length > 16384,
        result: text(source.result, 16384), error: text(source.error, 2048), inspect: !!attempt.file && !attempt.invalid };
      if (typeof toolCallId === 'string' && toolCallId.length <= 256) { row.toolCallId = toolCallId; calls.delete(toolCallId); }
      if (typeof activity === 'string') row.activity = text(activity, 512);
      if (JSON.stringify(row) !== JSON.stringify(attempt.row)) { attempt.row = row; publish({ row }); }
      if (record && (queued || source.status === 'running')) schedule();
    }
    // Foreground resumes in the fork emit neither started nor completed. The old controller
    // must change before a pending tool call can be associated with an existing agent ID.
    function schedule() {
      if (timer || !current()) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!current()) return;
        for (const [call, pending] of resumes) {
          const record = owner.getRecord(pending.id);
          if (record && record.abortController !== pending.controller) update(pending.id, call);
        }
        if (resumes.size) schedule();
        for (const [id, attempt] of attempts) if (attempt.record && ['accepted', 'active'].includes(attempt.row.status)) update(id);
      }, 500);
    }
    observeTool = event => {
      if (!current() || event.toolName !== 'Agent') return;
      const call = event.toolCallId;
      if (event.type === 'tool_execution_start') {
        calls.set(call, event.args ?? {});
        const id = event.args?.resume;
        if (identifier(id)) {
          resumes.set(call, { id, controller: owner.getRecord(id)?.abortController });
          schedule();
        }
      } else {
        const details = (event.result ?? event.partialResult)?.details;
        if (details?.agentId) update(details.agentId, call, undefined, details.activity);
        if (event.type === 'tool_execution_end') { resumes.delete(call); calls.delete(call); }
      }
    };
    if (carry) for (const [id, attempt] of carry) {
      if (['active', 'accepted'].includes(attempt.row.status) && attempt.record?.deref() === owner.getRecord(id)) update(id, attempt.row.toolCallId);
    }
    for (const name of ['created', 'started', 'completed', 'failed']) {
      subscriptions.push(pi.events.on(`subagents:${name}`, info => {
        // Both providers announce background resumes just before installing the new controller.
        // Publish terminal previews before the provider appends the full completion record.
        if (name === 'completed' || name === 'failed') update(info?.id, undefined, info);
        else queueMicrotask(() => update(info?.id, undefined, info));
      }));
    }
    function valid(attempt) {
      const record = attempt?.record?.deref();
      return record && record.id === attempt.key && owner.getRecord(record.id) === record
        && record.rootSessionId === session && record.status !== 'queued' && record.abortController === attempt.controller
        && record.outputFile === attempt.file && !attempt.invalid;
    }
    async function arm() {
      const value = await ctx.ui.input(key, context, { signal });
      if (!current() || value === undefined) return;
      void arm();
      let request;
      try { request = JSON.parse(value); } catch { return; }
      if (request?.context !== context || !identifier(request.id)) return;
      const reply = request.id;
      const attempt = [...attempts.values()].find(item => item.row.token === request.token);
      try {
        if (!attempt) throw new Error();
        if (request.op !== 'inspect') {
          if (!adapter.act || !attempt.row.actions?.includes(request.op)) throw new Error();
          publish({ reply, accepted: await adapter.act(attempt, request) });
          return;
        }
        const inspectable = () => current() && attempts.get(attempt.key) === attempt && attempt.row.inspect
          && (!adapter.valid || adapter.valid(attempt));
        if (!inspectable()) throw new Error();
        if (request.imageId !== undefined && (history?.attempt !== attempt || adapter.transcript || !uuid.test(request.imageId))) throw new Error();
        if (history?.attempt !== attempt) history = { attempt, cursor: 0, rows: [] };
        const result = adapter.transcript ? { transcript: await adapter.transcript(attempt) } : await snapshot(ctx, history, request.imageId);
        if (!inspectable()) throw new Error();
        publish({ reply, ...result });
      } catch { publish({ reply, error: 'Child transcript unavailable' }); }
    }
    // Pi awaits session_start handlers in order. A slow earlier extension can leave
    // the provider unregistered at the first ping. Only a silent probe may retry
    // on readiness; keep its reply channel so a late duplicate still disables access.
    const requestId = randomUUID(), replies = [];
    let sent = false, ready = false;
    subscriptions.push(pi.events.on(`subagents:rpc:ping:reply:${requestId}`, reply => {
      replies.push(reply);
      if (replies.length > 1) dispose();
    }));
    function ping() {
      if (!current()) return;
      sent = true;
      pi.events.emit('subagents:rpc:ping', { requestId });
      probe = setTimeout(() => {
        if (!replies.length && !ready) return;
        const data = replies[0]?.data;
        if (!current() || replies.length !== 1 || !replies[0]?.success || data?.version !== 2
          || (provider === 'tintinweb') !== (Array.isArray(data.features) && data.features.includes('list'))) { dispose(); return; }
        enabled = true;
        for (const { row } of attempts.values()) publish({ row });
        void arm();
        if (provider === 'tintinweb') {
          const requestId = randomUUID();
          const off = pi.events.on(`subagents:rpc:list:reply:${requestId}`, reply => {
            off();
            if (reply?.success && Array.isArray(reply.data?.agents)) for (const info of reply.data.agents) {
              if (!attempts.has(info?.id)) update(info?.id, undefined, info);
            }
          });
          subscriptions.push(off);
          pi.events.emit('subagents:rpc:list', { requestId });
        }
      }, 75);
    }
    subscriptions.push(pi.events.on('subagents:ready', () => {
      if (ready || !current()) return;
      ready = true;
      if (sent && !replies.length) {
        clearTimeout(probe);
        ping();
      }
    }));
    probe = setTimeout(ping, 0);
  };
}
