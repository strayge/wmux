/**
 * Claude Code integration: injects wmux's instructions into
 * `~/.claude/CLAUDE.md` and configures hooks in `~/.claude/settings.json`.
 * Browser automation uses wmux's private browser CLI, never agent MCP config.
 *
 * Since #386 the instructions are a SKILL, `~/.claude/skills/wmux/SKILL.md`,
 * built by `buildSkillFile` from the same `readRenderedInstructions` text, and
 * CLAUDE.md keeps only `buildContextStub`: the `wmux ping` check, the moments
 * to load the skill, and the SKILL.md's absolute path for readers that load
 * CLAUDE.md but not skills (Grok compat). The stub replaces the full block ONLY
 * when the skill is on disk and carries `SKILL_OWNER_MARKER`; a user's own
 * `skills/wmux` is never touched and keeps the full block inline. Other agents
 * (OpenCode, Kiro, pi, omp, Qwen) still get the full block.
 *
 * Deprecated orchestrator and browser MCP entries left by older releases are untouched.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readIntegrationFile, writeIntegrationFile } from './integration-file';
import { integrationT } from './agent-integration-i18n';
import {
  SKILL_OWNER_MARKER,
  buildContextStub,
  buildSkillFile,
  getCliBinDirForInstructions,
  readRenderedInstructions,
} from './agent-instructions';

const START_MARKER = '<!-- wmux:start';
const END_MARKER = '<!-- wmux:end -->';


export function getClaudeHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
}

export function getClaudeMdPath(): string {
  return path.join(getClaudeHome(), 'CLAUDE.md');
}

/** An H1 that opens a block wmux wrote before it delimited them with markers. */
const LEGACY_HEADING = /^#\s+[ws]mux\s*$/;
/** Text only wmux's own block contains — a user's `# wmux` notes must survive. */
const LEGACY_SIGNATURES = [
  /You are running inside [ws]mux/,
  /^[ws]mux browser open <url>/m,
];

/**
 * Remove copies of the wmux block that predate the markers (and the smux-era
 * name), so the managed section is the only one left.
 *
 * Early versions appended the block with no `<!-- wmux:start -->` around it.
 * Splicing keys off the FIRST marker pair, so those copies were never updated
 * and never removed: they accumulate, one per rename or marker change, and are
 * loaded into every session on the machine forever. The file this was found on
 * carried six — five `# wmux`, one `# smux` — several contradicting each other
 * about the CLI's own name.
 *
 * Only a `# wmux` / `# smux` H1 whose body carries one of wmux's own sentences
 * is taken. Fenced code is tracked so a `# Title` inside an example cannot end
 * a span early, and the managed block is excluded from the scan entirely — it
 * has the same heading and is handled by the markers.
 */
