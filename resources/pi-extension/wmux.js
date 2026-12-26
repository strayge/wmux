// wmux-plugin-version: 11
// Installed as a single file with an explicit consent snapshot. Native Pi loads
// the unconfigured copy for instructions only and owns its own RPC lifecycle.
// No-ops entirely outside wmux (WMUX !== '1').
//
// ── Why this exists ──────────────────────────────────────────────────────────
//
// Without it a pi pane reads "Running" for as long as pi is open. That is the
// shell integration telling the truth about a long-lived foreground process,
// and it is useless for the one question the sidebar exists to answer: with ten
// panes open, which one is waiting for me? wmux stopped GUESSING agent state in
// 0.39.0 (#128) — no screen scraping — so the only honest fix is for pi to
// declare it, and pi's event surface maps onto the declared-state protocol
// almost one for one.
//
// ── The two mappings that are not obvious ────────────────────────────────────
//
// 1. Depth is set ABSOLUTELY, never incremented.
//
//    The tempting mapping is agent_start -> `--run-start`, agent_end -> `--run-end`,
//    reusing wmux's refcount. It leaks. pi's own docs are explicit that
//    `agent_end` "fires when that run ends, but Pi may still auto-retry,
//    auto-compact and retry, or continue with queued follow-up messages", and
//    tells status integrations to use `agent_settled` instead. So one settle
//    can follow several starts, the refcount never returns to zero, and the
//    pane is pinned on "working" for the rest of the session — the exact bug
//    this extension was written to fix, reintroduced one layer down.
//    `--run-depth 1` / `--run-depth 0` states the fact instead of accumulating
//    a guess, and is idempotent under any number of repeats.
//
// 2. `blocked` comes from ui_prompt_start/ui_prompt_end and nothing else.
//
//    Those events exist in pi precisely so that "host/status integrations can
//    report 'waiting for user' instead of just 'running'", they coalesce nested
//    prompts into one outer span, and pi guarantees the matching end. Nothing
//    else in the event stream means "parked on a human": pi has no built-in
//    per-tool approval prompt (see its security.md — no sandbox, no gate), so
//    there is no second source to merge in, and inventing one from tool
//    activity is #189 all over again (OpenCode's ask STREAMS, so treating
//    streaming as "the agent resumed" cleared the block one frame after it
//    appeared).
//
//    The one extra clear is `agent_start`: a new run cannot begin unless the
//    human came back, so it is a sound self-heal if a ui_prompt_end is ever
//    lost. It cannot fire spuriously mid-prompt, because a prompt raised during
//    a run is strictly inside that run's already-emitted agent_start.
//
// No `--choices` are declared. pi's ui_prompt_start carries a kind and a title,
// never the options — and wmux's back-channel relays bytes the AGENT named
// (agent-state.ts), so a choice wmux invented would be a button that sends the
// wrong key. A blocked pane with no buttons is still the signal that matters.
//
// ── Session restore (#382) ───────────────────────────────────────────────────
//
// The extension also reports which session FILE the pane is on, so a restored
// wmux can reopen it with `pi --session <path>`. Three rules, each from how pi
// behaves rather than how it reads:
//
// - A session has a path before it has a file: pi writes the file with the
//   first assistant message. So the path is reported only once the file exists
//   and is non-empty — at session_start for a resumed or forked session, after
//   a turn for a new one — never a path that may never exist.
// - session_shutdown fires for /reload, /new, /resume and /fork too. Only
//   `reason: "quit"` releases; on a switch the next session reports its own
//   file. The release names the file it is leaving, so wmux drops it only if
//   it is still the pane's current one.
// - Every report and release carries a clock-derived `--seq`, so a message
//   from a previous session (or a previous pi in the same pane) that lands
//   late is dropped instead of overwriting a newer one.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";

/** Basenames that can execute a .js file we hand them. */
const JS_RUNTIME_RE = /^(node|bun)(\.exe)?$/i;

/**
 * Values stay valid until the next report, and pi sends one at every turn_end,
 * every settle and every model change — so the TTL is a crash net, not a
 * refresh interval. Long enough that an idle pane keeps showing its model;
 * short enough that a pi killed with -9 does not leave numbers up all day.
 */
const METADATA_TTL_MS = 600_000;

