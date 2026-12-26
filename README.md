<p align="center">
  <img src="resources/icons/icon.png" alt="" width="72" height="72" />
</p>

<h1 align="center">wmux</h1>

<p align="center">
  <strong>Six agents. Which one needs you?</strong><br />
  Run coding agents side by side on Windows, WSL and Apple Silicon Macs.
</p>

<p align="center">
  <a href="https://github.com/amirlehmam/wmux/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/amirlehmam/wmux?style=flat-square&label=release&color=1e90ff" /></a>
  <a href="https://github.com/amirlehmam/wmux/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/amirlehmam/wmux/total?style=flat-square&color=1e90ff" /></a>
  <img alt="Windows x64" src="https://img.shields.io/badge/platform-Windows%20x64-1e90ff?style=flat-square" />
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-1e90ff?style=flat-square" /></a>
</p>

<p align="center">
  <a href="https://github.com/amirlehmam/wmux/releases/latest"><strong>Download for Windows</strong></a> ·
  <a href="https://wmux.org">wmux.org</a> ·
  <a href="#install">Install</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#documentation">Docs</a>
</p>

https://github.com/user-attachments/assets/0c2f9a1e-5deb-4794-b01e-7c66ae1f1ece

<p align="center"><sub>The one-minute wmux film. Terminal output is staged for the demo.</sub></p>

---

Run Claude Code in one pane, Codex in the next, your tests below them and the dev server in a browser on the right. The sidebar tells you which agents are working and which one is waiting for you, and one shortcut takes you there.

wmux runs the command-line tools you already have, with the accounts you already pay for. It sells no agent and adds no account.

## Install

