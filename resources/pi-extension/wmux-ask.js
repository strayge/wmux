// Launch-bundled Native Pi tool; never install in Pi's global extension directory.
// Plain JSON Schema is supported by Pi 1.10; only Node built-ins are needed.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { installSubagents } from './wmux-subagents.js';
import { installBtw, isBtw } from './wmux-btw.js';

const HTML_LIMIT = 512 * 1024;
const IMAGE_LIMIT = 1024 * 1024;
const QUESTION_LIMIT = 3 * 1024 * 1024;
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const attachmentPath = { type: 'string', minLength: 1, description: 'Relative file path under ctx.cwd; use forward slashes, not inline file contents.' };
const previewSchema = {
  type: 'object', additionalProperties: false, required: ['display', 'file'],
  properties: { display: { type: 'string', enum: ['inline', 'panel'] }, file: attachmentPath },
};
const parameters = {
  type: 'object', additionalProperties: false, required: ['label', 'prompt', 'options'],
  properties: {
    label: { type: 'string', minLength: 1, maxLength: 40, description: 'Short single-line question tab label.' },
    prompt: { type: 'string', minLength: 1, maxLength: 16000, description: 'One question; Markdown supported.' },
    multi: { type: 'boolean', description: 'Allow selecting multiple options.' },
    options: {
      type: 'array', maxItems: 8, description: '0–8 choices. An empty array asks for free-text input.',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'label'],
        properties: {
          id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
          label: { type: 'string', minLength: 1, maxLength: 160 },
          description: { type: 'string', maxLength: 8000, description: 'Markdown detail.' },
          image: attachmentPath,
          preview: previewSchema,
        },
      },
    },
    image: attachmentPath,
    preview: previewSchema,
  },
};

function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`Invalid ${label} fields`);
}

function text(value, max, label, empty = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')
    || (!empty && !value.trim())) throw new Error(`Invalid ${label} (maximum ${max} characters)`);
  return value;
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function attachment(cwd, file, extensions, limit) {
  if (typeof file !== 'string' || !file || /[\x00-\x1f\x7f\\:]/.test(file)
    || file.startsWith('~') || path.isAbsolute(file) || path.win32.isAbsolute(file)
    || file.split('/').includes('..') || !extensions.includes(path.extname(file).toLowerCase())) {
    throw new Error('Attachments must be safe relative paths with an allowed file extension');
  }
  let handle;
  try {
    const root = await realpath(cwd);
    const resolved = await realpath(path.resolve(root, file));
    if (!inside(root, resolved)) throw new Error('Attachment escapes cwd');
    // Nonblocking open prevents a replaced FIFO from hanging the tool. A fixed
    // read budget also bounds files that grow after the regular-file check.
    handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Attachment must be a bounded regular file');
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (!size || size > limit) throw new Error('Attachment must be nonempty and within its byte limit');
    return buffer.subarray(0, size);
  } catch {
    throw new Error(`Cannot snapshot attachment: use a regular file inside cwd, at most ${limit} bytes`);
  } finally {
    await handle?.close();
  }
}

async function attachments(input, cwd) {
  const result = {};
  if (input.image !== undefined) {
    const bytes = await attachment(cwd, input.image, Object.keys(IMAGE_TYPES), IMAGE_LIMIT);
    result.image = `data:${IMAGE_TYPES[path.extname(input.image).toLowerCase()]};base64,${bytes.toString('base64')}`;
  }
  if (input.preview !== undefined) {
    object(input.preview, ['display', 'file'], 'preview');
    if (!['inline', 'panel'].includes(input.preview.display)) throw new Error('Invalid preview display');
    const bytes = await attachment(cwd, input.preview.file, ['.html'], HTML_LIMIT);
    const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!html.trim()) throw new Error('HTML preview must not be blank');
    result.preview = { display: input.preview.display, html };
  }
  return result;
}

async function snapshot(input, cwd) {
  object(input, ['label', 'prompt', 'multi', 'options', 'image', 'preview'], 'question');
  const question = { label: text(input.label, 40, 'tab label'), prompt: text(input.prompt, 16000, 'prompt'), options: [] };
  if (/[\r\n]/.test(question.label)) throw new Error('Tab label must be a single line');
  if (input.multi !== undefined) {
    if (typeof input.multi !== 'boolean') throw new Error('multi must be boolean');
    question.multi = input.multi;
  }
  if (!Array.isArray(input.options) || input.options.length > 8) throw new Error('Provide 0–8 options; [] means free text');
  const ids = new Set();
  for (const option of input.options) {
    object(option, ['id', 'label', 'description', 'image', 'preview'], 'option');
    if (typeof option.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(option.id) || ids.has(option.id)) {
      throw new Error('Option IDs must be unique and match /^[a-zA-Z0-9_-]{1,64}$/');
    }
    ids.add(option.id);
    const item = { id: option.id, label: text(option.label, 160, 'option label') };
    if (option.description !== undefined) item.description = text(option.description, 8000, 'option description', true);
    Object.assign(item, await attachments(option, cwd));
    question.options.push(item);
  }
  Object.assign(question, await attachments(input, cwd));
  if (Buffer.byteLength(JSON.stringify(question), 'utf8') > QUESTION_LIMIT) throw new Error('Serialized question exceeds 3 MiB');
  return question;
}