/** Minimum gap between activity pings, so a parallel tool batch is one spawn. */
const ACTIVITY_THROTTLE_MS = 1000;

/** How long a shutdown report may hold pi's exit before it is abandoned. */
const SHUTDOWN_DEADLINE_MS = 2000;

/**
 * Tools whose completion can have changed the working tree, and therefore the
 * diff view. Sent as a PostToolUse hook, the same signal Claude Code's hook
 * gives (#141's coalescing is downstream of this, in diff-provider).
 *
 * A denylist would be wrong here: an unknown tool is most likely a
 * user-registered one doing who-knows-what, and a spurious diff refresh costs a
 * coalesced git call while a missed one leaves the panel stale. But `read`,
 * `ls`, `grep` and `find` are pi's built-in read-only four and are by far the
 * most frequent, so they are worth naming to keep the common case free.
 */
const READ_ONLY_TOOLS = new Set(["read", "ls", "grep", "find"]);

/**
 * The last `--seq` handed out by this process. Module-level, not per factory:
 * pi rebinds the extension on /new, /resume, /fork and /reload, and the
 * session reports of two instances must still be ordered. Derived from the
 * clock so a NEW pi in the same pane starts above everything an older one sent
 * — wmux keeps the newest seq per pane even after a quit forgot the pane.
 * Microseconds since the epoch stay a safe integer until the year 2255.
 */
let lastSeq = 0;
function nextSeq(now = Date.now()) {
  lastSeq = Math.max(lastSeq + 1, now * 1000);
  return lastSeq;
}

/** The file pi's session manager names, or null. Never throws into pi. */
function namedSessionFile(ctx) {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    return typeof file === "string" && file ? file : null;
  } catch {
    return null;
  }
}

/**
 * The session file pi is writing, or null while it does not exist yet — or is
 * empty: `pi --session` on an empty file starts a new session in its place, so
 * such a file is no handle at all.
 */
function sessionFileOnDisk(ctx, stat = statSync) {
  const file = namedSessionFile(ctx);
  if (!file) return null;
  try {
    const info = stat(file);
    return info.isFile() && info.size > 0 ? file : null;
  } catch {
    return null;
  }
}

/**
 * Find something that can run `$WMUX_CLI` (issue #187).
 *
 * Keep the installed extension self-contained rather than depending on wmux's
 * application modules. Tests compare this resolver with the OpenCode plugin's
 * copy so the two cannot quietly drift.
 *
 * Order matters. `WMUX_NODE` comes first because wmux resolved it in its own
 * process, where it could also fall back to its Electron binary — so it is the
 * only link in the chain that cannot come up empty. The rest covers a pi
 * launched from a shell wmux did not spawn. `process.execPath` is checked, not
 * assumed: pi also ships as a compiled single-executable binary, where
 * execPath is `pi` and handing it a .js file prints pi's help and exits — the
 * silent failure #187 describes.
 */
function resolveNodeRuntime(
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  exists = existsSync,
) {
  const declared = env.WMUX_NODE;
  if (declared && exists(declared)) {
    return { file: declared, electron: env.WMUX_NODE_ELECTRON === "1" };
  }
  if (execPath && JS_RUNTIME_RE.test(path.basename(execPath))) {
    return { file: execPath, electron: false };
  }
  const win = platform === "win32";
  const names = win ? ["node.exe", "bun.exe"] : ["node", "bun"];
  const found = firstExisting(candidateDirs(env, win), names, exists);
  return found ? { file: found, electron: false } : { file: "node", electron: false };
}

/** PATH, then the default install locations PATH may not mention. */
function candidateDirs(env, win) {
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path");
  const fromPath = pathKey && env[pathKey] ? env[pathKey].split(path.delimiter) : [];
  const defaults = win
    ? [
        env.ProgramFiles && path.join(env.ProgramFiles, "nodejs"),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "nodejs"),
        env.USERPROFILE && path.join(env.USERPROFILE, ".bun", "bin"),
      ]
    : [
        "/usr/local/bin",
        "/usr/bin",
        "/opt/homebrew/bin",
        env.HOME && path.join(env.HOME, ".bun", "bin"),
      ];
  return [...fromPath, ...defaults].filter(Boolean);
}

/** First `dir/name` that exists, or null. Never throws on a malformed entry. */
function firstExisting(dirs, names, exists) {
  for (const dir of dirs) {
    for (const name of names) {
      try {
        const candidate = path.join(dir, name);
        if (exists(candidate)) return candidate;
      } catch {}
    }
  }
  return null;
}

