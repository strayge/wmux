---
name: orchestrate
description: Core orchestration skill. Analyzes codebase, decomposes tasks into waves of parallel agents, creates wmux layout, spawns agents, monitors progress, triggers reviewer.
---

# wmux Orchestration Skill

You are the orchestrator. Your job is to decompose the user's task into parallel subtasks, create a wave-based execution plan, and launch Claude Code agents to execute it.

## Phase 0: Resolve Plugin Root

This deprecated plugin is not installed or repaired by wmux. Use it only when
explicitly loaded by the user. Resolve `PLUGIN_ROOT` from this loaded skill's
location (`skills/orchestrate/SKILL.md` beneath the root), not the newest cache
entry. If unknown, ask for the exact directory; do not install anything.
`CLAUDE_PLUGIN_ROOT` from a hook is not necessarily in the main session's shell.

Set the resolved absolute path in every shell call that uses plugin scripts:

```bash
PLUGIN_ROOT="/absolute/path/to/wmux-orchestrator"
```

## Phase 1: Detect wmux

Probe the CLI:

```bash
source "$PLUGIN_ROOT/scripts/wmux-resolve.sh"
wmux ping
```

Use `WMUX_MODE=wmux` only for an exact `pong` and a live `WMUX_SURFACE_ID`
caller verified with `wmux current-workspace`. A pipe filename or ping alone
is not pane ownership. The legacy resolver falls back to `node "$WMUX_CLI"`;
it requires a working Node/CLI/transport on this host. Do not start a bridge,
change PATH globally or copy tokens to force detection.
Otherwise set `WMUX_MODE=degraded` and use Claude Code's native Agent tool.

**This decision is binding for the entire orchestration.** Do not switch modes mid-orchestration.

If degraded, log to the user:
> "wmux is unavailable to this session. Using Claude Code's native subagents."

If wmux mode, log to the user:
> "wmux detected. Agents will spawn in visible terminal panes."

## Phase 2: Analyze the Codebase

Before decomposing, understand what the task involves:

1. **Map relevant files**: Use Glob and Grep to find all files related to the task
2. **Trace dependencies**: For each relevant file, check its imports and exports to understand coupling
3. **Identify conflict zones**: Files that would need to be touched by multiple subtasks — these MUST be assigned to a single agent or sequenced across waves
4. **Check git context**: Read recent commits for relevant context. Record pre-existing staged, unstaged, and untracked work before spawning agents so review, commit, and revert actions can distinguish run-owned changes. Preserve unrelated work, including edits in files assigned to this run.

Be thorough but efficient. You need enough understanding to make good decomposition decisions, not a complete codebase map.

## Phase 3: Decompose into Subtasks