export default function wmuxAsk(pi) {
  // Inherited pane identity is not enough: a terminal or a print-mode subagent
  // must never expose this tool, even if somebody explicitly loads this file.
  const surface = process.env.WMUX_NATIVE_PI;
  if (!surface || process.env.WMUX !== '1' || process.env.WMUX_SURFACE_ID !== surface) return;
  // Claim the native pane before auto-discovered bridges register terminal hooks.
  // Older cooperating bridges may only understand the event-bus handshake.
  pi.events?.on('wmux:pane-owner', request => {
    if (request?.surface === surface) request.claimed = true;
  });
  // Pi exposes reload on the command context, not as a standalone RPC method.
  pi.registerCommand?.('wmux-native-reload', {
    description: 'Reload Native Pi resources',
    async handler(_args, ctx) {
      if (ctx.mode !== 'rpc' || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Reload requires an idle Native Pi conversation');
      await ctx.reload();
    },
  });
  const btw = isBtw();
  installBtw(pi);
  const resetSubagents = btw ? undefined : installSubagents(pi);
  const nonce = btw ? undefined : process.env.WMUX_NATIVE_STEER;
  const steerKey = /^[a-f0-9-]{36}$/i.test(nonce ?? '') && `wmux:steer:${nonce}`;
  let context;
  let pendingPolls = 0;
  // Pi awaits turn_end after tools finish and before polling steering. Bound the
  // wait, not the input: a slow steer hook can still enqueue on this branch
  // after Stop or settlement. Only main knows when that write has resolved.
  if (steerKey) pi.on('turn_end', async (event, ctx) => {
    const signal = ctx.signal;
    if (ctx.mode !== 'rpc' || !context || event.outcome !== 'completed' || signal?.aborted) return;
    const reply = ctx.ui.input(steerKey, context);
    pendingPolls++;
    let release;
    const expired = new Promise(resolve => { release = resolve; });
    const timer = setTimeout(release, 3500);
    signal?.addEventListener('abort', release, { once: true });
    try {
      await Promise.race([reply.finally(() => { pendingPolls--; }), expired]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', release);
    }
  });
  let registered = false;
  const reset = (_event, ctx) => {
    if (ctx.mode !== 'rpc') return;
    context = randomUUID();
    ctx.ui.setStatus('wmux:ask:context', context);
    if (steerKey) ctx.ui.setStatus(steerKey, context);
    resetSubagents?.(ctx, context);
  };
  pi.on('session_start', (event, ctx) => {
    if (ctx.mode !== 'rpc') return;
    reset(event, ctx);
    if (registered) return;
    registered = true;
    pi.registerTool({
      name: 'wmux_ask', label: 'Ask in WMUX', exposure: 'model-only',
      description: 'Post one nonblocking question to the WMUX user. Use a short tab label and Markdown prompt/options; [] options means free text. For attachments, write files under cwd first: image is a relative .png/.jpg/.jpeg/.webp path (1 MiB max); preview is {display:"inline"|"panel",file:"relative.html"} (512 KiB max). For visual alternatives, use options[i].preview for each variant and the top-level preview only for shared context. Choose inline for small components; for full apps use panel and include a screenshot in image. Use only inline JavaScript/CSS and embedded images, no external resources. Keep arguments short; never inline HTML or image data. Total snapshotted question must be <=3 MiB. Posting is not an answer or permission: do independent work, and wait for later WMUX answers before dependent actions.',
      promptSnippet: 'Present choices or ask for clarification in the WMUX question panel without blocking.',
      promptGuidelines: [
        'Use wmux_ask for user choices or clarification, one prompt per call. When suggesting alternative approaches or design variants, present them as selectable options even during brainstorming, not just as a list in chat.',
        'For visual alternatives, attach a separate HTML preview to each option showing only that variant. WMUX provides variant tabs and answer controls; never duplicate them in the HTML. Use the question preview only for shared context.',
        'In Native Pi, RPC manages waiting state. Ignore any terminal instructions to report blocked or unblocked state manually.',
        'A successful wmux_ask only posts an unanswered question. Do independent work, never assume answers or permissions, and wait for later WMUX answers before dependent actions.',
      ],
      parameters,
      async execute(toolCallId, input, signal, onUpdate, toolCtx) {
        if (toolCtx.mode !== 'rpc') throw new Error('wmux_ask is only available in Native Pi RPC');
        if (btw) throw new Error('wmux_ask is unavailable in BTW side conversations; ask the user in your reply instead');
        signal?.throwIfAborted();
        const postingContext = context;
        if (typeof onUpdate !== 'function') throw new Error('wmux_ask requires RPC tool updates');
        const question = await snapshot(input, toolCtx.cwd);
        signal?.throwIfAborted();
        if (postingContext !== context) throw new Error('Question cancelled because the Pi context changed');
        onUpdate({ content: [], details: { wmuxAsk: 1, question } });
        return {
          content: [{ type: 'text', text: `Posted WMUX question; requestId: ${toolCallId}. Unanswered: do independent work; do not assume answers or permissions. Wait for later WMUX answers.` }],
          details: { wmuxAsk: 1 },
        };
      },
    });
  });
  // Pi can retain queued steers after an abort. Switching branches would
  // deliver them to the new branch, after the input hook has already run.
  pi.on('session_before_tree', (_event, ctx) => {
    if (ctx.mode !== 'rpc' || !pendingPolls && !ctx.hasPendingMessages()) return;
    ctx.ui.notify('Pi still has queued messages. If you stopped Pi, send a message to resume before switching branches.', 'warning');
    return { cancel: true };
  });
  pi.on('session_tree', reset);
  pi.on('input', (event, ctx) => {
    if (ctx.mode !== 'rpc' || event.source !== 'rpc' || !event.text.startsWith('WMUX answers ')) return;
    const newline = event.text.indexOf('\n');
    if (!context || newline < 0 || event.text.slice('WMUX answers '.length, newline) !== context) return { action: 'handled' };
  });
}