/**
 * What to show while a pane is parked on a pi prompt.
 *
 * The title when there is one, because that is what the user is being asked;
 * the prompt KIND otherwise, because "wmux is waiting on a confirm" is still
 * more than "Running". Capped, since this lands in a sidebar row.
 */
function promptReason(event) {
  const title = typeof event?.title === "string" ? event.title.trim() : "";
  if (title) return title.slice(0, 200);
  const kind = typeof event?.kind === "string" ? event.kind : "";
  return kind ? `Waiting for your ${kind}` : "Waiting for you";
}

/**
 * `provider/id`, or whatever part of it pi actually has.
 *
 * Returns null rather than a placeholder: `report-metadata` omits a flag it is
 * not given, and an omitted model leaves the previous one standing, which beats
 * overwriting a real name with "unknown".
 */
function modelLabel(model) {
  if (!model) return null;
  const id = typeof model.id === "string" ? model.id : "";
  if (!id) return null;
  const provider = typeof model.provider === "string" ? model.provider : "";
  return provider ? `${provider}/${id}` : id;
}

/** `report-metadata` argv for what ctx knows right now, or null if nothing. */
function metadataArgs(ctx) {
  const args = [];
  const model = modelLabel(ctx?.model);
  if (model) args.push("--model", model);
  let usage;
  try {
    usage = ctx?.getContextUsage?.();
  } catch {
    usage = undefined;
  }
  // `tokens` and `percent` are independently nullable in pi — they go null
  // right after a compaction, before the next response re-establishes them.
  if (usage && typeof usage.tokens === "number") args.push("--tokens", String(usage.tokens));
  if (usage && typeof usage.percent === "number") {
    args.push("--context-pct", String(Math.round(usage.percent)));
  }
  if (args.length === 0) return null;
  args.push("--ttl", String(METADATA_TTL_MS));
  return args;
}

/** The registered tool's origin, not merely an installed package or a familiar tool name. */
export function providerOf(pi) {
  try {
    const candidates = pi.getAllTools?.().filter(tool => ['Agent', 'subagent'].includes(tool.name));
    if (candidates?.length !== 1) return;
    const entry = candidates[0].sourceInfo?.path;
    if (!entry || !path.isAbsolute(entry) || !/[/\\]index\.[jt]s$/.test(entry)) return;
    const manifest = path.resolve(entry, /[/\\]src[/\\]index\.[jt]s$/.test(entry) ? '../../package.json' : '../package.json');
    const { name, version, repository } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (candidates[0].name === 'Agent') {
      if (name === '@strayge/pi-subagents') return 'strayge';
      if (name === '@tintinweb/pi-subagents') return 'tintinweb';
    } else {
      if (name === '@gotgenes/pi-subagents' && version === '27.0.0') return 'gotgenes';
      if (name === 'pi-subagents' && repository?.url === 'https://github.com/edxeth/pi-subagents') return 'edxeth';
      if (name === 'pi-subagents' && repository?.url === 'git+https://github.com/nicobailon/pi-subagents.git') return 'nicobailon';
    }
  } catch { /* An unknown implementation keeps Pi's ordinary tool observations. */ }
}

/** A broadcast with ambiguous responders isn't a usable snapshot. */
export function nicoStatus(pi, signal, params) {
  const requestId = randomUUID();
  return new Promise(resolve => {
    let response, timer;
    const finish = () => { clearTimeout(timer); off(); signal.removeEventListener('abort', finish); resolve(response); };
    const off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, reply => {
      if (response || reply?.version !== 1 || reply.requestId !== requestId || !reply.success) { response = undefined; finish(); return; }
      response = reply.data;
      clearTimeout(timer); timer = setTimeout(finish, 50);
    });
    signal.addEventListener('abort', finish, { once: true });
    timer = setTimeout(finish, 3000);
    pi.events.emit('subagents:rpc:v1:request', { version: 1, method: 'status', requestId, params });
  });
}

export function edxethChildren(event) {
  if (event.type !== 'tool_execution_end' || !['subagent', 'subagent_resume'].includes(event.toolName)) return [];
  const details = event.result?.details;
  return (Array.isArray(details?.children) ? details.children : [details]).filter(child =>
    typeof child?.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(child.id) && typeof child.name === 'string' && typeof child.agent === 'string');
}