export function stripLegacyBlocks(content: string): string {
  if (hasIncompleteWmuxBlock(content)) return content;
  if (!/^#\s+[ws]mux\s*$/m.test(content) && !content.includes(START_MARKER)) return content;
  const managed = managedSpan(content);
  if (managed) {
    return collapse(
      stripLegacyBlocks(content.substring(0, managed.start))
      + content.substring(managed.start, managed.end)
      + stripLegacyBlocks(dropMarkedBlocks(content.substring(managed.end))),
    );
  }
  return collapse(dropLegacySections(content.split('\n')).join('\n'));
}

/**
 * Remove every complete `<!-- wmux:start … <!-- wmux:end -->` pair.
 *
 * Applied only to what follows the FIRST pair — the one block that is managed.
 * This used to recurse with stripLegacyBlocks, which treated each later pair as
 * managed in turn and so protected every one of them: a machine that had lived
 * through a few marker revisions carried six stale copies of wmux's block,
 * MARKED, that no launch would ever remove — each loaded into every Claude
 * session as instructions contradicting the current one (found while working
 * #282, which is about another app named wmux; that app writes no CLAUDE.md
 * block, so these markers are only ever wmux's own). An unterminated start is
 * left alone: without its end there is no telling where the user's text resumes.
 */
function dropMarkedBlocks(content: string): string {
  let out = content;
  for (let start = out.indexOf(START_MARKER); start !== -1; start = out.indexOf(START_MARKER, start)) {
    const end = out.indexOf(END_MARKER, start);
    if (end === -1) break;
    out = out.substring(0, start) + out.substring(end + END_MARKER.length);
  }
  return out;
}

/** The marker-delimited block, which the scan must leave alone. */
function managedSpan(content: string): { start: number; end: number } | null {
  const start = content.indexOf(START_MARKER);
  if (start === -1) return null;
  const end = content.indexOf(END_MARKER, start);
  return end === -1 ? null : { start, end: end + END_MARKER.length };
}

/** Unpaired or nested markers cannot establish a safe span to replace. */
export function hasIncompleteWmuxBlock(content: string): boolean {
  let open = false;
  for (const match of content.matchAll(/<!-- wmux:start[^\r\n<]*?-->|<!-- wmux:start|<!-- wmux:end -->/g)) {
    if (match[0] === END_MARKER) {
      if (!open) return true;
      open = false;
    } else {
      if (open || !/^<!-- wmux:start(?:\s|-->)/.test(match[0]) || !match[0].endsWith('-->')) return true;
      open = true;
    }
  }
  return open;
}

const isFence = (line: string): boolean => line.trimStart().startsWith('```');

/** Index just past the section opened at `from`: the next unfenced H1, or EOF. */
function sectionEnd(lines: string[], from: number): number {
  let end = from + 1;
  let fenced = false;
  while (end < lines.length) {
    if (isFence(lines[end])) fenced = !fenced;
    else if (!fenced && /^#\s+\S/.test(lines[end])) break;
    end++;
  }
  return end;
}

function dropLegacySections(lines: string[]): string[] {
  const kept: string[] = [];
  let inFence = false;
  let i = 0;
  while (i < lines.length) {
    if (isFence(lines[i])) inFence = !inFence;
    const end = !inFence && LEGACY_HEADING.test(lines[i]) ? sectionEnd(lines, i) : -1;
    if (end !== -1 && LEGACY_SIGNATURES.some((re) => re.test(lines.slice(i, end).join('\n')))) {
      i = end;
      continue;
    }
    kept.push(lines[i]);
    i++;
  }
  return kept;
}

/** Removal leaves gaps behind; three or more blank lines become one break. */
function collapse(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n');
}

/**
 * Ensures the user's global ~/.claude/CLAUDE.md contains the wmux section.
 * - Creates CLAUDE.md only inside an existing Claude configuration directory
 * - Inserts the wmux block if not present
 * - Updates the wmux block if it's outdated
 * - Drops marker-less copies left by older versions (they are ours, and stale)
 * - Never touches content outside the <!-- wmux:start --> / <!-- wmux:end --> markers
 */
export function ensureClaudeContext(): void {
  try {
    if (!fs.existsSync(getClaudeHome())) return;
    // Rendered rather than read: the block carries this install's absolute CLI
    // path, so a session that wmux did not spawn (and therefore has no `wmux`
    // on PATH) can still tell "not running" from "not reachable" — issue #158.
    const fullBlock = readRenderedInstructions();
    if (fullBlock === null) return;
    // The skill holds the guidance and CLAUDE.md keeps a stub (issue #386) —
    // but only once the skill is really on disk and really ours. Otherwise the
    // full block stays inline, as before: a stub pointing at nothing is worse
    // than the 118 lines it replaced.
    const wmuxBlock = ensureClaudeSkill(fullBlock)
      ? buildContextStub(getCliBinDirForInstructions(), getClaudeSkillPath())
      : fullBlock;
    const claudeMdPath = getClaudeMdPath();

    if (!fs.existsSync(claudeMdPath)) {
      // No CLAUDE.md yet — create with just the wmux block
      writeIntegrationFile(claudeMdPath, wmuxBlock);
      console.log('[wmux] Created ~/.claude/CLAUDE.md with wmux context');
      return;
    }

    // CLAUDE.md exists — check for existing wmux block
    const raw = fs.readFileSync(claudeMdPath, 'utf-8');
    if (hasIncompleteWmuxBlock(raw)) return;
    const existing = stripLegacyBlocks(raw);
    const startIdx = existing.indexOf(START_MARKER);
    const endIdx = existing.indexOf(END_MARKER);

    if (startIdx === -1) {
      // No wmux block — append it
      if (existing.trim() === '') {
        writeIntegrationFile(claudeMdPath, wmuxBlock);
      } else {
        const separator = existing.endsWith('\n') ? '\n' : '\n\n';
        writeIntegrationFile(claudeMdPath, existing + separator + wmuxBlock);
      }
      console.log('[wmux] Appended wmux context to ~/.claude/CLAUDE.md');
      return;
    }

    if (endIdx === -1) return;

    // Both markers found — replace the block
    const currentBlock = existing.substring(startIdx, endIdx + END_MARKER.length);
    if (currentBlock.trim() === wmuxBlock.trim() && existing === raw) {
      // Already up to date, and nothing stale left beside it
      return;
    }

    const before = existing.substring(0, startIdx);
    const after = existing.substring(endIdx + END_MARKER.length);
    writeIntegrationFile(claudeMdPath, before + wmuxBlock + after);
    console.log('[wmux] Updated wmux context in ~/.claude/CLAUDE.md');
  } catch (err) {
    console.warn('[wmux] Failed to update Claude context:', err);
  }
}

/**
 * Remove the marker-delimited wmux block from a CLAUDE.md-style document,
 * leaving everything the user wrote (issue #132). Pure, so the marker
 * arithmetic is testable without touching a real home directory.
 *
 * Returns `null` when there is nothing to remove, so callers can skip the write
 * entirely rather than rewriting a file they did not change. Incomplete or
 * nested markers leave the file alone: its boundaries are ambiguous. The
 * blank lines that joined the block to its surroundings are
 * collapsed so removal doesn't leave a growing gap behind.
 */
export function stripWmuxBlock(content: string): string | null {
  if (hasIncompleteWmuxBlock(content)) return null;
  const startIdx = content.indexOf(START_MARKER);
  if (startIdx === -1) return null;
  const endIdx = content.indexOf(END_MARKER, startIdx);
  const before = content.substring(0, startIdx);
  // Stale duplicates after it go too — an uninstall that leaves copies of the
  // block behind has not uninstalled (see dropMarkedBlocks).
  const after = endIdx === -1 ? '' : collapse(dropMarkedBlocks(content.substring(endIdx + END_MARKER.length)));
  const joined = before.trimEnd() + (after.trim() ? '\n\n' + after.trimStart() : '');
  return joined.trim() ? joined.trimEnd() + '\n' : '';
}

/**
 * Delete wmux's block from ~/.claude/CLAUDE.md. When the file consisted of
 * nothing but that block — i.e. wmux created it — the file itself is removed,
 * since leaving an empty CLAUDE.md behind is still a file the user never asked
 * for.
 */
export function removeClaudeContext(): void {
  removeClaudeSkill();
  try {
    const claudeMdPath = getClaudeMdPath();
    if (!fs.existsSync(claudeMdPath)) return;
    const stripped = stripWmuxBlock(fs.readFileSync(claudeMdPath, 'utf-8'));
    if (stripped === null) return; // no wmux block — nothing of ours to take back
    if (stripped === '') fs.unlinkSync(claudeMdPath);
    else fs.writeFileSync(claudeMdPath, stripped, 'utf-8');
    console.log('[wmux] Removed wmux context from ~/.claude/CLAUDE.md');
  } catch (err) {
    console.warn('[wmux] Failed to remove Claude context:', err);
  }
}

export function getClaudeSkillPath(): string {
  return path.join(getClaudeHome(), 'skills', 'wmux', 'SKILL.md');
}

const isOurSkill = (content: string): boolean => content.includes(SKILL_OWNER_MARKER);

/**
 * Write wmux's guidance as `~/.claude/skills/wmux/SKILL.md` (issue #386).
 * Returns whether the skill on disk is now ours and current. A SKILL.md there
 * without our marker is the user's own skill of the same name: it is left
 * exactly as it is, and the caller falls back to the inline block.
 */
export function ensureClaudeSkill(renderedBlock: string): boolean {
  try {
    const skillPath = getClaudeSkillPath();
    const wanted = buildSkillFile(renderedBlock);
    if (fs.existsSync(skillPath)) {
      const current = fs.readFileSync(skillPath, 'utf-8');
      if (!isOurSkill(current)) return false;
      if (current === wanted) return true;
    }
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, wanted, 'utf-8');
    return true;
  } catch (err) {
    console.warn('[wmux] Failed to write the wmux skill:', err);
    return false;
  }
}

/** The inverse: our SKILL.md, then its folder if nothing else is in it. */
export function removeClaudeSkill(): void {
  try {
    const skillPath = getClaudeSkillPath();
    if (!fs.existsSync(skillPath) || !isOurSkill(fs.readFileSync(skillPath, 'utf-8'))) return;
    fs.unlinkSync(skillPath);
    const dir = path.dirname(skillPath);
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    console.log('[wmux] Removed the wmux skill from ~/.claude/skills');
  } catch (err) {
    console.warn('[wmux] Failed to remove the wmux skill:', err);
  }
}

const isRecord = (value: any): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Only complete command spellings wmux has generated establish ownership. */
export function isWmuxHookCommand(command: unknown): boolean {
  if (typeof command !== 'string' || command.includes('`') || command.includes('$(')) return false;
  const args = '(?:Bash|PowerShell|Read|Write|Edit|Grep|Glob|Agent|WebSearch|WebFetch|Skill|Task|--event (?:Notification|Stop|SubagentStop|SubagentStart|SessionStart|UserPromptSubmit|PreToolUse|SessionEnd|StopCancelled|StopFailure))';
  const native = new RegExp('^node (?:"(?:[^"\\r\\n]*[/\\\\])?wmux-(?:hook\\.js|qwen-hook\\.cjs)"|(?:[^\\s";&|<>]*[/\\\\])?wmux-(?:hook\\.js|qwen-hook\\.cjs)) ' + args + '(?: --provider qwen)?(?: 2>/dev/null \\|\\| true)?$');
  const helper = '${WMUX_BASH_SCRIPT%/*}/wmux-hook-wsl.sh';
  const prefix = `[ ! -f "${helper}" ] || sh "${helper}" `;
  return native.test(command) || (command.startsWith(prefix) && new RegExp('^' + args + '$').test(command.slice(prefix.length)));
}

/** Local launch can read symlinked settings, but must never edit their target. */
export function claudePluginIssue(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = getClaudeHome(env);
  if (!path.isAbsolute(home)) return integrationT()('settings.agents.detail.claudeAbsolute');
  const file = path.join(home, 'settings.json');
  try {
    const settings = JSON.parse(readIntegrationFile(file, true) ?? '{}');
    if (!isRecord(settings) || (settings.hooks !== undefined && !isRecord(settings.hooks))) throw new Error();
    if (settings.disableAllHooks === true) return integrationT()('settings.agents.detail.claudeDisabled').replace('{file}', () => file);
    for (const entries of Object.values(settings.hooks ?? {})) {
      if (!Array.isArray(entries)) throw new Error();
      if (entries.some(entry => Array.isArray(entry?.hooks) && entry.hooks.some((hook: any) =>
        hook?.type === 'command' && isWmuxHookCommand(hook.command)))) return integrationT()('settings.agents.detail.claudeExisting').replace('{file}', () => file);
    }
  } catch { return integrationT()('settings.agents.detail.claudeVerify').replace('{file}', () => file); }
}

function getSettingsPath(): string {
  return path.join(getClaudeHome(), 'settings.json');
}

/** Tools tracked via PostToolUse hooks for the sidebar/diff view. */
// PowerShell is Claude Code's other shell tool; like Bash it can run in the
// background, and its PostToolUse is where that is reported (issue #276).
const TRACKED_TOOLS = ['Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'Agent', 'WebSearch', 'WebFetch', 'Skill'];

/** Remove owned handlers, not their matcher or any neighbouring user handler. */
const stripWmux = (entries: any): any[] =>
  (Array.isArray(entries) ? entries : []).flatMap((entry: any) => {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) return [entry];
    const hooks = entry.hooks.filter((hook: any) =>
      !isRecord(hook) || hook.type !== 'command' || !isWmuxHookCommand(hook.command));
    if (hooks.length === entry.hooks.length) return [entry];
    return hooks.length ? [{ ...entry, hooks }] : [];
  });

/**
 * The hook arrays wmux installs into, and therefore the ones it may remove from.
 *
 * The first four are the original set (issue #128). The four added for issue
 * #151 are the *opening* half of the lifecycle: without them the only thing
 * wmux ever heard was work ending, so a turn spent thinking, or one spent inside
 * a single long command, read as `idle` from start to finish.
 *
 * Anything added here must also be added to removeWmuxHooks' reach — which is
 * this same list — or declining the integration would leave orphans behind
 * (issue #132).
 */
const WMUX_HOOK_EVENTS = [
  'PostToolUse', 'Notification', 'Stop', 'SubagentStop',
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd',
  'SubagentStart',
] as const;

/**
 * Inverse of {@link applyWmuxHooks}: returns a settings object with every wmux
 * hook entry removed and every user hook left alone (issue #132).
 *
 * A hook array that ends up empty is deleted rather than left as `[]`, and a
 * `hooks` object with nothing left in it goes too — so declining the
 * integration restores the file to something indistinguishable from one wmux
 * had never touched, instead of leaving its footprints behind as empty shells.
 */
export function removeWmuxHooks(settings: any): any {
  if (!isRecord(settings)) return settings;
  const next = { ...settings };
  if (!isRecord(next.hooks)) return next;
  const hooks = { ...next.hooks };
  let changed = false;
  for (const event of WMUX_HOOK_EVENTS) {
    if (!(event in hooks) || !Array.isArray(hooks[event])) continue;
    const kept = stripWmux(hooks[event]);
    if (kept.length === hooks[event].length && kept.every((entry, index) => entry === hooks[event][index])) continue;
    changed = true;
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!changed) return settings;
  if (Object.keys(hooks).length === 0) delete next.hooks;
  else next.hooks = hooks;
  return next;
}

/**
 * Pure builder for the wmux hook blocks. Given the parsed settings object and
 * the absolute path to wmux-hook.js, returns a new settings object whose
 * `hooks` contains fresh wmux PostToolUse/Notification/Stop/SubagentStop
 * entries, with any prior wmux entries replaced and all non-wmux (user) hooks
 * preserved. Extracted so the merge logic is unit-testable without touching
 * the fs (issue #53).
 */
export function applyWmuxHooks(settings: any, hookScript: string): any {
  // PostToolUse passes the tool name as a positional arg; Notification/Stop
  // pass an --event flag so the helper reports an event type instead.
  //
  // Bare `node …` — not `2>/dev/null || true`. The helper already exits 0
  // when the pipe is absent, so the shell wrapper never kept a downed wmux
  // from blocking the agent. It DID break every consumer that is not bash:
  // Grok (and anything else that honours ~/.claude/settings.json) runs these
  // commands in PowerShell on Windows, where `>/dev/null` is Out-File of
  // `C:\dev\null` and every hook fails with exit 1. Claude Code on Windows
  // may still use Git Bash, so a PowerShell-only spelling (`2>$null`) is
  // equally wrong. No redirect is valid in bash, cmd and pwsh.
  return applyWmuxHookCommands(settings, {
    tool: (tool) => `node "${hookScript}" ${tool}`,
    event: (event) => wmuxEventHookCommand(hookScript, event),
  });
}

/**
 * How a wmux hook entry's command is spelled: one per tracked tool
 * (PostToolUse) and one per lifecycle event. Removal recognises complete owned
 * invocation shapes, never a command merely containing a hook-like name.
 */
export interface WmuxHookCommands {
  tool: (tool: string) => string;
  event: (event: string) => string;
}

/**
 * {@link applyWmuxHooks} with the command spelling left to the caller. The
 * entries, their events, matchers and `async` flags are the same on every host;
 * only how the helper is started differs. A WSL distro starts it through
 * interop (wsl-claude-hooks.ts, #428).
 */
export function applyWmuxHookCommands(settings: any, commands: WmuxHookCommands): any {
  if (!isRecord(settings) || (settings.hooks !== undefined && !isRecord(settings.hooks))) return settings;
  if (WMUX_HOOK_EVENTS.some(event => settings.hooks?.[event] !== undefined && !Array.isArray(settings.hooks[event]))) return settings;
  const next = { ...settings };
  next.hooks = { ...(next.hooks || {}) };
  const makeToolCmd = commands.tool;
  const makeEventCmd = commands.event;

  // The per-tool-call hooks run in the BACKGROUND. Every wmux hook is a pure
  // observer: it reports to the pipe and never blocks a tool or injects
  // context, so there is nothing for Claude Code to wait on — and it did wait,
  // a measured 125-145 ms per hook process (Git Bash wrapper + node boot + the
  // pipe round trip) on the critical path of EVERY tool call. `async: true` is
  // honoured since Claude Code 2.1.x; older versions ignore the field.
  //
  // Ordering is not a concern: each report carries the wall-clock it fired at,
  // and agent-state.ts drops a report older than the one it already accepted,
  // so a slow PostToolUse landing after the Stop it preceded cannot resurrect a
  // finished turn (issue #151). SessionStart, Stop and SessionEnd stay
  // synchronous: they fire once per turn or session, and SessionEnd runs while
  // the process is leaving.
  const ASYNC = { async: true } as const;

  // PostToolUse — one entry per tracked tool for specific sidebar tracking.
  next.hooks.PostToolUse = [
    ...stripWmux(next.hooks.PostToolUse),
    ...TRACKED_TOOLS.map(tool => ({
      matcher: tool,
      hooks: [{ type: 'command', command: makeToolCmd(tool), ...ASYNC }],
    })),
  ];

  // Notification — Claude Code is asking for input/permission (waiting on you).
  next.hooks.Notification = [
    ...stripWmux(next.hooks.Notification),
    { hooks: [{ type: 'command', command: makeEventCmd('Notification') }] },
  ];

  // Stop — Claude Code finished its turn and is back at the prompt.
  next.hooks.Stop = [
    ...stripWmux(next.hooks.Stop),
    { hooks: [{ type: 'command', command: makeEventCmd('Stop') }] },
  ];

  // SubagentStop — one parallel subagent finished (drives sidebar agent lines).
  next.hooks.SubagentStop = [
    ...stripWmux(next.hooks.SubagentStop),
    { hooks: [{ type: 'command', command: makeEventCmd('SubagentStop') }] },
  ];

  // SubagentStart — a subagent was spawned (issue #272). Its `agent_id` is what
  // lets the sidebar keep a BACKGROUND subagent's line alive after the parent's
  // Stop, and end exactly that line on its own SubagentStop. Async: the line is
  // display only, and a subagent launch should not wait on node booting.
  next.hooks.SubagentStart = [
    ...stripWmux(next.hooks.SubagentStart),
    { hooks: [{ type: 'command', command: makeEventCmd('SubagentStart'), ...ASYNC }] },
  ];

  // ── Turn-opening events (issue #151) ───────────────────────────────────────
  // Everything above reports work FINISHING. These report it starting, which is
  // the difference between a sidebar you can read at a glance and one that says
  // "Idle" through the whole first half of every turn.

  // SessionStart — Claude Code launched, resumed, /clear'd or /compact'd. Marks
  // the pane a known agent session at depth 0, so a brand-new session reads
  // "Idle" instead of borrowing the shell's "Running" (claude is a foreground
  // command, so the shell says running for the session's whole life).
  next.hooks.SessionStart = [
    ...stripWmux(next.hooks.SessionStart),
    { hooks: [{ type: 'command', command: makeEventCmd('SessionStart') }] },
  ];

  // UserPromptSubmit — the human just sent a message: the turn is in flight, and
  // anything the pane was waiting to be told, it has now been told.
  next.hooks.UserPromptSubmit = [
    ...stripWmux(next.hooks.UserPromptSubmit),
    { hooks: [{ type: 'command', command: makeEventCmd('UserPromptSubmit'), ...ASYNC }] },
  ];

  // PreToolUse — a tool is starting. Deliberately matcher-less, unlike
  // PostToolUse: PostToolUse is per-tool because it drives the sidebar's tool
  // LABEL and the diff view, which only make sense for the tracked tools. This
  // one drives "is anything happening at all", and a turn spent entirely in
  // untracked tools is still a turn. The helper reads the tool name off stdin.
  next.hooks.PreToolUse = [
    ...stripWmux(next.hooks.PreToolUse),
    { hooks: [{ type: 'command', command: makeEventCmd('PreToolUse'), ...ASYNC }] },
  ];

  // SessionEnd — Claude Code exited but the shell lives on. Releases the pane so
  // it stops claiming any agent state at all, rather than freezing on whatever
  // it last said.
  next.hooks.SessionEnd = [
    ...stripWmux(next.hooks.SessionEnd),
    { hooks: [{ type: 'command', command: makeEventCmd('SessionEnd') }] },
  ];

  return next;
}

/**
 * The command line a lifecycle hook entry runs. Shared with grok-context.ts,
 * whose hook file has to carry these exact bytes: Grok dedupes a hook it finds
 * in both ~/.grok/hooks and ~/.claude/settings.json only when the command
 * strings are identical.
 */
export function wmuxEventHookCommand(hookScript: string, event: string): string {
  return `node "${hookScript}" --event ${event}`;
}

/**
 * Absolute, forward-slashed path to the hook helper OUTSIDE the ASAR.
 * __dirname is inside app.asar when packaged — Node.js outside Electron can't
 * read ASAR files, so we use the standalone copy in resources/cli/.
 */
export function getHookScriptPath(): string {
  let hookScript: string;
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) {
      hookScript = path.join(process.resourcesPath, 'cli', 'wmux-hook.js');
    } else {
      hookScript = path.resolve(path.join(__dirname, '../../resources/cli/wmux-hook.js'));
    }
  } catch {
    hookScript = path.resolve(path.join(__dirname, '../../resources/cli/wmux-hook.js'));
  }
  return hookScript.split(path.sep).join('/');
}

