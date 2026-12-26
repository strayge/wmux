import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPatch, parsePatch } from 'diff';
import { build } from 'esbuild';

// npm ships the TypeScript sources alongside both bundles. Keep those sources
// pristine so repeated installs always build from the same input.
const root = fileURLToPath(new URL('../', import.meta.url));
const patches = path.join(root, 'patches/xterm');
const modules = path.join(root, 'node_modules/@xterm');
const entries = {
  'xterm': 'browser/public/Terminal.ts',
  'addon-search': 'SearchAddon.ts',
  'addon-serialize': 'SerializeAddon.ts',
  'addon-image': 'ImageAddon.ts',
};
const read = file => readFileSync(file, 'utf8');
const licenses = [read(path.join(modules, 'xterm/LICENSE')), read(path.join(patches, 'LICENSE.orca'))];
let changed = false;

for (const [name, entry] of Object.entries(entries)) {
  const dir = path.join(modules, name);
  const pkg = JSON.parse(read(path.join(dir, 'package.json')));
  const patch = read(path.join(patches, `${name}@${pkg.version}.patch`));
  const sources = new Map();
  for (const diff of parsePatch(patch)) {
    const file = path.join(dir, diff.oldFileName.slice(2));
    const contents = applyPatch(read(file), diff);
    if (contents === false) throw new Error(`Cannot patch ${file}`);
    sources.set(file, contents);
  }
  if (!sources.size) throw new Error(`Empty xterm patch for ${name}`);

  const notices = [...licenses];
  if (name === 'addon-image') {
    for (const dep of ['sixel', 'xterm-wasm-parts']) notices.push(read(path.join(root, 'node_modules', dep, 'LICENSE')));
  }
  // The .js entry is also loaded as a classic browser script by the remote fence harness.
  const globalName = path.basename(entry, '.ts');
  for (const [format, target] of [['esm', pkg.module], ['iife', pkg.main]]) {
    const loaded = new Set();
    const result = await build({
      entryPoints: [path.join(dir, 'src', entry)],
      bundle: true, minify: true, write: false, format, target: 'es2020',
      ...(format === 'iife' && {
        globalName,
        footer: { js: `if (typeof module !== 'undefined') module.exports = ${globalName};` },
      }),
      alias: { common: path.join(modules, 'xterm/src/common'), browser: path.join(modules, 'xterm/src/browser') },
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
      banner: { js: `/*! ${notices.join('\n')} */` },
      plugins: [{
        name: 'xterm-source-patches',
        setup(builder) {
          builder.onLoad({ filter: /\.ts$/ }, ({ path: file }) => {
            if (!sources.has(file)) return;
            loaded.add(file);
            return { contents: sources.get(file), loader: 'ts' };
          });
        },
      }],
    });
    if (loaded.size !== sources.size) throw new Error(`Unused xterm patch in ${name}/${target}`);
    const file = path.join(dir, target);
    const output = result.outputFiles[0].text;
    if (read(file) !== output) {
      // Vite includes the top-level patches directory mtime in npm's dependency
      // hash. Invalidate both optimized files and their immutable browser URLs.
      if (!changed) {
        const now = new Date();
        utimesSync(path.dirname(patches), now, now);
        changed = true;
      }
      writeFileSync(file, output);
    }
  }
}
