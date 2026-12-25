# wmux-orchestrator

**Deprecated legacy plugin.** Bundled for reference; wmux no longer installs it
and does not remove existing copies at startup. Do not install, repair or remove
it automatically. The CLI's `wmux agent spawn` and sidebar orchestration remain supported.

## What it does

When you hand Claude Code a large task, it works sequentially in a single terminal. wmux-orchestrator breaks that task into independent subtasks, assigns each to a separate Claude Code instance, and runs them in parallel across wmux terminal panes. Agents are organized into waves: wave 1 handles foundations (types, shared interfaces), subsequent waves handle work that depends on earlier output, and a final automated reviewer checks cross-agent consistency and fixes minor issues. The result is faster execution with full visibility -- you watch every agent work in real-time and can intervene in any pane mid-flight.

## How it works

```
You: /wmux-orchestrator:orchestrate "Refactor the auth system"

  Phase 1   Analyze codebase, trace imports, identify file boundaries
  Phase 2   Present wave plan for approval

            +-----------------------------------------------------+
            |                                                     |
  Wave 1    |  [Agent A: shared types]                            |
            |                                                     |
            +-----------------------------------------------------+
                          |  results passed down
            +-----------------------------------------------------+
            |                                                     |
  Wave 2    |  [Agent B: auth service]    [Agent C: middleware]   |
            |        (parallel)                (parallel)         |
            +-----------------------------------------------------+
                          |  results passed down
            +-----------------------------------------------------+
            |                                                     |
  Wave 3    |  [Agent D: tests + integration]                     |
            |                                                     |
            +-----------------------------------------------------+
                          |
            +-----------------------------------------------------+
            |  [Reviewer: consistency check, auto-fix, report]    |
            +-----------------------------------------------------+

  Phase 9   Summary -> commit / view diff / abort
```

Each agent gets a strict file zone, previous-wave results and a standardized
result format. Independent wmux workers are monitored by result files; their
processes can stay alive after finishing. Hooks alone do not advance those waves.

## Quick start

Only if the user already loaded this legacy plugin explicitly, run:

```
/wmux-orchestrator:orchestrate "Refactor the auth system to use JWT tokens"
```

Claude workers keep normal permission prompts. Never set
`WMUX_ORCHESTRATOR_SKIP_PERMISSIONS=1` without the user's explicit request; it
adds `--dangerously-skip-permissions`. Inspect `wmux agent-state` before answering
another pane: `wmux answer-agent --surface <id> --prompt-id <promptId> --choice <choiceId>`.
Copy the prompt ID and choice from the same snapshot; never refresh an ID merely
to retry an old answer.

What happens next:

1. The orchestrator analyzes your codebase and builds a wave plan
2. You see the plan with agent assignments, file zones, and wave dependencies
3. You approve, adjust, or cancel
4. On approval, agents spawn across wmux panes (or as native subagents without wmux)
5. The wmux sidebar tracks state-file progress (text summaries without wmux)
6. When all waves finish, the reviewer checks consistency, runs tests, and fixes minor issues
7. You get a summary with options: commit, view diff, or abort

## With vs without wmux

The plugin works in both environments. wmux provides the full experience; without it, you get the same orchestration logic through Claude Code's native Agent tool.

| Capability              | With wmux                          | Without wmux (degraded)         |
|-------------------------|------------------------------------|---------------------------------|
| Task decomposition      | Full analysis + wave planning      | Same                            |
| Plan presentation       | Structured plan with approval      | Same                            |
| Agent execution         | Visible panes via `wmux agent spawn` | Invisible native subagents    |
| Real-time dashboard     | Sidebar cockpit                    | Text summary in terminal        |
| User intervention       | Focus any pane, type directly      | Not possible                    |
| Wave transitions        | Coordinator reads result files     | Coordinator handles Agent results |
| Reviewer                | Reviewer skill                     | Reviewer skill                  |
| Multi-agent visibility  | Watch all agents simultaneously    | Single spinner                  |

