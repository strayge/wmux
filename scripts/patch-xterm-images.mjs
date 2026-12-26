import { readFileSync, writeFileSync } from 'node:fs';

// Fullscreen Pi clears placements before redrawing by image ID. The pinned addon
// frees the upload too. Remove this patch once upstream distinguishes d=a/i from d=A/I.
const addon = new URL('../node_modules/@xterm/addon-image/', import.meta.url);
const { version, main, module } = JSON.parse(readFileSync(new URL('package.json', addon), 'utf8'));
if (version !== '0.10.0-beta.335') throw new Error(`Review Kitty image retention for @xterm/addon-image ${version}`);

// Unlink both directions before disposing the bitmap: the normal eviction callback
// otherwise removes the original upload. Keep uppercase deletes and eviction intact.
const changes = [
  ['case"a":case"A":', `case"a":
    for (const id of this._kittyStorage.kittyIdToStorageId.keys()) this._kittyStorage.deletePlacement(id);
    break;
  case"A":`],
  ['case"i":case"I":', `case"i":
    if (e.id !== undefined) this._kittyStorage.deletePlacement(e.id);
    break;
  case"I":`],
  ['deleteById(e){this._images.delete(e);', `deletePlacement(id) {
    const storageId = this._kittyIdToStorageId.get(id);
    if (storageId === undefined) return;
    this._kittyIdToStorageId.delete(id);
    this._storageIdToKittyId.delete(storageId);
    this._storage.deleteImage(storageId);
  }
  deleteById(e){this._images.delete(e);`],
];

// npm ships separate precompiled CommonJS and ESM entry points, not a source build.
for (const entry of [main, module]) {
  const file = new URL(entry, addon);
  const original = readFileSync(file, 'utf8');
  let patched = original;
  for (const [before, after] of changes) {
    if (patched.includes(after)) continue;
    if (patched.split(before).length !== 2) throw new Error(`Unexpected Kitty image code in ${file}`);
    patched = patched.replace(before, after);
  }
  if (patched !== original) writeFileSync(file, patched);
}