/**
 * Ensures Claude Code's ~/.claude/settings.json has the wmux hooks:
 *  - PostToolUse   → drives the sidebar/diff view (tool activity)
 *  - Notification  → fires a wmux notification when the agent needs input/permission
 *  - Stop          → fires a wmux notification when the agent finishes its turn
 *  - SubagentStop  → fires when one parallel subagent finishes (sidebar agent lines)
 *  - SessionStart  → the pane is now an agent session, idle (issue #151)
 *  - UserPromptSubmit → the human replied: turn started, block over (issue #151)
 *  - PreToolUse    → a tool started, so long tools don't read as idle (issue #151)
 *  - SessionEnd    → Claude Code exited; release the pane (issue #151)
 * Uses absolute CLI paths (not env var). Never touches non-wmux hook entries
 * (issue #53): existing user hooks in each array are preserved.
 */
export function ensureClaudeHooks(): void {
  try {
    const settingsPath = getSettingsPath();
    if (!fs.existsSync(getClaudeHome())) return;
    const settings = JSON.parse(readIntegrationFile(settingsPath) ?? '{}');
    const updated = applyWmuxHooks(settings, getHookScriptPath());
    const next = JSON.stringify(updated, null, 2);
    if (next === JSON.stringify(settings, null, 2)) return;
    writeIntegrationFile(settingsPath, next);
    console.log(`[wmux] Configured ${WMUX_HOOK_EVENTS.join('/')} hooks in ~/.claude/settings.json`);
  } catch (err) {
    console.warn('[wmux] Failed to update Claude hooks:', err);
  }
}

