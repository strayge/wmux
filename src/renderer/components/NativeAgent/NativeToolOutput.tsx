/** Tool-specific presentation stays inert and independent of the conversation component. */
import type { ReactNode } from 'react';
import { parseDiff } from '../Diff/diff-render';
import type { NativeAgent, NativeEntry } from '../../../shared/native-agent';
import type { Translator } from '../../i18n/core';
import { highlightNativeSource } from './native-markdown';
import { plain } from './native-text';
import './native-tool-output.css';

export interface NativeToolOutput {
  preview: ReactNode;
  body: ReactNode;
  summary: string;
  hiddenLines?: number;
  changes?: string;
}

type Row = { kind: 'add' | 'remove' | 'context' | 'separator'; text: string; number?: string | number };
export const MAX_TOOL_CHARS = 120_000;
const MAX_ROWS = 1500;
const WRITE_PREVIEW_LINES = 10;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function outputText(entry: NativeEntry): string {
  const content = entry.message.content;
  return plain(typeof content === 'string' ? content : Array.isArray(content)
    ? content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '');
}
function shorten(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}
/** Count source lines, not soft wraps or the empty row after a trailing newline. */
export function lineCount(text: string): number {
  let count = text && !text.endsWith('\n') ? 1 : 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++;
  return count;
}
function textBody(text: string, t: Translator): ReactNode {
  return <div className="native-tool-output">
    {text && <pre>{shorten(text, MAX_TOOL_CHARS)}</pre>}
    {text.length > MAX_TOOL_CHARS && <small>{t('pi.outputTruncated')}</small>}
  </div>;
}

function writeOutput(summary: string, content: string, expanded: boolean, t: Translator): NativeToolOutput {
  const source = plain(content).replace(/\r\n?/g, '\n');
  // Bound even a single minified line before highlighting the preview.
  const head = source.slice(0, expanded ? MAX_TOOL_CHARS : 4000);
  const shown = expanded ? head : head.split('\n', WRITE_PREVIEW_LINES).join('\n');
  const html = highlightNativeSource(shown, summary);
  const view = <div className={`native-tool-output native-agent__markdown${expanded ? '' : ' native-tool-output__preview'}`}>
    {html === undefined ? <pre><code>{shown}</code></pre> : <pre dangerouslySetInnerHTML={{ __html: html }} />}
    {shown === head && head.length < source.length && <small>{expanded ? t('pi.outputTruncated') : '…'}</small>}
  </div>;
  return { summary, preview: expanded ? null : view, body: expanded ? view : null,
    hiddenLines: expanded ? undefined : lineCount(source) - Math.min(WRITE_PREVIEW_LINES, lineCount(head)) };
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

/** Unsupported provider/tool pairs retain the transcript's fallback and image ownership. */
export function nativeToolOutput(entry: NativeEntry, provider: NativeAgent, expanded: boolean, t: Translator, compact = false): NativeToolOutput | undefined {
  if (entry.message.role !== 'toolResult') return;
  const pi = provider === 'pi';
  const { toolName } = entry.message;
  const command = pi && toolName === 'bash' || provider === 'codex' && toolName === 'commandExecution';
  const edit = pi && toolName === 'edit' || provider === 'codex' && toolName === 'fileChange';
  const write = pi && toolName === 'write';
  if (!command && !edit && !write) return;
  const args = record(entry.message.args);
  const collapsedRow = compact && !expanded;
  const error = entry.message.isError && typeof entry.message.errorMessage === 'string' ? plain(entry.message.errorMessage) : '';
  if (command) {
    if (typeof args.command !== 'string') return;
    const timeout = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? ` (timeout: ${args.timeout}s)` : '';
    const summary = `$ ${plain(args.command)}${timeout}`;
    if (collapsedRow) return { summary, preview: null, body: null };
    const text = outputText(entry);
    const tail = expanded ? '' : text.trimEnd().slice(-600).split(/\r?\n/).slice(-4).join('\n');
    return {
      summary,
      preview: tail ? <pre className="native-tool-output native-tool-output__preview">{tail}</pre> : null,
      hiddenLines: expanded ? undefined : lineCount(text) - lineCount(tail),
      body: expanded && <>
        {!pi && typeof args.cwd === 'string' && <pre>{args.cwd}</pre>}
        {textBody(text || error, t)}
        {!pi && typeof entry.message.exitCode === 'number' && <small>{t('pi.exitCode').replace('{code}', String(entry.message.exitCode))}</small>}
      </>,
    };
  }
  const path = write ? args.file_path ?? args.path : pi ? args.path : args.paths;
  const summary = typeof path === 'string' ? plain(path) : '';
  if (entry.message.isError) return { summary, preview: null, body: expanded && textBody(outputText(entry) || error, t) };
  if (write) {
    if (!summary || typeof args.content !== 'string') return;
    if (collapsedRow) return { summary, preview: null, body: null, hiddenLines: lineCount(args.content.replace(/\r\n?/g, '\n')) };
    return writeOutput(summary, args.content, expanded, t);
  }
  const text = outputText(entry);
  const details = record(entry.message.details);
  let rows: Row[] = [];
  const patch = pi && typeof details.patch === 'string' ? details.patch : '';
  if (patch) rows = patchRows(plain(patch.slice(0, MAX_TOOL_CHARS)));
  const diff = !pi ? text : typeof details.diff === 'string' ? details.diff : '';
  const sourceClipped = (rows.length ? patch : diff).length > MAX_TOOL_CHARS;
  if (!rows.length && diff.trim()) rows = pi ? piRows(plain(diff.slice(0, MAX_TOOL_CHARS))) : codexRows(diff.slice(0, MAX_TOOL_CHARS));
  if (collapsedRow) {
    let added = 0, removed = 0;
    for (const row of rows) {
      if (row.kind === 'add') added++;
      if (row.kind === 'remove') removed++;
    }
    const changes = !sourceClipped && (added || removed) ? `+${added} −${removed}` : undefined;
    return { summary, preview: null, body: null, changes };
  }
  if (!rows.length) {
    const head = expanded ? '' : text.slice(0, 600).split(/\r?\n/, 4).join('\n');
    return { summary, hiddenLines: expanded ? undefined : lineCount(text) - lineCount(head),
      preview: head ? <pre className="native-tool-output native-tool-output__preview">{head}</pre> : null,
      body: expanded && textBody(text, t) };
  }
  const label = t('surfaceLabel.diff');
  if (!expanded) {
    const start = Math.max(0, rows.findIndex(row => row.kind === 'add' || row.kind === 'remove'));
    const sample = rows.slice(start, start + 6).map(row => ({ ...row, text: shorten(row.text, 200) }));
    return { summary, preview: diffView(sample, label, true), body: null,
      hiddenLines: sourceClipped ? undefined : rows.length - sample.length };
  }
  const displayed = rows.slice(0, MAX_ROWS);
  const truncated = sourceClipped || displayed.length < rows.length;
  if (truncated) displayed.push({ kind: 'separator', text: '…' });
  return {
    summary, preview: null,
    body: <div className="native-tool-output">
      {diffView(displayed, label)}
      {pi && text && <pre className="native-tool-output__status">{shorten(text, MAX_TOOL_CHARS)}</pre>}
      {(truncated || text.length > MAX_TOOL_CHARS) && <small>{t('pi.outputTruncated')}</small>}
    </div>,
  };
}
