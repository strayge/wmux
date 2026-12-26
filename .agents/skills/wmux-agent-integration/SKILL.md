---
name: wmux-agent-integration
description: How to add or change wmux's integration with a coding agent (Claude Code, Codex, OpenCode, Kiro, Grok, omp, Pi, agy, Qwen, Hermes) - consent, launch-local resources, instruction blocks, hooks, Native Pi RPC, Native Codex app-server and session restore. Use when editing src/main/*-context.ts, *-resume.ts, *-pane-integration.ts, pi-native-*.ts, codex-native-*.ts, native-host.ts, agent-integration*.ts, agent preferences, codex-launcher.ts, src/cli/wmux-hook.ts, resources/opencode-plugin or resources/pi-extension, or adding an agent.
---

# wmux agent integrations

A `*-context.ts` file writes what an agent needs into that agent's own config. A `*-resume.ts` file reopens the agent's session when wmux restores a pane. Read the module's header first: each one records what was checked against which version of that agent. Check new behaviour against the real CLI and record the version there.

## Writing outside wmux's directory

- **No reconciliation.** Startup, inspection and preference changes never install, repair, migrate or remove agent files. Ignore the old `agentIntegration` grant or decline. Keep retired MCP and orchestrator entries untouched.
- **Prefer no installation.** OSC 7501 is display-only, never a source of identity, actions, choices or session handles. Scoped extensions belong to opted-in launches, not PATH wrappers or arbitrary command rewrites. Keep status, instructions and restore independent. Check the effective environment for duplicate hooks.
- **Consent gate.** Add each persistent `status` or `instructions` action to `agent-integration.ts` with its exact files and expected payloads. `agent-integration-actions.ts` confirms one main-resolved target (including the specific WSL distro or Hermes profile) and feature, defaulting to Cancel. Revalidate after confirmation. Never wake a distro or fan out to another home.
- **Ownership.** `integration-ownership.ts` compares per-provider receipts or exact legacy content. Preserve edited or ambiguous files; markers alone don't authorize overwrites. Use `writeIntegrationFile` for shared files.
- **Don't create an agent's home.** Gate every write on the directory existing, so a machine that never ran the agent gets nothing. Honour a home override from the environment only when it is absolute.
- **Leave the user's content alone.** In a shared file, write between markers (`injectWmuxBlock`, `stripWmuxBlock`) and keep their keys. A file without wmux's marker isn't ours to delete, even at wmux's usual path.
- **Instruction text has one source:** `resources/claude-instructions.md`, rendered by `agent-instructions.ts`.

## Settings and launch-local integrations

- **Settings → Agents is flat.** `AgentIntegrationSettings.tsx` owns automatic status, provider controls and per-agent restore toggles. Keep `agentPreferences` (local behavior) separate from `workspacePrefs.restore<Agent>Sessions` (all default OFF) and persistent file inventory.
- **Local defaults are ON, not home-write consent.** Native Pi instructions and local Claude status default ON. Pi instructions apply only to new Native Pi launches, independently of optional persistent instructions or status extensions. There is no Terminal Pi action or launch-local terminal status extension. `claude-pane-integration.ts` adds the bundled status plugin to new panes, including WSL. Never intercept bare agent commands with PATH wrappers or write shell profiles to enable these features.
- **Prevent duplicate Claude reports.** Inspect the effective agent home/configuration before enabling the local Claude resource or persistent status install. WSL Claude remains a separate, distro-specific persistent action. Native Pi instructions do not block Pi's explicit persistent install/remove actions; keep their ownership checks and confirmations.

## Hooks and plugins

- **Hook command bytes come from `claude-context.ts`** (`applyWmuxHooks`, `wmuxEventHookCommand`). Grok dedupes handlers on the exact command, so a respelled string runs every hook twice.
- **Tag a Claude-shaped payload with its provider.** Qwen's hooks pass `--provider qwen`, or `wmux-hook.js` would record its session as Claude's and a restore would type `claude --resume <qwen-id>`.
- **Bump the version marker on plugin changes.** Markers identify versions, not ownership. Preserve exact recognition of earlier shipped files, including Windows line endings, and test that edited copies stay untouched.
- **OpenCode's plugin file has export rules** that break loading if ignored. They're in the `opencode-context.ts` header.
- **Assume old copies.** Hook scripts and plugins are copied into the user's home and can outlive an upgrade, so main and the renderer validate what they receive rather than trusting the sender's version.
- **`resources/` holds checked-in copies.** `resources/cli/*.js` is built from `src/cli/`, and `npm run verify:resources` fails on drift. For regenerating them or shipping a new file, see the `wmux-release` skill.