/** Take wmux's hooks back out of ~/.claude/settings.json, leaving user hooks (issue #132). */
export function removeClaudeHooks(): void {
  try {
    const settingsPath = getSettingsPath();
    if (!fs.existsSync(settingsPath)) return;
    const raw = fs.readFileSync(settingsPath, 'utf-8');
    let settings: any;
    try { settings = JSON.parse(raw); } catch { return; }

    const updated = removeWmuxHooks(settings);
    // Preserve the original formatting and mtime when no hooks changed.
    const next = JSON.stringify(updated, null, 2);
    if (next === JSON.stringify(settings, null, 2)) return;
    fs.writeFileSync(settingsPath, next, 'utf-8');
    console.log('[wmux] Removed wmux hooks from ~/.claude/settings.json');
  } catch (err) {
    console.warn('[wmux] Failed to remove Claude hooks:', err);
  }
}

/**
 * The bundled wmux-orchestrator plugin, DEPRECATED in 2.12.0 (issue #239).
 *
 * wmux used to copy `resources/wmux-orchestrator/` into Claude Code's plugin
 * cache and hand-write `~/.claude/plugins/installed_plugins.json` to register
 * it. That never worked, and #239 is the careful report of why: the file uses a
 * v2 schema — `{ version: 2, plugins: { "<plugin>@<marketplace>": [ … ] } }` —
 * and wmux wrote its entry at the TOP LEVEL, as an object rather than an array,
 * under a cache layout (`cache/<plugin>/<version>`) that is not Claude's
 * (`cache/<marketplace>/<plugin>/<version>`) either. Claude Code therefore never
 * listed the plugin, never loaded its skills or commands, and marked the copied
 * tree `.orphaned_at` for garbage collection — while `enabledPlugins` said
 * `true` and wmux logged a successful install.
 *
 * The obvious repair is to ship a real local marketplace and register through a
 * supported path, and that is the right fix for a plugin worth keeping. This one
 * is not: parallel agent orchestration is now something Claude Code does itself,
 * far better than a shell-script wave planner driving panes from the outside.
 * So the plugin is retired rather than re-plumbed, and wmux writes NOTHING into
 * Claude Code's plugin machinery any more.
 *
 * The legacy shapes below are retained for recognition only. There is no
 * startup cleanup of Claude's cache, registry or enabled plugin flags.
 */

