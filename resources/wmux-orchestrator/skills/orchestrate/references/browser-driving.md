# Driving the wmux browser panel from the CLI

`wmux browser` drives embedded Chromium tabs/panels, not external or streamed
Chrome. Tabs have isolated, memory-only site data cleared on close/quit; docking
keeps the same tab. Only automation needs `agent-browser`, installed on the wmux
host (Windows for WSL callers), not a separate browser or browser MCP setup.

## Core workflow

```bash
wmux browser list                                      # discover browser surfaces
wmux browser open <url>                                # fresh web tab; returns surfaceId
wmux browser --surface <full-surf-ID> snapshot          # accessibility tree with element refs
wmux browser --surface <full-surf-ID> click <ref>
wmux browser --surface <full-surf-ID> fill <ref> "text"
wmux browser --surface <full-surf-ID> navigate <url>     # navigate the existing tab
wmux browser --surface <full-surf-ID> get-text
wmux browser --surface <full-surf-ID> eval "<js>"
wmux browser --surface <full-surf-ID> screenshot
```

`list` returns `{browsers:[{surfaceId,workspaceId,workspaceName,title,url}]}`.
Keep the full `surfaceId` returned by `open`, or select the intended surface from
`list`; URLs there redact credentials, query and fragment. Read-only commands
may infer only the sole browser in the caller workspace. Existing-tab writes
(including `eval`, back/forward/reload) require a full `surf-UUID`, never an alias,
`here` or the caller's terminal ID. Without caller context, use
`wmux browser open <url> --workspace <workspaceId>`; `open` cannot take `--surface`.
Never choose another workspace implicitly. See `wmux help browser` for all verbs.

## Sharp edges

- **Copy the complete `ref=` value, including its suffix.** A new snapshot, page change,
  restart or idle disconnect invalidates previous references. Inspect the result of an
  interrupted command before deciding whether another action is needed.
- Prefer `click` over JavaScript `.click()`: it sends a single left click through Chromium.
  Clicks and screenshots work without focus, including while minimized on Windows and macOS. Show hidden windows first (for example, after Cmd+H).

- Keep `eval` self-contained with an IIFE: `(() => { …; return 'result' })()`.
  Do not depend on bindings surviving later calls, navigation or driver restarts.

- **`snapshot` returns JSON `{tree,refCount}`**; parse `tree` with a JSON parser,
  not raw grep. `get-text` returns `{text}`, `eval` returns `{result}` and
  `screenshot` returns `{data}` (base64 PNG), not a saved image path.

- Bash expands unescaped `$` in double-quoted snippets; single-quote JS containing
  dollar signs. Put `--` before literal text containing `--surface`, `--workspace`
  or `--panel`, for example `wmux browser --surface <full-surf-ID> fill <ref> -- "--surface"`.
  This does not escape global `--remote` or `--token`; never pass either as a separate data argument.

- **No global CDP or browser MCP.** Leave existing browser/MCP entries and
  personal profiles untouched. Do not import cookies or launch Chrome as a workaround.

## Framework-specific input recipes

- Prefer `fill` for inputs. If a React input requires `eval`, plain `.value =`
  may not notify React; use the native setter and an input event:
  ```js
  (() => {
    const el = document.querySelector('#email');
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    set.call(el, 'user@example.com');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;
  })()
  ```

- For menus and custom selects, click the trigger and take a new snapshot before
  choosing an option. A framework may update the page asynchronously.

## Don't trust eval-polling for transient UI

Toasts, animations, and other short-lived UI can appear perfectly to the human watching the panel
while repeated `eval`/`get-text` polls report them absent (the poll cadence misses the
add/remove window). If transient UI "looks broken" only under polling: ask the user what they see
in the panel, or re-test with a long duration (e.g. `toast('x', { duration: 60000 })`) before
concluding the app is broken.
