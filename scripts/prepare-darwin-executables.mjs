#!/usr/bin/env node
import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// node-pty 1.1.0 publishes its Darwin helper without execute bits, so both
// development and electron-builder copies fail when the native addon spawns it.
if (process.platform !== 'darwin') process.exit(0);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executables = [
  `node_modules/node-pty/prebuilds/darwin-${process.arch}/spawn-helper`,
  'src/cli-bin/wmux',
];

for (const executable of executables) {
  await chmod(path.join(root, executable), 0o755);
}