This `universal` branch is a personal fork. For its changes, [build from this checkout](#build-and-contribute). On Apple Silicon, follow the [local macOS instructions](#local-macos-build-apple-silicon-experimental). The website, release badges and Windows downloads below refer to upstream wmux, not this fork.

Upstream **Windows x64** releases:

| Format | How to use it |
| --- | --- |
| [Installer](https://github.com/amirlehmam/wmux/releases/latest) | Download `wmux-<version>-setup.exe` and run it. |
| [Portable ZIP](https://github.com/amirlehmam/wmux/releases/latest) | Download `wmux-<version>-win-x64.zip`, extract it, and run `wmux.exe`. |
| [Scoop](https://scoop.sh) | Run the commands below. |

```powershell
scoop bucket add wmux https://github.com/amirlehmam/wmux
scoop install wmux/wmux
```

Installer and ZIP installs update through **Settings → Help → Check for updates**; Scoop installs use `scoop update wmux`. Settings and saved sessions live in `%APPDATA%\wmux`, including for the ZIP.

Windows may show a SmartScreen warning for unsigned releases. Use the upstream release links above.

<details>
<summary>Update controls</summary>

On Windows, turn off **Settings → General → Automatically check for updates** to skip background checks but keep manual checks in Help. Set `WMUX_DISABLE_UPDATER=1` to disable the updater. For unattended installer downloads, `WMUX_MIN_RELEASE_AGE_DAYS` sets the minimum release age (3 days by default). A manual update check bypasses that delay. Installing an update still requires confirmation.

</details>

## Your first five minutes

The shortcuts below use Windows notation. On macOS, use **Cmd** for **Ctrl** and **Option** for **Alt** in these examples.

1. Open wmux and pick a shell: PowerShell, Command Prompt, Git Bash or WSL on Windows; zsh or fish on macOS.
2. Open your project with **Ctrl+O** and start your agent as usual.
3. Split right with **Ctrl+D** or down with **Ctrl+Shift+D**. Put tests, a dev server or a second agent beside the first.
4. Press **Ctrl+Shift+A** for the agent navigator, or **Ctrl+Shift+B** to jump to the agent waiting for you.

Start your agents normally. wmux doesn't install or remove hooks on startup. Compatible terminals can report basic activity without any setup. For more detail, see **Settings → Agents**.

## What it does

### Every agent, one window

Split panes in any direction, drag tabs between them and zoom the one you are reading. Group the terminals of a project into a workspace, and save the layout to reuse it. Each pane keeps its own shell, folder and colours. wmux ships dark and light appearances, bundled terminal themes and an importer for Windows Terminal and Ghostty settings.

For a setup the whole team shares, commit a [`wmux.workspace.json`](docs/workspace-manifest.md). It opens the panes, folders, commands and browser tabs your project needs:

```powershell
wmux workspace open
```

### See who needs you

The sidebar gathers agent activity, working folders, Git branches and listening ports. The agent navigator lists blocked agents first, and a notification brings you back when an agent finishes or asks something.

Right-click a tab and choose **Mute notifications** to silence its desktop and Remote Console alerts, including the terminal bell. Existing desktop notifications are marked read. The crossed-out bell follows the tab when you move it or restore a session. Agent status and questions stay visible. Failed SSH uploads show a quiet error inside the tab. Choose **Unmute notifications** to receive new alerts again.

Activity comes from agent integrations and, for supported tools, from reading the screen. How much wmux can report depends on the agent: a recognized agent does not always expose a reliable working or waiting state.

In **Native Codex** and **Native Pi**, drop local files into the message box to insert their paths. The agent may need permission to read them. To attach an image directly, paste it with **Ctrl+V** (**Cmd+V** on macOS). Click the numbered chip to preview it or **×** to remove it. Press **Enter** to send with or without a caption. Attach up to four PNG, JPEG, WebP or GIF images per message (8 MiB total). Use an image-capable model. Your agent may save sent images in its conversation history.

### Native Codex (experimental)

Choose **Native Codex** beside **+** or **New Native Codex** in the command palette. You can assign a shortcut in **Settings → Shortcuts → Agents**. Install `codex` and `node` on PATH and sign in with the CLI first. Use the selected WSL distro’s own installations for WSL. Native tabs support macOS, Windows and WSL, not SSH. Run `codex` in a terminal for the full TUI.

Each tab starts fresh. Use **⋯** to start a new session, reopen a recent session in this folder, or fork the current conversation. Sending during a turn steers it; **Stop** interrupts it. Questions and approvals appear above the composer. [Saved native tabs](docs/codex-session-restore.md) reopen their exact recorded thread independently of the terminal resume switch.

**Permissions:** wmux uses your existing Codex sandbox and approval settings, including unrestricted configurations and automatic review. Like Native Pi, Codex receives authenticated wmux CLI access that can control other panes and embedded browsers. Its sandbox can still block the local connection. Review any request to run a command outside the sandbox before approving it. Only use this with trusted projects. wmux does not change your Codex config or handle login.

### Native Pi (experimental)

Run `pi` in a terminal for the full TUI, or choose **Native Pi** beside **+** or **New Native Pi** in the command palette for a conversation pane. Both options use your installed Pi. You can assign **New Native Pi** a shortcut under **Settings → Shortcuts → Agents**. Native Pi opens in the current folder on macOS, Windows or WSL. Install Pi with npm and make `node` and `pi` available on PATH (inside the selected distro for WSL). SSH origins are unsupported.

Native Pi includes `wmux_ask` without changing how `pi` runs in a shell or installing global hooks. Pi can post questions and keep working. Review them above the composer, add notes even on options you didn't choose, then **Send all** to reply in one message. Questions aren't approvals. Unsent drafts and questions last only for the live conversation.

Drag the divider up for more room; double-click it to reset. Small offline HTML examples run inline; **Open ↗** shows a temporary preview panel. Click once to activate a preview. Exploring it never selects an answer. Question attachments are snapshots of files under Pi's working directory, not live files.

Other custom TUI widgets, including pi-ask, are unavailable over RPC. Extensions whose `session_start` hooks await UI before RPC stdin is installed (known with Windows Pi 1.6.0) can prevent initialization.

Saved native conversations auto-resume independently of terminal restore settings; unused panes stay inactive. Failures offer **Retry** or **Start new session**, never a silent fresh conversation. **Start new session** replaces the saved association only after startup succeeds. Duplicate-writer protection is not cross-process locking: do not open the same session file in another Pi process.

### A browser beside the code

Open a local dev server or the docs in the browser panel with **Ctrl+Shift+I**. Agents drive it from the CLI: navigate, read the page, click elements and take screenshots, while you watch it happen. Links open in wmux or in your system browser, as set in **Settings → Browser**.

Each tab and side panel has its own cookies and site storage. Closing it or quitting wmux clears that data. Restoring a tab restores its URL and surface ID, not its login. Authenticated local agents can operate **any** open wmux browser, including tabs in other workspaces.

Install `agent-browser` for automation (`npm install -g agent-browser@0.45.1`). It drives the page you see, not another Chrome instance. Moving a tab or docking the panel keeps the live page. During menus, dialogs and layout drags, wmux may show a still frame while the page keeps running.

Clicks use Chromium’s input system. Clicks and screenshots work without focus in background tabs, in other workspaces and while the window is minimized on Windows or macOS. If the window is hidden (for example, Cmd+H on macOS), show it first.

Use `wmux browser list` to find the full `surfaceId`. Pass it with `--surface` for changes to an existing tab, including `eval`. `open` creates a fresh tab and rejects `--surface`. Reads can omit it only if the caller's workspace has one browser. Take a new snapshot after navigation, another snapshot or an idle disconnect. A page can replace a control with another of the same name and role, so check the page before repeating an action.

**Upgrading:** `--panel` and engine selection are gone. Remove any old wmux DevTools MCP entry pointing to `localhost:9222` from your agent settings. wmux no longer serves that endpoint and another application may use it.

### Review without leaving the terminal

Open the file explorer with **Ctrl+Shift+X** or the Git view with **Ctrl+Alt+G**. Browse working changes, compare a branch against its base and read the commit graph. The Git view stays on the repository you opened while you move between agent panes. Drag files or folders from Windows Explorer onto the file explorer to copy them into a folder, on a Windows folder, a WSL folder or an ssh workspace; a progress bar shows long copies and asks before replacing a name that exists. Entries can be dragged back out of the explorer to Windows Explorer or the desktop; an ssh file is fetched first (a bar shows it) and then dragged, or saved with right-click, Download to….

The file viewer handles quick edits, and Markdown panes render plans and docs with diagrams and math. Git worktree workspaces give parallel tasks their own checkout when they touch the same repository.

### Script it from any pane

Every terminal wmux opens has the `wmux` CLI on its PATH, so you, your scripts and your agents can open workspaces, read a pane, drive the browser or send a notification. See [CLI](#cli) below.

### Pick up where you left off

wmux restores workspace layouts, tabs and working folders. Shells start again; running processes do not survive a restart.

To resume terminal conversations, enable **Resume on workspace restore** under the agent in **Settings → Agents**. It’s off by default and independent of status reporting. See the notes for [Codex](docs/codex-session-restore.md) and [omp](docs/omp-session-restore.md).

Keeping terminal output across restarts is also opt-in, under **Settings → Terminal → Scrollback**. That output is stored locally as unencrypted text and can contain anything printed in the terminal. Named sessions never archive it.

### Check in from your phone

The optional Remote Console shows agent activity and mirrors terminal panes in a phone browser. Send text, use the key bar, or answer a choice an agent is waiting on.

Remote Console is off by default. Turn it on in **Settings → Remote**. It listens on loopback by default; use Tailscale or an SSH tunnel, then pair your phone. You can also bind to the LAN, but plain HTTP is viewer-only unless you explicitly allow insecure control. The settings page has the connection steps and lets you revoke a device.

## Bring your own agents

**Automatic terminal status** is on by default. When an agent supports OSC 7501, its activity appears in the sidebar without a plugin. These reports are display-only: they can't authorize actions, supply answers or restore a conversation.

**wmux-only features** are on by default unless you’ve saved a different preference. They don’t edit agent files. Expand the agent in **Settings → Agents** to change them, then open a new terminal or native pane.

- **Pi:** Open **Native Pi** for the conversation UI, or open a **Terminal** and run `pi` as usual. Native Pi has its own status, questions and instructions. The optional Pi extension adds status or instructions to `pi` in a wmux terminal.
- **Claude Code:** Enhanced status uses a local plugin in new terminals. It needs Claude Code 2.1.280+ and permission to load plugins. Windows and macOS need Node.js on PATH. WSL uses Python 3 and Windows interop instead of Linux Node.js, and skips local reports when persistent wmux hooks are present. The plugin omits prompt text, notification text, file paths and task descriptions. Persistent Claude hooks can report these details.

**Install…** and **Remove…** change the selected agent’s files, including for launches outside wmux. Review the paths before confirming. For WSL or Hermes, select a running distro or a specific profile. Turn off Claude Code’s overlapping enhanced status before installing its persistent hooks. Pi’s optional installed integrations remain available alongside Native Pi instructions. wmux leaves existing integrations alone and won’t repair a removed entry or act on an old blanket grant.

**Upgrading:** When **Settings → Agents** shows **Update available**, remove and reinstall that agent’s instructions, then start a new session. This replaces older guides with a short note that applies only inside wmux. Use `wmux help browser` and `wmux help markdown` for details. Status comes from the agent or its integration, not manual reporting by the model. Without hooks, some questions and background tasks may not appear in the sidebar. wmux leaves unverifiable files for manual review.

| Agent | What wmux adds |
| --- | --- |
| Claude Code | Local status plugin, or persistent instructions and hooks. WSL hooks are per distro. |
| Codex | Opt-in conversation restore in native Windows PowerShell or Command Prompt, without hooks |
| OpenCode | A plugin and an `AGENTS.md` block, plus session resume ([details](docs/opencode-plugin.md)) |
| Qwen Code | Hooks, instructions and session resume |
| Kiro | A wmux steering file in your Kiro folder |
| Pi | Native Pi needs no install. Optional extension for instructions, status, subagent activity and session resume in terminals |
| omp (Oh My Pi) | An extension, an `AGENTS.md` block and session resume |
| Grok Build | Hooks and a rules file in an existing Grok home |
| Hermes | Status plugin and pane routing for the selected profile |
| Antigravity CLI | A plugin and conversation resume for `agy` |

**Recognized.** wmux labels the pane as an agent from its command line and installs nothing: Gemini CLI, Cursor Agent, Copilot CLI, Cline, Aider, Amp, Droid, Goose and Crush.

Any other command-line tool runs in a pane as usual.

## Keyboard shortcuts

| Action | Default shortcut |
| --- | --- |
| Open a project folder | **Ctrl+O** |
| New workspace | **Ctrl+N** |
| New tab | **Ctrl+T** |
| Split right / down | **Ctrl+D** / **Ctrl+Shift+D** |
| Move focus between panes | **Ctrl+Alt+Arrow** |
| Zoom the current pane | **Ctrl+Shift+Enter** |
| Agent navigator | **Ctrl+Shift+A** |
| Jump to a waiting agent | **Ctrl+Shift+B** |
| File explorer | **Ctrl+Shift+X** |
| Project Git view | **Ctrl+Alt+G** |
| Browser panel | **Ctrl+Shift+I** |
| Markdown pane | **Ctrl+Shift+M** |
| Command palette | **Ctrl+Shift+P** |
| Settings | **Ctrl+,** |
| Shortcut reference | **F1** |

On macOS, use **Cmd** instead of **Ctrl** and **Option** instead of **Alt** in this table. Copy and paste with **Cmd+C/V**; **Ctrl+C** still interrupts terminal jobs. Tab cycling stays on **Ctrl+Tab** and **Ctrl+Shift+Tab**.

Rebind shortcuts in **Settings → Shortcuts**, including the workspace and tab number-row shortcuts.

## CLI

`wmux` is available inside the terminals it opens. The local CLI uses an authenticated named pipe on Windows or a Unix socket on macOS.

```powershell
wmux ping
wmux new-workspace --title "Frontend" --panes 2 --layout columns
wmux list-workspaces
wmux tree

# Inspect agent activity and terminal output
wmux agent-state
# Copy promptId and choice from that snapshot to answer a blocked pane
wmux answer-agent --surface <surfaceId> --prompt-id <promptId> --choice <choiceId>
wmux read-screen --lines 50

# Open a plan or a local preview
wmux markdown docs/plan.md
wmux browser open http://localhost:3000  # new tab, returns surfaceId
wmux browser list
wmux browser --surface <surfaceId> snapshot
wmux browser --surface <surfaceId> click <ref>  # copy the entire ref from the latest snapshot

# Notify yourself when a script finishes
wmux notify "Tests finished"

# Open an SSH workspace
wmux ssh user@host --title "Remote"
```

Run `wmux help` for the command list, or `wmux help <command>` for usage. Commands such as `send` treat `--help` as input. Commands that target a terminal accept a surface ID where documented, so a script can address one specific tab.

`answer-agent` requires an explicit surface and the snapshot's `promptId`, a positive safe decimal integer. If the answer is stale, inspect `wmux agent-state` again before choosing; the CLI never fetches a replacement prompt ID automatically.

For containers and remote machines, see the [devcontainer guide](docs/DEVCONTAINER.md). Paste and drop can upload files into direct SSH panes; [configuration and limitations](docs/config.md#remote-file-upload) explain when that applies.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Configuration](docs/config.md) | `~/.wmux/config.toml`, themes, key remaps and file uploads |
| [Workspace manifests](docs/workspace-manifest.md) | Project layouts, startup commands and dependencies |
| [WSL file explorer](docs/wsl-explorer.md) | Directory reporting and files across Windows and WSL |
| [Remote workspace views](docs/remote-workspace-views.md) | The explorer, Git view and Diff tab on an ssh host or a WSL folder, and copying files in and out |
| [Devcontainers](docs/DEVCONTAINER.md) | Connecting container shells to the desktop app |
| [OpenCode integration](docs/opencode-plugin.md) | Plugin behavior, compatibility and troubleshooting |
| [Codex session restore](docs/codex-session-restore.md) | Resuming the right conversation in each tab |
| [ChatGPT Web dictation](docs/chatgpt-web-dictation.md) | Account setup, microphones and dictating into a terminal |
| [omp session restore](docs/omp-session-restore.md) | Transcript tracking and restore behavior |
| [Crash reports](docs/crash-reports.md) | Collecting a useful report without sending a memory dump |

Looking for a recent change? Read the [release notes](https://github.com/amirlehmam/wmux/releases).

## Build and contribute

wmux uses Electron, React, TypeScript, Zustand, xterm.js and node-pty. Run these commands from the `universal` checkout. On Windows, use Git and a current Node.js LTS:

```powershell
npm ci
npm run build:main
npm run dev
```

Clone into a short path without spaces, such as `C:\dev\wmux`, to avoid native build and packaging issues.

```powershell
npm test
npm run typecheck
npm run lint
npm run build:renderer
```

The main process lives in `src/main`, the UI in `src/renderer` and the CLI in `src/cli`. [AGENTS.md](AGENTS.md) describes the module boundaries and conventions. Release builds run in GitHub Actions when a version tag is pushed.

### Local macOS build (Apple Silicon, experimental)

Use Git, Node.js 22.12 or newer, npm and Xcode Command Line Tools. macOS includes zsh. Install fish and any agent CLIs separately. Pi and Codex can run in terminals or native panes. Manual browsing and tab management work without `agent-browser`.

```sh
npm ci
npm test
npm run typecheck
npm run build:mac
codesign --verify --deep --strict release/mac-arm64/wmux.app
```

Copy `release/mac-arm64/wmux.app` to a local folder and open it in Finder. This build is ad-hoc signed for local use only, without notarization or automatic updates. Settings and saved sessions live in `~/Library/Application Support/wmux-macos` by default. Back up your sessions before switching. Closing the last window or pressing Cmd+Q saves the layout and ends live processes.

For development, run `npm run build:main` before `npm run dev`.

Use [upstream issues](https://github.com/amirlehmam/wmux/issues) for bugs you can reproduce on upstream wmux. Include the version, OS, shell, reproduction steps and expected behavior. On Windows, start with `wmux crash-report` for crashes. Never attach a memory dump: it can contain credentials.

## Credits and license

wmux started as an independent Windows implementation inspired by [cmux](https://github.com/manaflow-ai/cmux), and reuses none of its code. The agent visibility model was also influenced by [herdr](https://github.com/herdrdev/herdr).

Licensed under [MIT](LICENSE).