/** The key wmux used in both `installed_plugins.json` and `enabledPlugins`. */
const ORCHESTRATOR_PLUGIN_KEY = 'wmux-orchestrator@wmux';

/**
 * Whether a top-level `installed_plugins.json` value is the malformed entry
 * wmux wrote — and so is safe to delete without asking anyone.
 *
 * Two independent things say "wmux wrote this". It sits at the top level, where
 * Claude Code puts nothing (its own entries live under `plugins`), and it is a
 * bare object, where Claude Code stores an ARRAY of install records. A value
 * that is an array is left alone on principle: it is not a shape wmux ever
 * produced, so whatever put it there is better placed than this function to
 * decide it should go.
 */
export function isWmuxOrchestratorRegistration(entry: unknown): boolean {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry);
}

/**
 * Take wmux's orchestrator entries out of a parsed `installed_plugins.json`.
 *
 * Pure, and returns whether anything changed, because the caller must not
 * rewrite a file it had no reason to touch — a needless write to Claude Code's
 * own state file is exactly the kind of uninvited edit #132 was filed about.
 *
 * `plugins[ORCHESTRATOR_PLUGIN_KEY]` is deliberately NOT removed. That is where
 * a plugin installed the supported way lands, which is precisely what the
 * deprecation notice tells people to do instead — so removing it would uninstall
 * the replacement while cleaning up the thing it replaced.
 */