## Restoring sessions

A provider's session handle goes from the agent's report, to `agent-state.ts`, to `session.json`, to a restored pane's launch command. Adding a provider touches:

| Area | Files |
|------|-------|
| Main | `<agent>-resume.ts` (validator, prune), `agent-state.ts` (`SESSION_VALIDATORS`), `agent-state-rpc.ts`, `index.ts` (startup prune, quit refusal). `agent-session-persistence.ts` stamps all providers in one pass. |
| Shared | The `SurfaceRef` field and `AGENT_SESSION_FIELD` mapping in `src/shared/types.ts` |
| Pane | `store/split-utils.ts` (`applyMintedIds` drops the handle from a copied surface). Do not thread session props through React. |
| Launch | `hooks/claude-resume-command.ts` (`withAgentResume` at PTY creation only), `hooks/agent-launcher.ts` |
| Setting | `workspacePrefs.restore<Agent>Sessions` in `store/settings-slice.ts`, `AgentIntegrationSettings.tsx` (Settings → Agents), `i18n/locales/` |

Rules every provider follows:

- **Off by default, and off costs nothing.** With Codex restore off there is no PATH shim and no `where codex.exe`.
- **The handle gets typed into a shell, so validate it strictly** where it is reported and again in the renderer. Reject what isn't this pane's main session: a Qwen subagent's id, an OpenCode shared-server session.
- **Keep or release.** A PTY exit or crash keeps the handle, since the conversation still exists. A deliberate exit releases it. A release that arrives while wmux quits is refused, so add the method to that check in `routeSpecialV2`.
- **Late reports.** Reports from a previous session can land after a release. If your agent can do this, gate on a sequence number as `PiSeqGate` does.
- **Never substitute a new conversation for a missing one.** Check each provider's pruning rules. On macOS `pruneRestoredPiSessions` retains a terminal's requested Pi session through PTY creation so a missing or empty file causes an explicit refusal, not an unintended new session.
- **Respect the user's launcher.** A launcher already in the pane's startup commands keeps its args, and one that means something else (`--no-session`) is left alone. See `mergePiResume`.

## Native agents are not terminal sessions

Share process supervision (`native-host.ts`, `native-launch.ts`, `native-target.ts`) and renderer attachment, presentation and composer (`NativeAgent/`). Launch only on explicit actions or exact saved-session hydration. Mounts attach read-only. Keep raw protocol objects in main and grant the same authenticated wmux CLI environment as Native Pi, including in the selected WSL distro. Never reuse credentials from the parent shell.

Native Codex uses one installed `codex app-server` stdio child per `codex` surface. Preserve effective CLI sandbox, approvals and reviewer; never inject terminal `--yolo` settings. Use the observed `thread.id` and pinned folder, not the latest rollout. An unused thread ID is not a restore handle. Treat `item/tool/requestUserInput` and approval requests as separate from terminal answers. Claim only the exact live request and never replay a response. Exercise `codex-native-*` tests and an isolated CLI with synthetic local responses before changing wire behavior.

## Native Pi is not a terminal session

`pi-native-host.ts` owns `pi --mode rpc` subprocesses on Windows, WSL and macOS, with a user-installed Node/Pi runtime, never Electron-as-Node or the SDK. `pi-native-target.ts` resolves the captured launch context; an explicit target must not fall back to another host or distro. Attaching is read-only: store/window destruction owns stopping, not React unmount. Shutdown sends RPC abort and awaits its response before stdin EOF, then applies bounded cleanup.

`resources/pi-extension/wmux-ask.js` is loaded only for Native Pi launches, without writing Pi's extension directories. Main validates staged questions, binds answers to the complete observed batch/request IDs and context, and rebuilds option labels itself (`pi-questions.ts`). Keep these request IDs distinct from `agent-state.ts` numeric `promptId`s. HTML previews use isolated `pi-question-previews.ts` views with no network or browser-profile/automation access.

## Tests

Follow `tests/unit/qwen-context.test.ts`, `qwen-resume.test.ts` and `wmux-hook-qwen.test.ts`. Cover install, removal and the gate on the agent's home, plus every rejected id shape. For settings, local Claude launches and Native Pi, also follow `agent-integration-settings.test.ts`, `claude-pane-integration.test.ts`, `pi-native-host.test.ts` and `pi-native-ask-extension.test.ts`; preserve no-home-write and stale-answer checks.
