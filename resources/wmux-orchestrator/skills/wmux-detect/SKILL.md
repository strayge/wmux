---
name: wmux-detect
description: Detect if wmux terminal multiplexer is running. Used internally by orchestrate skill to decide between wmux multi-pane mode and degraded subagent mode.
---

# wmux Detection

Reuse `PLUGIN_ROOT` resolved from the explicitly loaded legacy plugin's location;
if unknown, ask for its exact directory. Do not select a cache entry or install it.

Check the actual CLI, not a pipe filename (macOS uses a Unix socket):

```bash
source "$PLUGIN_ROOT/scripts/wmux-resolve.sh"
WMUX_AVAILABLE=false
if [ "$(wmux ping 2>/dev/null)" = pong ] && [ -n "${WMUX_SURFACE_ID:-}" ]; then
  if wmux current-workspace >/dev/null 2>&1; then WMUX_AVAILABLE=true; fi
fi
export WMUX_AVAILABLE
```

`pong` proves reachability, not caller ownership; multi-pane scripts also need the
live caller surface. The resolver uses bare `wmux`, or `node "$WMUX_CLI"` only if
bare wmux is missing. This fallback requires Node on PATH and usable host paths.
WSL needs its existing injected runtime/transport; an SSH session cannot use local
Mac/Windows paths by assumption. Never start bridges or copy tokens automatically.

If false, report wmux unavailable **to this session**, then use native `Agent`
workers and text summaries. It does not prove wmux is uninstalled or stopped.

**ENFORCEMENT:**
- When `WMUX_AVAILABLE=true`: ALL agents MUST be spawned via `wmux agent spawn`. Do NOT use Claude Code's `Agent` tool. The Agent tool creates invisible subagents — the user chose wmux specifically to SEE agents in panes.
- When `WMUX_AVAILABLE=false`: Use Claude Code's `Agent` tool with `subagent_type: "wmux-orchestrator:wmux-worker"`.
- Never mix modes within an orchestration.
