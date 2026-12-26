/** Tool-specific presentation stays inert and independent of the conversation component. */
import type { ReactNode } from 'react';
import { parseDiff } from '../Diff/diff-render';
import type { NativeAgent, NativeEntry } from '../../../shared/native-agent';
import type { Translator } from '../../i18n/core';
import './native-tool-output.css';

export interface NativeToolOutputOptions {
  outputExpanded: boolean;
  toggleOutput: () => void;
  t: Translator;
}
export interface NativeToolOutput {
  preview: ReactNode;
  body: ReactNode;
  summary: string;
}

type Row = { kind: 'add' | 'remove' | 'context' | 'separator'; text: string; number?: string | number };
const COLLAPSED_CHARS = 2400;
const MAX_CHARS = 120_000;
const MAX_ROWS = 1500;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function plain(text: string): string {
  // Strip terminal escapes rather than interpreting output as markup or controls.
  // eslint-disable-next-line no-control-regex -- Tool output can contain terminal control sequences.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex -- Keep only printable output, tabs and line breaks.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}
function outputText(entry: NativeEntry): string {
  const content = entry.message.content;
  return plain(typeof content === 'string' ? content : Array.isArray(content)
    ? content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '');
}
function shorten(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}
function outputButton(large: boolean, options: NativeToolOutputOptions): ReactNode {
  return large ? <button type="button" aria-expanded={options.outputExpanded} onClick={options.toggleOutput}>
    {options.t(options.outputExpanded ? 'pi.collapseOutput' : 'pi.expandOutput')}
  </button> : null;
}
function textBody(text: string, options: NativeToolOutputOptions): ReactNode {
  const limit = options.outputExpanded ? MAX_CHARS : COLLAPSED_CHARS;
  return <div className="native-tool-output">
    {text && <pre>{shorten(text, limit)}</pre>}
    {text.length > MAX_CHARS && options.outputExpanded && <small>{options.t('pi.outputTruncated')}</small>}
    {outputButton(text.length > COLLAPSED_CHARS, options)}
  </div>;
}

function piRows(diff: string): Row[] {
  return diff.split(/\r?\n/).map(line => {
    // Pi emits one sign, a padded line number, one space, then literal source.
    const match = /^([ +-]) *(\d+) (.*)$/.exec(line);
    if (match) return { kind: match[1] === '+' ? 'add' : match[1] === '-' ? 'remove' : 'context', number: match[2], text: match[3] };
    return { kind: /^\s*(?:…|\.{3})\s*$/.test(line) ? 'separator' : 'context', text: line };
  });
}
function patchRows(patch: string): Row[] {
  return parseDiff(patch).flatMap(hunk => [
    { kind: 'separator', text: hunk.header },
    ...hunk.lines.map((line): Row => ({ kind: line.type, number: line.newNum ?? line.oldNum, text: line.content })),
  ]);
}
function diffView(rows: Row[], label: string, preview = false): ReactNode {
  return <div className={`native-tool-output__diff${preview ? ' native-tool-output__preview' : ''}`} role="region" aria-label={label}>
    {rows.map((row, index) => <div key={index} className={`native-tool-output__line native-tool-output__line--${row.kind}`}>
      <span className="native-tool-output__sign">{row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}</span>
      <span className="native-tool-output__number">{row.number}</span>
      <pre>{row.text || ' '}</pre>
    </div>)}
  </div>;
}

/** Codex joins multiple file names, move destinations and patches. Preserve those boundaries verbatim. */
function codexRows(text: string): Row[] {
  return text.split(/\r?\n/).map(line => {
    if (/^(?:@@|diff --git |--- |\+\+\+ )/.test(line)) return { kind: 'separator', text: line };
    if (line.startsWith('+') || line.startsWith('-')) return { kind: line[0] === '+' ? 'add' : 'remove', text: line.slice(1) };
    return { kind: 'context', text: line };
  });
}

/** Unsupported tools retain NativePane's existing fallback and image ownership. */
export function nativeToolOutput(entry: NativeEntry, provider: NativeAgent, expanded: boolean, options: NativeToolOutputOptions): NativeToolOutput | undefined {
  if (entry.message.role !== 'toolResult') return;
  const pi = provider === 'pi';
  const command = entry.message.toolName === (pi ? 'bash' : 'commandExecution');
  if (!command && entry.message.toolName !== (pi ? 'edit' : 'fileChange')) return;
  const args = record(entry.message.args);
  const text = outputText(entry);
  if (command) {
    if (typeof args.command !== 'string') return;
    const timeout = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? ` (timeout: ${args.timeout}s)` : '';
    return {
      summary: `$ ${plain(args.command)}${timeout}`,
      preview: !expanded && text ? <pre className="native-tool-output native-tool-output__preview">{text.trimEnd().slice(-600).split(/\r?\n/).slice(-4).join('\n')}</pre> : null,
      body: <>
        {!pi && typeof args.cwd === 'string' && <pre>{args.cwd}</pre>}
        {textBody(text, options)}
        {!pi && typeof entry.message.exitCode === 'number' && <small>{options.t('pi.exitCode').replace('{code}', String(entry.message.exitCode))}</small>}
      </>,
    };
  }
  const path = pi ? args.path : args.paths;
  const summary = typeof path === 'string' ? plain(path) : '';
  if (entry.message.isError) return { summary, preview: null, body: textBody(text || (typeof entry.message.errorMessage === 'string' ? plain(entry.message.errorMessage) : ''), options) };
  const details = record(entry.message.details);
  let rows: Row[] = [];
  const patch = pi && typeof details.patch === 'string' ? details.patch : '';
  if (patch) rows = patchRows(plain(patch.slice(0, MAX_CHARS)));
  const diff = !pi ? text : typeof details.diff === 'string' ? details.diff : '';
  const sourceClipped = (rows.length ? patch : diff).length > MAX_CHARS;
  if (!rows.length && diff.trim()) rows = pi ? piRows(plain(diff.slice(0, MAX_CHARS))) : codexRows(diff.slice(0, MAX_CHARS));
  if (!rows.length) return {
    summary,
    preview: !expanded && text ? <pre className="native-tool-output native-tool-output__preview">{shorten(text.split(/\r?\n/, 4).join('\n'), 600)}</pre> : null,
    body: textBody(text, options),
  };
  const large = sourceClipped || rows.length > 30 || rows.reduce((count, row) => count + row.text.length, 0) > COLLAPSED_CHARS || text.length > COLLAPSED_CHARS;
  const maxRows = options.outputExpanded ? MAX_ROWS : 30;
  const displayed: Row[] = [];
  let chars = 0;
  const maxChars = options.outputExpanded ? MAX_CHARS : COLLAPSED_CHARS;
  for (const row of rows.slice(0, maxRows)) {
    if (chars >= maxChars) break;
    displayed.push({ ...row, text: shorten(row.text, maxChars - chars) });
    chars += row.text.length;
  }
  const truncated = sourceClipped || displayed.length < rows.length || chars > maxChars;
  if (truncated) displayed.push({ kind: 'separator', text: '…' });
  const firstChange = rows.findIndex(row => row.kind === 'add' || row.kind === 'remove');
  const start = Math.max(0, firstChange);
  const label = options.t('surfaceLabel.diff');
  return {
    summary,
    preview: expanded ? null : diffView(rows.slice(start, start + 6).map(row => ({ ...row, text: shorten(row.text, 200) })), label, true),
    body: <div className="native-tool-output">
      {diffView(displayed, label)}
      {pi && text && <pre className="native-tool-output__status">{shorten(text, maxChars)}</pre>}
      {(truncated || text.length > MAX_CHARS) && options.outputExpanded && <small>{options.t('pi.outputTruncated')}</small>}
      {outputButton(large, options)}
    </div>,
  };
}