/** A worker's final report must not race a previous CLI process and resurrect its row. */
function trackWorkers(pi, ctx, send, changed) {
  const provider = providerOf(pi);
  if (!provider || !pi.events) return;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const rows = new Map(), draining = new Set();
  const session = ctx.sessionManager.getSessionId();
  const current = () => !signal.aborted && ctx.sessionManager.getSessionId() === session;
  const listen = (name, handler) => signal.addEventListener('abort', pi.events.on(name, handler), { once: true });
  const caption = (value, limit) => typeof value === 'string'
    ? value.replace(/\p{Cc}/gu, ' ').trim().replace(/^--+/, '').slice(0, limit) : '';
  let heartbeat, poll, pending = false;
  function flush(row) {
    if (row.sending || !row.dirty) return;
    row.sending = true;
    row.dirty = false;
    const args = ['report-subagent', row.id, '--name', row.name];
    if (row.detail) args.push('--detail', row.detail);
    const done = row.done;
    if (done) args.push('--done');
    send(args, { onExit() {
      row.sending = false;
      if (done) { draining.delete(row.finished); row.resolve(); }
      else flush(row);
    } });
  }
  function finish(id) {
    const row = rows.get(id);
    if (!row) return;
    rows.delete(id);
    row.done = row.dirty = true;
    flush(row);
    if (!rows.size) { clearInterval(heartbeat); heartbeat = undefined; }
    changed();
  }
  function start(id, name, detail) {
    if (typeof id !== 'string' || !id || id.length > 256 || !current()) return;
    let row = rows.get(id);
    name = caption(name, 64) || provider;
    detail = caption(detail, 120);
    if (row && row.name === name && row.detail === detail) return row;
    if (!row) {
      row = { id: `pi:${provider}:${randomUUID()}` };
      row.finished = new Promise(resolve => { row.resolve = resolve; });
      draining.add(row.finished);
      rows.set(id, row);
    }
    Object.assign(row, { name, detail, dirty: true });
    flush(row);
    if (!heartbeat) {
      heartbeat = setInterval(() => {
        for (const worker of rows.values()) { worker.dirty = true; flush(worker); }
      }, 60000);
      heartbeat.unref?.();
    }
    changed();
    return row;
  }
  function reconcile(ids) {
    for (const id of rows.keys()) if (!ids.has(id)) finish(id);
  }
  function schedule(refresh, delay) {
    clearTimeout(poll);
    poll = setTimeout(refresh, delay);
    poll.unref?.();
  }
  let observe;
  if (provider === 'edxeth') {
    // TUI launches may detach. Match a delivery to the child, never the batch tool ID.
    observe = event => {
      for (const child of edxethChildren(event)) {
        if (child.status === 'started') {
          const row = start(child.id, child.name, child.title);
          if (row) { row.file = child.sessionFile; row.childName = child.name; row.task = child.task; }
        } else finish(child.id);
      }
      const message = event.message, d = message?.details, row = rows.get(d?.id);
      if (!row) return;
      // A rejected watcher reports the original name and task, but no file.
      if (message.customType === 'subagent_result' && d.sessionFile === undefined && typeof d.error === 'string') {
        if (row.childName === d.name && typeof row.task === 'string' && row.task === d.task) finish(d.id);
        return;
      }
      if (row.file !== d.sessionFile) return;
      // A help ping ends the attempt without a later result. Its display name
      // can be a fallback, so prefer the exact child ID and session file.
      if (message.customType === 'subagent_ping' && (row.file || row.childName === d.name)
        || message.customType === 'subagent_result' && row.childName === d.name) finish(d.id);
    };
  } else if (provider === 'nicobailon') {
    let revision = 0, checking = false;
    async function refresh() {
      if (!current() || checking) return;
      checking = true;
      const version = revision;
      const snapshot = (await nicoStatus(pi, signal, {}))?.asyncSnapshot;
      checking = false;
      if (!current()) return;
      if (version !== revision) { schedule(refresh, 100); return; }
      if (snapshot?.version === 1 && Array.isArray(snapshot.runs)) {
        const ids = new Set();
        for (const run of snapshot.runs) {
          if (['queued', 'running'].includes(run.state)) {
            ids.add(run.id);
            start(run.id, run.agent || run.label, run.activity?.currentTool || run.label);
          } else finish(run.id);
        }
        if (snapshot.omitted?.runs === 0 && !snapshot.omitted.byteLimitExceeded) reconcile(ids);
        pending = false;
        changed();
      }
      if (rows.size || pending) schedule(refresh, 2500);
    }
    function invalidate() {
      revision++;
      pending = true;
      changed();
      schedule(refresh, 100);
    }
    listen('subagent:jobs-changed', invalidate);
    // A shared event bus also carries sibling sessions. Only the scoped status
    // snapshot can add or retire rows; notifications merely invalidate it.
    listen('subagent:async-started', invalidate);
    listen('subagent:async-complete', invalidate);
    observe = event => { if (event.toolName === 'subagent' && event.result?.details?.asyncId) invalidate(); };
    schedule(refresh, 100);
  } else if (provider === 'gotgenes') {
    // Capture the parent service once. Nested Pi sessions can replace its global symbol.
    const owner = globalThis[Symbol.for('@gotgenes/pi-subagents:service')];
    if (typeof owner?.listAgents !== 'function') return;
    function refresh() {
      if (!current() || owner.runtime?.getSessionInfo?.().parentSessionId !== session) return;
      const ids = new Set();
      for (const info of owner.listAgents()) {
        const record = owner.manager?.getRecord(info.id);
        if (record?.execution?.parentSession?.parentSessionId !== session) continue;
        if (info.status !== 'running' && info.status !== 'queued') continue;
        ids.add(info.id);
        start(info.id, info.type, info.description);
      }
      reconcile(ids);
      if (rows.size) schedule(refresh, 1200);
    }
    const update = () => queueMicrotask(refresh);
    for (const name of ['created', 'started', 'resuming', 'completed', 'failed', 'resumed', 'disposed']) listen(`subagents:${name}`, update);
    observe = event => { if (['Agent', 'subagent', 'subagent_resume'].includes(event.toolName)) update(); };
    update();
  } else {
    // Both Agent providers expose getRecord, not the manager's private listAgents.
    const owner = globalThis[Symbol.for('pi-subagents:manager')];
    if (typeof owner?.getRecord !== 'function') return;
    function refresh(id, info) {
      if (!current() || typeof id !== 'string') return;
      const record = owner.getRecord(id);
      const child = record ?? (provider === 'tintinweb' && (info?.parentAgentId || info?.workflowId) ? info : undefined);
      if (!child || child.saved || child.rootSessionId && child.rootSessionId !== session) return finish(id);
      if (child.status === 'running' || child.status === 'queued') start(id, child.type, child.description);
      else finish(id);
    }
    function check() {
      if (!current()) return;
      for (const id of rows.keys()) if (owner.getRecord(id)) refresh(id);
      pending = owner.hasRunning?.() === true;
      if (pending || rows.size) schedule(check, 1200);
      changed();
    }
    for (const name of ['created', 'started', 'completed', 'failed']) listen(`subagents:${name}`, info => {
      queueMicrotask(() => { refresh(info?.id, info); check(); });
    });
    listen('subagents:disposed', () => { pending = false; reconcile(new Set()); });
    observe = event => {
      if (event.toolName !== 'Agent') return;
      const id = event.result?.details?.agentId ?? event.args?.resume;
      queueMicrotask(() => { refresh(id); check(); });
    };
    check();
  }
  return {
    observe,
    busy: () => pending || rows.size > 0,
    async dispose() {
      lifetime.abort();
      clearTimeout(poll);
      reconcile(new Set());
      if (!draining.size) return;
      let timer;
      await Promise.race([Promise.all(draining), new Promise(resolve => {
        timer = setTimeout(resolve, SHUTDOWN_DEADLINE_MS);
        timer.unref?.();
      })]);
      clearTimeout(timer);
    },
  };
}

