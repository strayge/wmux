/**
 * Pi's extension scopes instructions to wmux sessions without installing them in
 * personal context files. Compact shared rules load automatically without a separate
 * reference file. Instructions and status reporting have independent consent.
 * Pi 1.10.0 supports a named system prompt section without overriding APPEND_SYSTEM.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readRenderedInstructions } from './agent-instructions';
import { isWmuxPluginFile } from './agent-plugin-file';

/** Keep old context locations discoverable for the explicit instructions action. */
export const PI_CONTEXT_FILE_NAMES = [
  'AGENTS.override.md',
  'AGENTS.md',
  'AGENTS.MD',
  'CLAUDE.md',
  'CLAUDE.MD',
] as const;

export interface PiExtensionFeatures {
  instructions: boolean;
  hooks: boolean;
}

/**
 * `~/.pi/agent`, honouring the same env override pi itself honours.
 *
 * `PI_CODING_AGENT_DIR` is read here only when it is set in wmux's OWN
 * environment — a user who exports it machine-wide, which is the case worth
 * covering. A value set per-shell, after wmux launched, is unknowable from here
 * and falls back to the default; that is a miss (no block, no extension), never
 * a write to the wrong place.
 */
export function getPiAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  const paths = process.platform === 'win32' ? path.win32 : path.posix;
  if (override) {
    // pi expands a leading `~` itself; do the same so the two agree on the path.
    if (override === '~') return os.homedir();
    if (override.startsWith('~/') || override.startsWith('~\\')) {
      return paths.join(os.homedir(), override.slice(2));
    }
    if (paths.isAbsolute(override)) return paths.normalize(override);
  }
  return path.join(os.homedir(), '.pi', 'agent');
}

/** Pi discovers the directory through its index.js entry point. */
export function getPiExtensionPath(agentDir = getPiAgentDir()): string {
  return path.join(agentDir, 'extensions', 'wmux', 'index.js');
}

/**
 * The shipped source, in the packaged app and in `npm run dev` alike.
 *
 * `pi-extension` must stay a literal argument to `path.join(process.resourcesPath, …)`:
 * tests/unit/packaging.test.ts scans for exactly that shape to prove the
 * directory is in extraResources, and a computed name escapes the scan. That
 * check exists because this failure has shipped twice already (#81, #149) — the
 * dev fallback below works perfectly while the installed build has no file.
 */
function getPiExtensionSrcPath(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'pi-extension', 'wmux.js');
    }
  } catch { /* not running under Electron */ }
  return path.join(__dirname, '../../resources/pi-extension/wmux.js');
}

/** Inherited terminal environment is not proof of a live wmux launch. */
export function piInstructions(): string | null {
  return readRenderedInstructions()?.trim() ?? null;
}

/** Embed a consent snapshot so changes apply on Pi's next reload, without polling. */
export function ensurePiExtension(features: PiExtensionFeatures, dest = getPiExtensionPath()): void {
  if (!fs.existsSync(getPiAgentDir())) return;
  const instructions = features.instructions ? piInstructions() : '';
  if (instructions === null) throw new Error('wmux Pi instructions are unavailable');
  try {
    const srcPath = getPiExtensionSrcPath();
    if (!fs.existsSync(srcPath)) {
      console.warn('[wmux] pi extension source not found at', srcPath);
      return;
    }
    const src = fs.readFileSync(srcPath, 'utf-8');
    // Pi prefers these entry points over index.js; do not migrate into a user's extension.
    if (['index.ts', 'package.json'].some(name => fs.existsSync(path.join(path.dirname(dest), name)))) {
      console.warn('[wmux] Leaving an existing pi extension directory untouched');
      return;
    }
    const legacy = path.join(path.dirname(dest), '..', 'wmux.js');
    const target = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf-8') : null;
    const previous = fs.existsSync(legacy) ? fs.readFileSync(legacy, 'utf-8') : null;
    if ((target !== null && !isWmuxPluginFile(target)) || (previous !== null && !isWmuxPluginFile(previous))) {
      console.warn('[wmux] Leaving an unmanaged pi extension untouched');
      return;
    }
    const rendered = `${src.trimEnd()}\n\nwmuxExtension.config = ${JSON.stringify({ instructions, hooks: features.hooks })};\n`;
    if (target !== rendered) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, rendered, 'utf-8');
      console.log('[wmux] Installed the wmux pi extension to', dest);
    }
    if (previous !== null) fs.unlinkSync(legacy);
  } catch (err) {
    console.warn('[wmux] Failed to install the pi extension:', err);
  }
}

/** The legacy wording is retained only to recognize exact pre-receipt installations. */
export function piInstructionsForReference(reference: string, hooks: boolean, version: 'legacy' | 'v10' | 'v11' = 'v11'): string {
  const lines = ['# wmux', 'This session is running inside wmux; no presence check is needed.'];
  if (version === 'v11') {
    lines.push('The rules below are for the interactive pane owner. Delegated workers: return questions and results to your parent. Never report the parent’s state. Don’t ask the user directly or open visible UI unless explicitly delegated.');
  }
  return [
    ...lines,
    version === 'legacy' ? '- Prefer `wmux browser` for browsing so the user can watch; an explicit user tool choice takes precedence.'
      : '- Use `wmux browser` when the user needs to see or interact with the page. For invisible checks use your usual tools. Honor the user’s explicit tool choice.',
    '- Open documents for user review with `wmux markdown` instead of dumping them into the terminal.',
    version !== 'v11' ? '- When asking the user a question, declare `wmux report-agent --blocked` with the actual answer keys/text; report `--unblocked` after acting on the answer.'
      : hooks ? '- Pi status hooks automatically report when dialogs open and close, including `ask_user`. Do not manually report waiting, resuming or answer choices for these dialogs.'
        : '- Pi status hooks are off. Use `wmux report-agent --blocked` before waiting for input. For tool dialogs send only a reason, never choices. Clear your own wait with `--unblocked` after answering or cancellation.',
    hooks && version !== 'legacy' ? '- Supported Pi subagents are tracked automatically. Use `wmux report-subagent` and `--done` only for other background workers.'
      : '- Declare background workers with `wmux report-subagent` and mark them `--done` when finished.',
    `Before using these commands, read \`${reference}\` for syntax, examples, and limitations.`,
    'If wmux is unavailable, report the failure and use your normal tools.',
  ].join('\n');
}

/**
 * Remove the wmux pi extension (#132).
 *
 * Guarded on the version marker, exactly as the OpenCode plugin is: a
 * `wmux.js` the user wrote or vendored themselves has no marker and stays where
 * it is. Uninstalling wmux's integration must never delete somebody else's file
 * that happens to share a name.
 */
export function removePiExtension(): void {
  try {
    const dest = getPiExtensionPath();
    const legacy = path.join(getPiAgentDir(), 'extensions', 'wmux.js');
    let removedEntry = false;
    for (const file of [dest, legacy]) {
      if (!fs.existsSync(file) || !isWmuxPluginFile(fs.readFileSync(file, 'utf-8'))) continue;
      fs.unlinkSync(file);
      if (file === dest) removedEntry = true;
      console.log('[wmux] Removed the wmux pi extension from', file);
    }
    const dir = path.dirname(dest);
    if (removedEntry && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch (err) {
    console.warn('[wmux] Failed to remove the pi extension:', err);
  }
}
