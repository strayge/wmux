# xterm source patches

`npm ci`, `npm run dev` and `npm run build:renderer` run `scripts/patch-xterm.mjs`. It applies these diffs in memory to the TypeScript in each pinned npm package, rebuilds both entry points, and invalidates Vite's optimized dependencies only when the bundles change. Restart the dev server after editing a patch.

`--ignore-scripts` skips the install and dev hooks, but `npm run build:renderer` applies the patches explicitly before Vite runs. Calling `vite build` directly bypasses that step.

The patches are adapted from [Orca's MIT-licensed source patches](https://github.com/stablyai/orca/tree/325392ad042c71b39fb41e06f6ce98ae76133cee/config/patches/xterm-src) (see `LICENSE.orca`). Only the following changes are intended:

- `xterm`: release vacated scrollback slots.
- `addon-search`: bound wrapped-line scans and handle trimmed lines.
- `addon-serialize`: preserve intensity, inverse blanks, wide cells and trailing backgrounds. Do not emit OSC 8: saved history accepts drawing sequences only.
- `addon-image`: keep Kitty uploads across placement deletes, bound uploads and pending decoders, check dimensions and limit inflation. No filesystem transport.

When upgrading, check upstream for fixes first. Rebase remaining diffs against the new package's `src/` (paths `a/src/...` and `b/src/...`), update their versioned filenames and check the matching xterm build dependencies. Run `npm run postinstall`, `npm test` and `npm run build:renderer`.
