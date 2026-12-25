<!-- wmux:start — AUTO-MANAGED BY wmux. Do not edit this section manually. -->

# wmux

wmux is a local macOS/Windows terminal multiplexer with visible embedded browsers.
Guidance may be explicitly installed globally or launch-scoped. Check access:

```bash
wmux ping     # "pong" → wmux is here
```

**If `wmux ping` answers `pong`**, the instance is reachable, not proof of pane
ownership. `WMUX_SURFACE_ID` supplies caller context; otherwise choose targets explicitly.

**If it answers anything else — command not found, an error, no output — do not
conclude yet.** PATH may omit wmux or point to a different program also called `wmux`.
Probe this install directly (macOS Bash or Windows Git Bash):

```bash
"{{WMUX_CLI_BIN}}/wmux" ping
```

If that answers `pong`, use that path for all commands. If it too does not answer `pong`, wmux is not
running for this session; use your normal tools.
Nothing here is a restriction on what you may otherwise do.

PowerShell: `& "<cli-bin>/wmux.cmd" ping`, using that same absolute directory.
WSL uses its injected CLI/runtime and transport; a host path is not a Linux executable.
Do not start a bridge or copy credentials to make an SSH/remote session connect.
Check once per session; ping needs no auth, browser/reporting commands do.

Setup stays quiet: no startup changes to agent files. Persistent changes need
per-target, per-feature confirmation in Settings → Agents. Scoped Claude/Pi
launches need no home-file install; status, instructions and restore are independent.

## Browser

Prefer `wmux browser` for browsing the user can watch. An explicit user tool
choice takes precedence; use normal web tools when wmux is unavailable.

```bash
wmux browser list                                  # discover browser surfaces
wmux browser open <url>                            # always create a fresh web tab; returns surfaceId
wmux browser --surface <full-surf-ID> snapshot      # accessibility tree with refs
wmux browser --surface <full-surf-ID> click <ref>
wmux browser --surface <full-surf-ID> fill <ref> <value>
wmux browser --surface <full-surf-ID> navigate <url> # navigate this existing tab
```

`list` returns `{browsers:[{surfaceId,workspaceId,workspaceName,title,url}]}`.
Choose the browser in your caller workspace and use its **full** `surfaceId` on
subsequent commands. Read-only commands can omit `--surface` only when there is
exactly one browser in the caller workspace; existing-tab writes always need an explicit target.
This includes `eval`, back/forward and reload. For `open` without caller context,
pass `--workspace <workspaceId>`; it cannot take `--surface`.
Never guess from the focused tab or target another workspace implicitly.
Use `--` before literal `--surface` or `--workspace` arguments. It does not
escape global `--remote` or `--token`; never pass either as a separate data
argument. `wmux help browser` lists verbs.

Workflow: list or open → keep the returned `surfaceId` → targeted snapshot →
click/fill → targeted snapshot again. Copy the entire `ref=` value, including
its suffix. A new snapshot, navigation, restart or idle disconnect invalidates
old refs. Recheck the page before retrying an action with an unknown outcome.
Use `click` for a Chromium left click, not a synthetic JavaScript `.click()`.
Clicks and screenshots work without focus. On macOS, minimizing works (Cmd+M), but hiding the app (Cmd+H) does not. On Windows, restore the window first.
Tabs are embedded Chromium, not external Chrome or streamed windows. Each has
isolated, memory-only site data, cleared on close or quit. Only automation needs
`agent-browser` on the wmux host. Do not configure browser MCP/global CDP or
modify existing browser/MCP entries.

## Markdown

Open documents for user review in a read-only markdown view, not a terminal dump:

```bash
wmux markdown <file>             # open a .md/.markdown/.mdx/.txt/.rst file in a new markdown view
wmux markdown set <id> --content "# Title"       # replace the buffer
wmux markdown set <id> --file <path>              # load a file
wmux markdown set <id> --content "..." --title T # label pathless content
wmux markdown get <id>                           # read the buffer
```

Relative paths resolve against your cwd; text/markdown files must be at most 5 MB.

## Asking the user something

In Native Pi, ask with `wmux_ask`; posting is not an answer or approval. Do only
independent work until later WMUX answers arrive. RPC owns waiting/session state;
do not manually report agent state. Terminal reports use `WMUX_SURFACE_ID` (or an
explicit `--surface <id>`); a successful ping alone supplies no reporting target.
Automatic terminal status is display-only, not identity or a resumable session;
session capture alone is not live activity.

For terminal questions, declare actual answers: the sidebar shows **"Needs you"**
and answer buttons without switching panes.

```bash
wmux report-agent --blocked "Run the migration against prod?" --choices '[
  {"id":"yes","label":"Yes, run it","key":"1"},
  {"id":"no","label":"No, stop","key":"2","isDefault":true}
]'
```

Each choice needs an `id`, a human-readable `label`, and **exactly what to send**
— either `key` (a key name: `enter`, `esc`, `1`, `y`, …) or `text` (sent
literally). wmux never guesses: choices with neither are dropped; the reply
reports how many were kept.

To answer another pane from the CLI, inspect `wmux agent-state` first, then use
`wmux answer-agent --surface <id> --prompt-id <promptId> --choice <choiceId>`.
Copy the positive safe decimal integer `promptId` and choice from the same
snapshot. If stale, inspect again before choosing; never fetch a new prompt ID
just to retry an old answer.

Answering does **not** clear blocked state; after acting on the answer, report:

```bash
wmux report-agent --unblocked
```

## Locked panes

The user can lock a pane two independent ways, and `wmux list-panes` and
`wmux tree` show each one.

**Locked against agents** (`"locked": true`, also `"agentsLocked": true` in
`list-panes`) keeps its tabs as they are. `wmux agent spawn --pane <locked>` is
refused (`Pane <id> is locked`), and without `--pane` an agent, `agent spawn-batch`
and `wmux new-surface` all land in an unlocked pane, failing with `No unlocked
panes in workspace <id>` when every pane is locked. `wmux layout grid` keeps such
a pane as a cell of its own rather than merging its tabs into the anchor.
`wmux markdown <file>`, like any other placement you don't aim at a pane,
skips locked panes too.

**Size locked** (`"sizeLocked": true`) keeps the pane's size and place, but agents
may still be spawned into it. `wmux split` splits the first pane that is not size
locked, `wmux layout agents` refuses a size-locked anchor, and `wmux layout grid`
refuses a workspace that has one (`Pane <id> has a locked size`).

Don't try to work around a lock; ask the user.

## Subagents and background tasks

Tracked subagents appear under your pane automatically. Declare background work
not already tracked; this is display-only, not run/blocked state. Reuse the id to
update/heartbeat, `--done` to finish:

```bash
wmux report-subagent planner-1 --name planner --detail "calling create_file"
wmux report-subagent planner-1 --done
```

<!-- wmux:end -->