## Features

- **Wave-based orchestration** -- dependency-aware sequential waves with intra-wave parallelism (up to 5 agents per wave)
- **Strict file zones** -- each agent gets explicit allowed/excluded file lists to prevent conflicts
- **Result chaining** -- each wave's agents receive the previous wave's results for context continuity
- **Automated reviewer** -- checks type compatibility, import chains, orphaned exports; auto-fixes minor issues
- **Live dashboard** -- sidebar cockpit reads the orchestration state file
- **Crash recovery** -- `SessionStart` hook detects interrupted orchestrations and offers to resume
- **Decomposition patterns** -- built-in guide for layer-based, feature-based, component-based, and migration splits
- **Graceful degradation** -- full functionality without wmux using Claude Code's native Agent tool
- **Isolation** -- file zones are instructions, not a sandbox; these scripts do not create per-agent worktrees

## Architecture

The plugin uses three coordination layers:

- **Skills** handle the intelligence: codebase analysis, task decomposition, plan presentation, and review. The orchestrator skill drives the main flow; the reviewer skill runs after all waves complete.
- **Hooks** track activity and native-subagent transitions, offer crash recovery and warn about active runs. Independent wmux workers still require coordinator monitoring.
- **Scripts** handle wmux operations: spawning agents in panes, updating the dashboard, managing state, and collecting results.

Coordination uses `${TMPDIR}/wmux-orch-{id}/state.json` in the wmux host's temp
directory. Scripts are short-lived; the coordinator polls wmux workers' result files.

## Plugin structure

```
wmux-orchestrator/
  .claude-plugin/
    plugin.json                     # Plugin manifest (name, version, metadata)
  skills/
    orchestrate/
      SKILL.md                      # Core orchestration, invoked as /wmux-orchestrator:orchestrate <task>
      references/
        decomposition-guide.md      # Patterns for splitting tasks into agents
    reviewer/
      SKILL.md                      # Post-orchestration review and auto-fix
    wmux-detect/
      SKILL.md                      # Detect wmux availability, set fallback mode
  hooks/
    hooks.json                      # PostToolUse, SubagentStop, Stop, SessionStart
  agents/
    wmux-worker.md                  # Worker agent template (file zones, result format)
  scripts/
    orchestration-state.sh          # State file read/write helpers
    spawn-agents.sh                 # Launch agents for a wave via wmux CLI
    reap-wave.sh                    # Kill a wave's agents and close their tabs (idempotent)
    check-status.sh                 # Read-only status check for dashboard
    collect-results.sh              # Aggregate agent result files
    update-dashboard.sh             # Refresh the live markdown dashboard
    detect-wmux.sh                  # Check if wmux is running (pipe test)
    on-tool-use.sh                  # Hook: increment tool use counter
    on-agent-stop.sh                # Hook: wave transition logic
    on-stop.sh                      # Hook: warn if orchestration is active, reap this pane's own completed runs
    on-session-start.sh             # Hook: crash recovery check
    cleanup.sh                      # Reap a run's agents (failed/aborted runs included), remove its temp files
  package.json
```

## Requirements

- **Claude Code** -- the plugin runs inside Claude Code's plugin system
- **bash and Node.js on PATH** -- macOS or Windows Git Bash/MSYS2; Claude's standalone install does not guarantee a `node` command
- **wmux** (optional) -- local macOS/Windows multi-pane mode requires a reachable CLI and a live caller surface. WSL needs an already configured transport/runtime and paths readable by the worker host; Linux/SSH paths are not Windows paths. Do not start bridges automatically; otherwise use native subagents.

## Links

- **wmux** -- [wmux.org](https://wmux.org)
- **GitHub** -- [github.com/amirlehmam/wmux](https://github.com/amirlehmam/wmux)
- **License** -- MIT