export default function wmuxExtension(pi) {
  const surface = process.env.WMUX_SURFACE_ID;
  // Outside wmux this file is inert. pi loads global extensions for every
  // session on the machine, including ones started from a plain terminal.
  if (process.env.WMUX !== "1" || !surface) return;
  const installed = wmuxExtension.config;
  const native = process.env.WMUX_NATIVE_PI === surface;
  if (installed ? process.env.WMUX_NATIVE_PI : !native) return;
  if (installed) {
    // Children may inherit the surface across processes, or get a separate bus
    // in the same process. A reload is allowed to reclaim the same PID.
    const owner = `${surface}:${process.pid}`;
    if (process.env.WMUX_PI_OWNER && process.env.WMUX_PI_OWNER !== owner) return;
    if (process.env.PI_SUBAGENT_PARENT_SESSION || process.env.PI_SUBAGENT_SESSION || process.env.PI_SUBAGENT_NAME) return;
    const claim = { surface, claimed: false };
    pi.events?.emit('wmux:pane-owner', claim);
    if (claim.claimed) return;
    process.env.WMUX_PI_OWNER = owner;
  }

  // Pi can't detect wmux's renderer. Prefer direct Kitty graphics because
  // fullscreen Pi suppresses iTerm2 images. Native Pi uses RPC instead.
  const multiplexed = process.env.TMUX || /^(tmux|screen)/.test(process.env.TERM ?? "");
  if (!native && !multiplexed) {
    process.env.PI_IMAGE_PROTOCOL ??= process.env.WMUX_PI_IMAGE_PROTOCOL === "kitty" ? "kitty" : "iterm2";
  }

  const reference = native && process.env.WMUX_PI_INSTRUCTIONS === '1' && process.env.WMUX_PI_REFERENCE;
  const instructions = reference ? [
    '# wmux',
    'This session is running inside wmux; no presence check is needed.',
    'The rules below are for the interactive pane owner. Delegated workers: return questions and results to your parent. Never report the parent’s state. Don’t ask the user directly or open visible UI unless explicitly delegated.',
    '- Use `wmux browser` when the user needs to see or interact with the page. For invisible checks use your usual tools. Honor the user’s explicit tool choice.',
    '- Open documents for user review with `wmux markdown` instead of dumping them into the terminal.',
    '- Pi subagents are tracked automatically. Use `wmux report-subagent` and `--done` only for other background workers.',
    `Before using wmux commands, read only the sections from “Browser” through “Subagents and background tasks” in \`${reference}\`. Skip terminal reporting instructions.`,
    '- Ask with `wmux_ask`. Posting is not an answer or approval. Do only independent work until WMUX answers arrive. RPC owns waiting state; do not manually report agent state.',
    'If wmux is unavailable, report the failure and use your normal tools.',
  ].join('\n') : installed?.instructions;
  const hooks = installed && (installed.hooks ?? true);
  const slot = Symbol.for('wmux:pi-owner');
  const instance = {};
  let active = false;
  if (installed) {
    pi.events?.on('wmux:pane-owner', request => {
      if (active && request?.surface === surface) request.claimed = true;
    });
    pi.on('session_start', (_, ctx) => {
      if (ctx.mode && ctx.mode !== 'tui' || globalThis[slot] && globalThis[slot] !== instance) return;
      globalThis[slot] = instance;
      active = true;
    });
    pi.on('session_shutdown', () => {
      if (globalThis[slot] === instance) delete globalThis[slot];
      if (!hooks) active = false;
    });
  }
  if (instructions) {
    pi.on("before_agent_start", (event) => {
      if (!native && !active) return;
      if (event.systemPromptOptions?.sections) {
        event.systemPromptOptions.sections.wmux = instructions;
      } else {
        return { systemPrompt: `${event.systemPrompt}\n\n${instructions}` };
      }
    });
  }
  if (!hooks) return;
  const on = (name, handler) => pi.on(name, (event, ctx) => active ? handler(event, ctx) : undefined);

  const runtime = resolveNodeRuntime();

  /** Bound CLI calls so a wedged wmux can't keep Pi alive or stall subsequent reports. */
  function wmux(args, { onExit = () => {} } = {}) {
    const cli = process.env.WMUX_CLI;
    // Leave room for Node startup and the CLI's four-second busy-pipe retry budget.
    const opts = { windowsHide: true, timeout: 6000 };
    try {
      // WMUX_CLI is always set alongside WMUX=1 by any wmux that installed this
      // file. Without it the only PATH entry on Windows is `wmux.cmd`, which
      // execFile cannot spawn without a shell — and a shell is exactly what
      // #154 keeps out of this path.
      if (!cli) {
        if (process.platform === "win32") {
          onExit(new Error('WMUX_CLI is not set'));
          return;
        }
        execFile('wmux', args, opts, onExit);
        return;
      }
      // wmux's own Electron binary is Node only with this set; without it the
      // same exe opens a second wmux window.
      if (runtime.electron) opts.env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
      execFile(runtime.file, [cli, ...args], opts, onExit);
    } catch (err) {
      onExit(err);
    }
  }

  // Pipe delivery can race across Pi instances. Main orders state by event time,
  // so a block cannot outlive its prompt and shutdown never queues behind it.
  let reporting = 0;
  const stateArgs = (...args) => ['report-agent', '--surface', surface, '--provider', 'pi', '--seq', String(nextSeq()), ...args];
  function report(...args) {
    reporting++;
    wmux(stateArgs(...args), { onExit() { reporting--; } });
  }
  function finalReport(args) {
    return new Promise(resolve => {
      const deadline = setTimeout(resolve, SHUTDOWN_DEADLINE_MS);
      deadline.unref?.();
      wmux(args, { onExit() { clearTimeout(deadline); resolve(); } });
    });
  }

  let lastActivityPing = 0;

  /** The file this instance last reported successfully; a repeat sends nothing. */
  let reportedFile = null;
  /** A report in flight, so a burst of turn ends is one spawn. */
  let reportingFile = null;

  /**
   * Tell wmux which session file this pane is on, once it exists. A failed
   * call is retried at the next opportunity rather than remembered as sent.
   */
  const reportSession = (ctx) => {
    const file = sessionFileOnDisk(ctx);
    if (!file || file === reportedFile || file === reportingFile) return;
    reportingFile = file;
    const args = ["report-session", file, "--provider", "pi", "--seq", String(nextSeq()), "--surface", surface];
    wmux(args, {
      onExit: (error) => {
        if (reportingFile === file) reportingFile = null;
        if (!error) reportedFile = file;
      },
    });
  };

  /**
   * Unconditional, with no "am I currently blocked?" flag guarding it.
   *
   * Such a flag is the obvious optimisation and it is the wrong trade here. It
   * is per-EXTENSION-INSTANCE state, and pi rebinds extensions across `/new`,
   * `/resume`, `/fork` and `/reload` — so the instance asked to clear a block is
   * not always the instance that declared it, and a `false` it merely inherited
   * by being new makes the clear silently no-op. The pane then reads "Needs you"
   * for the rest of the session, which is the single worst failure this whole
   * feature can have: it is the state the sidebar exists to surface, so a stuck
   * one makes every other pane's indicator untrustworthy too.
   *
   * What the flag would buy is one extra CLI spawn per user prompt. Everywhere
   * else it would fire, the block is real: ui_prompt_end only follows a
   * ui_prompt_start (pi emits it from a `finally`), so nothing there is wasted.
   */
  const clearBlocked = () => report("--unblocked");

  const sendMetadata = (ctx) => {
    const args = metadataArgs(ctx);
    if (args) wmux(["report-metadata", "--surface", surface, ...args]);
  };

  // ── Run state ──────────────────────────────────────────────────────────────

  let workers, timer, context;
  let pending = false, settled = true, promptOpen = false;
  function scheduleCompletion() {
    clearTimeout(timer);
    if (!active || !pending || !settled || promptOpen || workers?.busy()) return;
    timer = setTimeout(() => {
      if (context?.isIdle?.() === false || context?.hasPendingMessages?.() || workers?.busy()) return;
      if (reporting) { scheduleCompletion(); return; }
      pending = false;
      report('--notify', 'finished');
    }, 1500);
    timer.unref?.();
  }
  on('before_agent_start', (event, ctx) => {
    // Delivery turns extend an existing request, never arm a second alert.
    if (event.messageType === 'user') pending = true;
    context = ctx;
    settled = false;
    clearTimeout(timer);
  });
  on("agent_start", async (_event, ctx) => {
    settled = promptOpen = false;
    clearTimeout(timer);
    report('--unblocked', '--run-depth', '1');
    sendMetadata(ctx);
  });

  // agent_end is deliberately NOT handled: pi may still retry, compact or drain
  // queued follow-ups after it, and calling the pane idle there makes the
  // sidebar flicker through "idle" in the middle of work that is still running.
  on("agent_settled", async (event, ctx) => {
    context = ctx;
    settled = true;
    if (event.aborted) pending = false;
    scheduleCompletion();
    report("--run-depth", "0");
    sendMetadata(ctx);
    reportSession(ctx);
  });

  // ── Parked on a human ──────────────────────────────────────────────────────

  on("ui_prompt_start", async (event) => {
    clearTimeout(timer);
    report(...(promptOpen ? [] : ['--notify', 'input']), '--blocked', promptReason(event).replace(/^--/, ' --'));
    promptOpen = true;
  });

  on("ui_prompt_end", async () => {
    promptOpen = false;
    clearBlocked();
    scheduleCompletion();
  });

  // ── Activity, so the sidebar can say what it is doing ──────────────────────

  // A steer can become a user message inside a delivery turn, without a new run.
  on('message_start', event => { if (event.message?.role === 'user') pending = true; });
  on('message_end', event => workers?.observe(event));
  on("tool_execution_start", async (event) => {
    workers?.observe(event);
    const now = Date.now();
    if (now - lastActivityPing < ACTIVITY_THROTTLE_MS) return;
    lastActivityPing = now;
    const tool = typeof event?.toolName === "string" ? event.toolName : "";
    const args = ["agent-activity", "--surface", surface, "--active"];
    if (tool) args.push("--tool", tool);
    wmux(args);
  });

  on("tool_execution_end", async (event) => {
    workers?.observe(event);
    const tool = typeof event?.toolName === "string" ? event.toolName : "";
    if (!tool || READ_ONLY_TOOLS.has(tool)) return;
    // Feeds the explorer's diff rollup the same way Claude Code's PostToolUse
    // hook does. Coalesced downstream per cwd (#141).
    wmux(["hook", "--event", "PostToolUse", "--tool", tool]);
  });

  // The first turn_end of a new session is the first moment its file exists.
  on("turn_end", async (_event, ctx) => {
    sendMetadata(ctx);
    reportSession(ctx);
  });

  on("model_select", async (_event, ctx) => {
    sendMetadata(ctx);
  });

  // ── Session boundaries ─────────────────────────────────────────────────────

  on("session_start", async (_event, ctx) => {
    workers = trackWorkers(pi, ctx, (args, opts) => wmux([...args, '--surface', surface], opts), scheduleCompletion);
    // A restored or switched session starts idle: state it, rather than letting
    // whatever the previous session declared stand.
    report('--unblocked', '--run-depth', '0');
    sendMetadata(ctx);
    // A resumed or forked session already has its file; a new one does not,
    // and reports after its first turn instead.
    reportSession(ctx);
  });

  on("session_shutdown", async (event, ctx) => {
    active = pending = false;
    clearTimeout(timer);
    const cleanup = workers?.dispose();
    const reason = typeof event?.reason === "string" ? event.reason : "quit";
    // A reload may disable hooks or remove the extension. Clear its live state
    // without releasing the session file used by the existing restore feature.
    if (reason !== 'quit') {
      await Promise.all([cleanup, finalReport(stateArgs('--run-depth', '0', '--unblocked'))]);
      return;
    }
    // A pi release, not `--run-depth 0`: the pane stops having a declared
    // agent at all, so the sidebar falls back to the shell's own state rather
    // than showing a pi that is gone as "idle" forever. wmux refuses it while
    // wmux itself is quitting, so a pi killed by that keeps its handle.
    const args = ["release-agent", "--surface", surface, "--provider", "pi", "--reason", reason];
    const file = namedSessionFile(ctx);
    if (file) args.push("--session", file);
    args.push("--seq", String(nextSeq()));
    await Promise.all([cleanup, finalReport(args)]);
  });
}

/**
 * Reachable by wmux's own test suite.
 *
 * A property on the factory rather than extra exports. pi imports only the
 * default (`jiti.import(path, { default: true })`) so extra exports would in
 * fact be harmless here — but the OpenCode loader calls EVERY export as a
 * plugin factory and took OpenCode down at startup when this file's sibling did
 * it (#191), and "harmless in this host" is not a property worth relying on
 * twice.
 */
wmuxExtension.__wmuxInternals = {
  resolveNodeRuntime,
  promptReason,
  modelLabel,
  metadataArgs,
  sessionFileOnDisk,
  nextSeq,
  READ_ONLY_TOOLS,
  METADATA_TTL_MS,
};