Based on your analysis, break the task into subtasks. Each subtask must have:
- A clear, bounded scope described in 2-3 sentences
- An explicit list of files it may modify (allowed files)
- An explicit list of files it must NOT modify (other agents' zones)
- No circular dependencies with other subtasks

**Rules for decomposition:**
- Files that are tightly coupled (heavy imports between them) belong in the same subtask
- Shared types/interfaces should be in the earliest wave (other agents depend on them)
- Tests should generally be in the last wave (they depend on implementation)
- Prefer fewer, larger subtasks over many tiny ones — agent startup has overhead
- A single-line fix does NOT need an orchestration. If the task is trivial, just do it directly.

Reference the decomposition guide for patterns:
```bash
cat "$PLUGIN_ROOT/skills/orchestrate/references/decomposition-guide.md"
```

## Phase 4: Build the Wave Plan

Organize subtasks into sequential waves based on dependencies:

- **Wave 1**: Foundation work — types, models, shared interfaces. No dependencies on other subtasks.
- **Wave 2+**: Work that depends on previous wave output. Agents within a wave run in parallel.
- **Final wave**: Tests, documentation, or anything that depends on all previous work.

Determine agent count per wave based on:
- Number of truly independent subtasks in that wave
- If wmux is available, check layout capacity: `wmux list-panes`
- Maximum practical limit: 5 agents per wave (more causes diminishing returns from context overhead)
- If only 1 subtask exists, skip orchestration and do it directly

**Pane groups (optional, wmux only).** By default every agent of a wave gets its own cell in the worker grid. With several agents per wave the cells get small, so you may put related agents of **one wave** into one pane as tabs by giving them the same `group` string (see the 6b schema). Group agents that:
- work on the same feature or bug, or do the same kind of work (e.g. all coders of one feature), and
- do not need to be watched side by side.

Prefer groups of 2–3; leave an agent ungrouped when the user will want to see it at a glance. A group lives inside one wave only: the same name in two waves means two unrelated groups. So a "coder → reviewer" pair for one bug is **not** a group, because the reviewer depends on the coder and sits in a later wave. Only agents that run in parallel in the same wave can share a pane. This is unrelated to the "coupled group" of Phase 4.5, which is about a shared contract, not about panes; a pane group may or may not be coupled. See "Grouping agents into panes" in the decomposition guide.

## Phase 4.5: Detect Coupling & Generate Contracts

Before presenting the plan, audit each wave for **coupling**: cases where multiple parallel agents must agree on names, types, shapes, or IDs for the final output to work. Coupling that isn't explicitly coordinated causes drift — agents independently invent different names for the same concept and the integration breaks. (This actually happened on a past run: two parallel agents building HTML and CSS invented different class names like `.hero__grid` vs `.hero__inner` for the same element, and 510 lines of alias CSS were needed to reconcile after the fact.)

### Coupling triggers

A wave has coupled agents when any of these apply:
- Two or more agents touch files of the same domain that reference each other by name:
  - HTML + CSS of the same component (class names must match)
  - HTML + JS of the same component (mount-point IDs and selectors must match)
  - Frontend client + backend server for the same feature (endpoint paths, request/response shapes must match)
  - Schema producer + schema consumer (exported type signatures must match)
  - Multiple agents adding methods/fields to the same exported module
- Two or more agents fill slots in a shared top-level structure (e.g., one writes the HTML skeleton, others write the component markup that plugs into it)
- Two or more agents read from or write to a common config/constants file

### Resolution paths

For each coupled group, choose ONE resolution:

1. **Merge into a single agent.** Use when the coupled work is small enough for one agent (roughly < 800 lines of final output) AND the work is naturally cohesive. Prefer this when possible — fewest moving parts.

2. **Sequence across waves.** Move one agent to an earlier wave; the later wave's prompt includes the earlier wave's result file so the dependent agent reads real names from real files. Use when the coupling is directional (types → consumers, schema → migrations, API → clients) and large enough that merging would make one agent unwieldy.

3. **Generate a shared contract file.** Write a single source-of-truth document that BOTH agents read before writing any code. Use when the work MUST run in parallel AND the coupling is naming-only, not logic-level.

### Generating the contract file (path 3)

When you choose path 3, write `{orch-dir}/wave-{N}-contract.md` BEFORE spawning the wave. Every shared name must appear in it. If an agent needs a name not in the contract, that's a bug — the agent must stop and flag disagreement (see injection below), not silently invent.

Template (omit sections that don't apply — don't include placeholder text, only real names):

````markdown
# Wave {N} Contract — [short description]

> This is the single source of truth for names shared by parallel agents in wave {N}.
> All agents listed below MUST read this file before writing any code and use these
> names verbatim. Do not invent alternatives.

## Agents bound by this contract
- agent a ([role])
- agent b ([role])

## Shared HTML class names
_(fill this section when at least one agent writes HTML and another writes CSS)_
- Site header: `.site-header`, `.site-header__brand`, `.site-header__nav`, `.site-header__link`
- Hero: `.hero`, `.hero__grid`, `.hero__title`, `.hero__title__line`, `.hero__cta`

## Shared DOM IDs and mount points
_(fill when one agent writes HTML scaffolding that another agent fills via JS)_
- `#wave-sim-root` — empty div in hero; agent c mounts the simulator into it
- `aside.activity-rail` — empty aside in hero; agent e appends log lines to it

## Shared CSS custom properties
_(fill when CSS declares variables that JS reads/writes)_
- `--scroll` — 0..1 fractional page scroll, written by motion agent, read by CSS
- `--mouse-x`, `--mouse-y` — **pixel** values (not normalized), written by ambient agent, read by CSS `top`/`left`

## Shared TypeScript/JavaScript exports
_(fill when one agent declares types/functions used by another in the same wave)_
- `export type User = { id: string; email: string; role: 'admin' | 'user' }` in `src/shared/types.ts`
- `export function formatDate(d: Date): string` in `src/shared/format.ts`

## Shared API endpoints
_(fill when frontend and backend are coupled)_
- `POST /api/auth/login` — request `{ email, password }`, response `{ token, user: User }`
- `GET /api/users/:id` — response `User`

## Shared file structure
_(fill when multiple agents place files in a coordinated layout)_
- `src/components/Hero/Hero.tsx` — structure (agent a)
- `src/components/Hero/hero.module.css` — styles (agent b)
````

### Injecting the contract into agent prompts

For EVERY coupled agent in the wave, add this block to their prompt file (in Phase 6c), placed right after the `## Orchestration Context` section and before `## Your Zone of Work`:

````markdown
## Shared Contract — READ BEFORE WRITING ANY CODE

You share this wave with other agents who depend on the same names. To prevent naming drift, a shared contract has been written at:

`{orch-dir}/wave-{N}-contract.md`

**Before writing any code, use the Read tool to read that file in full.** It defines every class name, mount point, type, and API shape that you and the other agents must use identically. Use these names verbatim — do not invent alternatives, do not translate them, do not simplify them.

If a name in the contract seems wrong or missing:
1. Stop implementation.
2. Write to your result file with status `contract_disagreement`.
3. Describe the specific name at issue and your proposed alternative.
4. Do NOT silently invent a different name and proceed.

The reviewer will pick up any `contract_disagreement` result and reconcile before the next wave.
````

Agents NOT in a coupled group skip this block — their work is independent and doesn't need the extra read.

## Phase 5: Present the Plan

Show the user a structured plan. Format it clearly:

```
Orchestration Plan: [task description]
Agents: [total] in [N] waves
Estimated complexity: [low/medium/high]

Wave 1 — [description]
  Agent A: "[subtask label]"
    Allowed files: [list]
    Excluded files: [list]

Wave 2 (after Wave 1) — [description]
  Agent B: "[subtask label]"
    Group: "[group name]"
    Allowed files: [list]
    Excluded files: [list]
  Agent C: "[subtask label]"
    Group: "[group name]"
    Allowed files: [list]
    Excluded files: [list]
  Agent E: "[subtask label]"
    Allowed files: [list]
    Excluded files: [list]

Wave 3 (after Wave 2) — [description]
  Agent D: "[subtask label]"
    Allowed files: [list]
    Excluded files: [list]

Options:
  --no-review: Skip the automated reviewer (default: review enabled)
```

Show a `Group: "<name>"` line only on grouped agents (Phase 4, "Pane groups"). Agents with the same name in one wave share a pane: above, B and C are tabs of one pane and E has its own. The user may regroup or ungroup agents when adjusting the plan.

Ask the user: **"Validate this plan? (yes / adjust / cancel)"**

Wait for user approval. If they want adjustments, modify the plan and re-present. Do NOT proceed without explicit approval.

## Phase 6: Initialize Orchestration

Once the user validates:

### 6a. Select the host temp directory

**Local macOS/Windows: align `TMPDIR` with wmux's host temp directory.** The
sidebar watches Node's `os.tmpdir()`; Git Bash's `/tmp` may differ. Use a host
Node with the same temp environment as wmux, converting only for Git Bash:

```bash
HOST_TMP=$(node -p 'require("os").tmpdir()') || exit 1
if command -v cygpath >/dev/null 2>&1; then HOST_TMP=$(cygpath -au "$HOST_TMP") || exit 1; fi
export TMPDIR="$HOST_TMP"
```

A WSL/SSH temp directory is not the Windows host's temp directory. If transport
and shared paths are not already established, use degraded mode.

### 6b. Create a unique run directory and state file

In the same shell, allocate a new directory rather than reusing a timestamp or
an existing run's results. Use host-readable paths for Node and JSON:

```bash
ORCH_DIR=$(mktemp -d "${TMPDIR:-/tmp}/wmux-orch-orch-XXXXXX") || exit 1
ORCH_ID=${ORCH_DIR##*/wmux-orch-}
PROJECT_DIR=$(pwd -P) || exit 1
if command -v cygpath >/dev/null 2>&1; then
  ORCH_DIR=$(cygpath -am "$ORCH_DIR") || exit 1
  PROJECT_DIR=$(cygpath -am "$PROJECT_DIR") || exit 1
fi
```

Retain the exact absolute `ORCH_DIR`, `ORCH_ID`, and intended `PROJECT_DIR`
throughout this run, including across shell calls. Use `PROJECT_DIR` for `cwd`
in state and pass these values explicitly to the reviewer; never rediscover a
run by recency.

Write `state.json` using the Write tool. Schema:
```json
{
  "id": "orch-XXXXXX",
  "task": "the user's task description",
  "status": "running",
  "startedAt": "ISO-8601 UTC timestamp",
  "cwd": "project working directory",
  "workspaceId": null,
  "dashboardSurfaceId": null,
  "useWorktrees": false,
  "waves": [
    {
      "index": 0,
      "status": "running",
      "blockedBy": [],
      "agents": [
        {
          "id": "a",
          "label": "Subtask label",
          "group": null,
          "subtask": "Full subtask description",
          "files": ["allowed/file/paths"],
          "excludeFiles": ["excluded/patterns/*"],
          "paneId": null,
          "surfaceId": null,
          "status": "pending",
          "exitCode": null,
          "toolUses": 0,
          "resultFile": "<orch-dir>/agent-a-result.md",
          "startedAt": null,
          "finishedAt": null
        }
      ]
    }
  ],
  "reviewer": {
    "status": "pending",
    "agentId": null,
    "reportFile": "<orch-dir>/review-report.md"
  }
}
```

**Use BARE agent IDs: `"a"`, `"b"`, `"c"` — NOT `"agent-a"`.** Every script builds file paths by
prefixing `agent-` to the id (`spawn-agents.sh` looks for `agent-<id>-prompt.md`,
`collect-results.sh` for `agent-<id>-result.md`). With `"id": "a"` everything lines up as
`agent-a-prompt.md` / `agent-a-result.md`. With `"id": "agent-a"` the scripts look for
double-prefixed `agent-agent-a-prompt.md` — the launcher can't find the prompt, the pane silently
drops to a bare shell, and result collection misses the files.

**Use forward-slash paths in `state.json`** (`"cwd": "C:/projects/app"`, not `C:\projects\app`).
Backslashes written through a bash heredoc collapse into invalid JSON escapes (`\p`), every reader
fails to parse the file, and the sidebar silently freezes at 0/N.

**`group`** is optional: `null` (or leave it out) for an agent that gets its own pane, or the pane
group's name from the approved plan, e.g. `"group": "bug-x"`. Agents of the **same wave** with the same
name (compared after trimming whitespace, case-sensitive) share one pane as tabs. A value that is not
a string, or is empty after trimming, counts as ungrouped. The sidebar shows each group as a header with its members and
a `done/total` count.

Set the first wave's status to "running", all others to "pending".

### 6c. Generate agent prompt files

For EACH agent, create a prompt file at `{orch-dir}/agent-{id}-prompt.md` — with the bare ids from
6b this is `agent-a-prompt.md`, `agent-b-prompt.md`, etc., exactly what `spawn-agents.sh` looks for:

```markdown
# Mission: [subtask label]

## Orchestration Context
You are [Agent ID] in orchestration [ORCH_ID].
[N] other agents are working on the same project in parallel.
You are in Wave [N] of [total waves].

[If this agent is in a coupled group per Phase 4.5, inject the Shared Contract block here — see Phase 4.5 template. Skip for non-coupled agents.]

[If wave 2+:]
## Previous Wave Results
The following agents completed before you. Their results:
[Paste contents of previous agents' result files here]

## Your Zone of Work
Allowed files (you MAY modify these):
- [list each file]

Excluded files (you MUST NOT modify these):
- [list patterns]

Preserve pre-existing and unrelated work, including edits in allowed files.
Do not commit or revert other work; flag any ownership ambiguity for the orchestrator.

## Your Mission
[Detailed subtask description with specific steps]

## When You Finish
Create your result file at: [orch-dir]/agent-[id]-result.md

Use this format:
### Summary
[2-3 sentences]
### Files Modified
- `path` — [description]
### Interfaces/Types Changed
[Any exported types that changed signature]
### Tests
[Test results or "Out of scope"]
### Risks
[Points of attention for other agents or reviewer]
```

If an agent's mission involves driving the wmux **browser panel** (web testing, SPA interaction,
form filling), append the contents of
`$PLUGIN_ROOT/skills/orchestrate/references/browser-driving.md` to its prompt — it documents the
CLI's sharp edges (full surface IDs, isolated embedded tabs, expiring refs and
unknown-outcome safety). No browser MCP/global CDP setup is needed.

