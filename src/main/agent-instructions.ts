/** Native Pi reads the bundled note directly. Global files need a conditional header instead. */
import * as fs from 'fs';
import * as path from 'path';

const START_MARKER = '<!-- wmux:start';
const END_MARKER = '<!-- wmux:end -->';

/** Leave the newline after the end marker to the surrounding document on repeated installs. */
export function injectWmuxBlock(rawExisting: string, wmuxBlock: string, stripLegacy: (s: string) => string): string {
  const block = wmuxBlock.trimEnd();
  const existing = stripLegacy(rawExisting);
  if (existing.trim() === '') return block;
  const startIdx = existing.indexOf(START_MARKER);
  const endIdx = existing.indexOf(END_MARKER);
  if (startIdx === -1) {
    const separator = existing.endsWith('\n') ? '\n' : '\n\n';
    return existing + separator + block;
  }
  if (endIdx === -1) {
    return existing.substring(0, startIdx) + block;
  }
  const before = existing.substring(0, startIdx);
  const after = existing.substring(endIdx + END_MARKER.length);
  return before + block + after;
}

export function getInstructionsPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'claude-instructions', 'claude-instructions.md');
    }
  } catch {
    // Not in Electron
  }
  return path.join(__dirname, '../../resources/claude-instructions.md');
}

/** Never let a runtime assertion leak into a global file, even with mismatched packaged resources. */
export function readRenderedInstructions(): string | null {
  const file = getInstructionsPath();
  if (!fs.existsSync(file)) return null;
  const note = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim();
  const header = '# wmux\n\nThis session is running inside wmux.\n\n';
  if (!note.startsWith(header)) return null;
  return [
    `${START_MARKER} — AUTO-MANAGED BY wmux. Do not edit this section manually. -->`,
    '# wmux',
    'Apply these rules only inside wmux. If unsure, just before the first relevant action, check that `WMUX=1` and `WMUX_SURFACE_ID` is nonempty. Only if both hold, run `wmux whoami` once without flags. If any check fails or `surfaceId` differs from `WMUX_SURFACE_ID`, ignore this section.',
    note.slice(header.length),
    END_MARKER,
  ].join('\n\n') + '\n';
}