export function pruneOrchestratorRegistration(installed: unknown): { next: any; changed: boolean } {
  if (!installed || typeof installed !== 'object' || Array.isArray(installed)) {
    return { next: installed, changed: false };
  }
  const next = installed as Record<string, unknown>;
  if (!isWmuxOrchestratorRegistration(next[ORCHESTRATOR_PLUGIN_KEY])) {
    return { next, changed: false };
  }
  delete next[ORCHESTRATOR_PLUGIN_KEY];
  return { next, changed: true };
}

/**
 * Whether `enabledPlugins["wmux-orchestrator@wmux"]` is still wmux's to clear.
 *
 * It is not, once the plugin is properly installed under `plugins` — at that
 * point the flag is what keeps a user's own, hand-installed orchestrator
 * switched on, and clearing it would silently disable it. The flag only goes
 * when there is no real installation behind it, which is the state every
 * install wmux created is in.
 */
export function orchestratorFlagIsStale(settings: unknown, installed: unknown): boolean {
  const s = settings as { enabledPlugins?: Record<string, unknown> } | null | undefined;
  if (!s?.enabledPlugins || !(ORCHESTRATOR_PLUGIN_KEY in s.enabledPlugins)) return false;
  const registry = (installed ?? {}) as { plugins?: Record<string, unknown> };
  const properly = registry.plugins?.[ORCHESTRATOR_PLUGIN_KEY];
  return !(Array.isArray(properly) ? properly.length > 0 : !!properly);
}