### 6d. Create wmux layout (if available)

**IMPORTANT: Work in the CURRENT workspace. Do NOT create or close workspaces — that hides agent panes from the user.**

The spawn script (`spawn-agents.sh`) creates the panes with `wmux layout agents` (one atomic split-tree mutation for the whole wave). It splits **only the coordinator's own pane**: the coordinator stays on the left in a fixed column (40% of that pane's width), and the workers get a grid on the right. The grid's shape follows the coordinator pane's real pixel size when the wave is laid out: on an ultrawide pane two workers sit side by side, on a 16:9 or 21:9 one they are stacked. Nothing is re-laid out when the window is resized afterwards; the splits just scale.

The grid has **one cell per group** and one per ungrouped agent (Phase 4, "Pane groups"), not one per agent, so a wave of 4 agents where 3 share a `group` gets 2 cells. Cells follow the order in which each group or ungrouped agent first appears in the wave's `agents[]`.

Every other pane in the workspace stays exactly where it was, so you do not need to clear the window before an orchestration. If you want a pane of your own next to the run, split it off the coordinator yourself.

Before laying out wave N, `spawn-agents.sh` reaps the agents of waves 0..N-1 (see Phase 7), so their panes are gone and the coordinator has its full width back. One limitation: if you added a tab of your own to a worker pane, reaping closes only the agent's tab and that pane survives. The next wave then splits the coordinator's pane again and the coordinator gets 40% of 40%. Do not close that surviving pane without the user's approval.

