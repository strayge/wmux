# Local HTML previews

Open an HTML file in the calling terminal's workspace side panel:

```sh
wmux browser open ./preview.html --panel
wmux browser --panel open --dir ./site --entry index.html --js
wmux browser reload --panel
```

A single-file preview serves only that HTML file. Use `--dir` for relative CSS, images, fonts and other assets. Authored JavaScript is disabled unless `--js` is supplied. External network access, popups, downloads and form submissions are blocked.

Previews are display-only: there is no selection/result API or browser automation. Reload explicitly (from the toolbar or CLI) to reread disk; there is no file watcher. Opening an HTTP(S) URL replaces the preview with the ordinary automated browser panel.

Previews are temporary, never saved in sessions, and unavailable through remote CLI targets. They do not switch workspace focus or take over a docked panel. `--panel` can precede the verb or follow its arguments; retain upstream prefix syntax for literal `type`, `fill` and `eval` payloads.