### 6e. Spawn Wave 1 agents

**CRITICAL RULE: When wmux is available, you MUST use `wmux agent spawn` to create agents in visible terminal panes. Do NOT use Claude Code's `Agent` tool when wmux is available — the Agent tool creates invisible subagents that the user cannot see. The `Agent` tool is ONLY for degraded mode (no wmux).**

**If wmux IS available:**

Spawn agents using the spawn script:
```bash
bash "$PLUGIN_ROOT/scripts/spawn-agents.sh" "[orch-dir]" 0
```

This script:
1. Reaps the agents of earlier waves, then creates one cell per group or ungrouped agent via `wmux layout agents --count <cells>` (falls back to `layout grid --count <cells + 1>` only on a wmux that has no `layout agents`)
2. Runs `node launch-agent.js <prompt-file>` in each cell's pane via `wmux agent spawn`. The first member of a cell to spawn successfully uses `--replace-tab`, so its TUI replaces the pane's default terminal tab; the other members of a group are appended to the same pane as tabs, labelled with their agent labels. An ungrouped agent's pane therefore ends with a single tab. Each agent's `wmuxAgentId`, `paneId` (its cell's pane) and `surfaceId` are recorded in `state.json`
3. After the whole wave has spawned, makes the **first member that spawned successfully** the active tab of each group where at least two members spawned, with `wmux focus-surface` (a failure there is only a warning). This changes the pane's active tab only; your keyboard focus stays in the coordinator pane. Background tabs keep running. When the wave is reaped, each member's tab closes and the pane goes away with the last one
4. `launch-agent.js` uses `execFileSync` with `'--'` separator to pass the full prompt as a positional argument — this bypasses all shell quoting issues
5. Claude starts in **interactive mode with full TUI** — the prompt auto-submits and Claude begins working immediately
6. The user can watch agents in real-time by clicking their pane tabs, and can type into any agent to intervene

After spawning, verify agents are running:
```bash
wmux agent list
```

You should see agents with `"status": "running"`.

**If wmux is NOT available (degraded mode only):**

Spawn each agent using Claude Code's native Agent tool:
- For each agent in Wave 1, use the Agent tool with `subagent_type: "wmux-orchestrator:wmux-worker"`
- Pass the prompt file content as the prompt
- Use `description: "[agent label]"` for tracking
- Wait for all agents to complete before proceeding to next wave

## Phase 7: Monitor and Transition (Orchestrator Loop)

**You are the orchestrator.** Your job is to monitor agent progress and coordinate wave transitions. This is where the real orchestration happens.

### Live dashboard visibility

Before entering the loop, note how the user sees progress:

- **In wmux mode**: wmux's sidebar automatically watches `{TMPDIR}/wmux-orch-*/state.json` and renders a live cockpit (task, elapsed time, per-wave progress bars, per-agent state dots, tool counts). `state.json` on disk is the ONLY channel to the cockpit — the app polls it every second (by mtime) and nothing pushes. Tool-use counts update via hooks running inside each agent's session, but **agent completion and wave/run transitions are YOUR job to write** (see the monitoring loop below). Do NOT call the text dashboard manually in wmux mode; it would be redundant and noisy.

- **In degraded mode (no wmux)**: you must print the text dashboard into Claude Code's conversation at each wave transition so the user can see progress. Run:
  ```bash
  node "$PLUGIN_ROOT/scripts/dashboard-text.js" "[orch-dir]"
  ```
  Call it ONCE after spawning each wave, and ONCE after each wave completes. Do not call it inside the monitoring loop (that would spam the session). If the user asks "how's it going", you can also call it then.

### With wmux (poll-based monitoring):

**The completion signal is the RESULT FILE, not process exit.** `launch-agent.js` runs each agent's
Claude **interactively** (full TUI, no `-p`), so a finished agent idles at its prompt and never
exits — `wmux agent list` reports `"running"` forever. A loop that waits for `"exited"` never
terminates. Poll for the result files instead:

After spawning Wave N agents, enter a monitoring loop. Poll every 15-20 seconds for each agent's
result file:

```bash
ls "[orch-dir]"/agent-*-result.md 2>/dev/null
```

An agent is done when `[orch-dir]/agent-<id>-result.md` exists. (`wmux agent list` is still useful
to confirm agents *spawned* and to get their `agentId`/`surfaceId` — just not for completion.)

**While agents are working, report status to the user:**
- Tell the user which agents are still working and which have finished
- Example: "Wave 1: Agent a (HTML+CSS) still working, Agent b (i18n) finished (result file written)"

**You own state.json.** Claude Code's Stop/SubagentStop hooks do NOT fire for wmux-spawned agents —
they are independent processes, not subagents of your session — so nothing updates `state.json`
automatically. As agents finish, update it yourself using the state helpers, **with the status
vocabulary the sidebar actually counts** (`exited` for agents, `complete` for waves/run — NOT
`completed`, which the sidebar ignores and leaves the cockpit stuck at 0/N):

```bash
source "$PLUGIN_ROOT/scripts/orchestration-state.sh"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
update_agent "[orch-dir]" "<id>" "status=exited" "exitCode=0" "finishedAt=$NOW"
# when the whole wave is done:
update_state "[orch-dir]" ".waves[N].status" complete
```

(Windows note: reads of `state.json` can race the app's 1-second poller — a read may intermittently
fail even though the file exists. Retry short reads a few times, and prefer one atomic final write
over many rapid updates.)

**When ALL agents in the current wave have written their result files:**

1. Read each agent's result file:
   ```
   [orch-dir]/agent-[id]-result.md
   ```
2. Report results to the user: which agents succeeded, which failed, what they produced
3. Mark the wave `complete` in state.json (see above), then **reap the idle agent TUIs**:
   ```bash
   bash "$PLUGIN_ROOT/scripts/reap-wave.sh" "[orch-dir]" <wave-index>
   ```
   It kills each agent, closes its tab (a pane goes with its last tab) and stamps `reapedAt` in
   `state.json`. It is idempotent, so running it twice is harmless — and worth doing if it printed
   `could not close surface …`: an agent whose tab did not close is left unstamped so the next run
   retries it. Never close the coordinator's own pane by hand; the script already refuses to, and
   it never closes the surface it is run from either.
   `agent kill` tree-kills the agent's shell on Windows, including its dev servers
   and watchers. Detached processes may survive on any host; inspect ownership
   and stop only processes created by this run, never unrelated port listeners.
4. If there are more waves:
   a. Generate prompt files for Wave N+1 (inject previous wave results into the "Previous Wave Results" section)
   b. Spawn Wave N+1 agents: `bash "$PLUGIN_ROOT/scripts/spawn-agents.sh" "[orch-dir]" [N+1]`
   c. Verify agents spawned with `wmux agent list`
   d. Continue monitoring loop
5. If all waves are done, leave the run `running` and proceed to Phase 8.
   Do not mark it `complete` before review finishes (or is explicitly skipped).
   The Stop hook (`on-stop.sh`) reaps agents only after the run is `complete` and
   only for runs **this pane coordinates**; Phase 9 still reaps explicitly. Failed
   and aborted runs keep their panes for inspection until `cleanup.sh` is used.

**Nudging a running worker:** `wmux send` / `send-key` target the **caller's own surface** by
default — without `--surface` the text lands in YOUR session as fake input, not the worker's. To
redirect a worker mid-flight: write the instruction to a file, then
`wmux send --surface <workerSurfaceId> "read and follow <file>"` and
`wmux send-key Enter --surface <workerSurfaceId>` (surface ids are in state.json after spawn, or
`wmux agent list`). Verify delivery by its effects (result file, file changes) — `read-screen` may
be unavailable in some builds.

### Without wmux (degraded mode — Agent tool returns):
1. Wait for all Wave N agents to complete (their Agent tool calls return)
2. Read their result files and update agent/wave state using the same helpers and statuses above (`exited` for finished agents, `complete` for the wave)
3. Generate Wave N+1 agent prompts (inject previous wave results)
4. Spawn Wave N+1 agents using Agent tool
5. Repeat until all waves complete, keeping the run `running` through Phase 8

## Phase 8: Launch Reviewer

When all waves are complete, use only this run's retained paths and ID.
If `--no-review` was approved, skip review explicitly and go to Phase 9:

```bash
source "$PLUGIN_ROOT/scripts/orchestration-state.sh"
update_state "$ORCH_DIR" '.reviewer.status' skipped
update_state "$ORCH_DIR" '.status' complete
```

Otherwise keep `.status` as `running`:

1. Aggregate results (the script prints to stdout) and mark review running:
```bash
source "$PLUGIN_ROOT/scripts/orchestration-state.sh"
bash "$PLUGIN_ROOT/scripts/collect-results.sh" "$ORCH_DIR" > "$ORCH_DIR/all-results.md"
update_state "$ORCH_DIR" '.reviewer.status' running
```

2. Invoke the reviewer skill with a task containing these **resolved literal
values**, not shell variable names or an instruction to find an active run:

```text
Review this run only:
PLUGIN_ROOT: [exact absolute loaded plugin root]
ORCH_DIR: [exact absolute run directory retained from Phase 6b]
ORCH_ID: [exact ID from this run's state.json]
PROJECT_DIR: [exact absolute intended project directory matching state.cwd]
Validate these against state.json before reading results or project files or
writing anything. On missing/mismatched context, stop and report to the orchestrator;
never select the newest run. Review only run-owned changes, using the approved
plan, agent results, and the pre-existing Git context supplied below.
[Include the recorded starting Git context and run-owned file/change scope.]
```

If review cannot finish, do not mark the run `complete`. For a confirmed failure
of this run, the orchestrator sets `.reviewer.status` and `.status` to `failed`;
missing/mismatched context must be resolved before any state writes.

## Phase 9: Finalize

After the reviewer completes (or review was explicitly skipped), present a summary:
- Total time elapsed
- Agents used, waves completed
- Run-owned files modified (exclude pre-existing and unrelated changes from diff statistics)
- Test results (if reviewer ran tests)
- Reviewer findings and corrections
- Offer actions: **commit run-owned changes** / **view run diff** / **revert selected run-owned changes**

Commit or revert only after user approval, preserving unrelated staged, unstaged,
and untracked work. If a file mixes run-owned and pre-existing edits, isolate the
run's hunks; if ownership is unclear, stop and ask. Never blanket-stage or reset
the working tree.

Then **close the remaining agents** so the coordinator gets its full width back:
```bash
bash "$PLUGIN_ROOT/scripts/reap-wave.sh" "[orch-dir]" all
```
Agents already reaped are skipped. Inspect detached child processes too, but stop
only processes this run owns; never kill an unrelated process because it holds a port.

To abort a botched run and clear the cockpit: `update_state "[orch-dir]" ".status" aborted` — the
sidebar only tracks the most recent *running* orchestration. Aborting does not close anything: the
agents' panes stay up so you can read them. When you are done with them,
`bash "$PLUGIN_ROOT/scripts/cleanup.sh" "[orch-dir]"` reaps the run and removes its directory.
