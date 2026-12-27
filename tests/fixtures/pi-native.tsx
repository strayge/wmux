/** Test-only browser document. No preload, process, provider or live model. */
import React from 'react';
import '../../src/renderer/styles/global.css';
import { createRoot } from 'react-dom/client';
import PiNativePane from '../../src/renderer/components/PiNative/PiNativePane';
import type { PiSubagent } from '../../src/shared/pi-native-subagents';
import { piPresentation } from '../../src/renderer/utils/pi-native-presentation';
import { applyPiNativeBatch, type PiNativeBridge, type PiNativeBatch, type PiNativeSnapshot, type PiRecord } from '../../src/shared/pi-native-state';
import { useStore } from '../../src/renderer/store';
import { restoreNativePiSessions, subscribePiMetadata } from '../../src/renderer/components/PiNative/open-pi';
import type { SurfaceId, WorkspaceId, PaneId } from '../../src/shared/types';

const snapshots = new Map<string, PiNativeSnapshot>();
const listeners = new Set<(batch: PiNativeBatch) => void>();
const calls: unknown[] = [];
for (const id of ['surf-left', 'surf-right']) snapshots.set(id, {
  surfaceId: id, generation: id, seq: 0, phase: 'live', target: { host: 'windows', cwd: `C:/fixture/${id}` },
  projection: { busy: false, dialogs: [], model: { provider: 'fixture', id: 'fake', name: 'Fixture model' }, thinkingLevel: 'high', thinkingLevels: ['off', 'low', 'high'], stats: { cost: 0.125, contextUsage: { tokens: 12480, contextWindow: 100000, percent: 12.48 } }, statuses: [{ key: 'quota', text: 'fixture quota [██░░] 50%' }, { key: 'speed', text: '24 tok/s (sample)' }], entries: [...Array.from({ length: 20 }, (_, i) => ({
    id: `seed:${id}:${i}`, complete: true, message: { role: i % 2 ? 'assistant' : 'user', content: i % 2
      ? [{ type: 'text', text: `### Response ${i}\nOriginal **Markdown**, [safe link](https://example.com).\n\n${'Dense output. '.repeat(60)}` }, { type: 'thinking', thinking: 'Collapsed reasoning example' }]
      : `Prompt ${i}` },
  })),
    { id: `tool:${id}:read`, complete: true, message: { role: 'toolResult', toolCallId: `${id}:read`, toolName: 'read', args: { path: 'src/renderer/components/PiNative/PiNativePane.tsx' }, content: [{ type: 'text', text: 'Synthetic fixture output: composer and projection controls found.' }] } },
    { id: `tool:${id}:check`, complete: id === 'surf-left', message: { role: 'toolResult', toolCallId: `${id}:check`, toolName: 'bash', args: { command: 'vitest run pi-native-ui.test.ts' }, content: [{ type: 'text', text: id === 'surf-left' ? 'Synthetic test output · checks passed' : 'Synthetic pending check…' }] } },
  ] },
});
function emit(id: string, event: PiRecord) {
  const before = snapshots.get(id)!;
  const batch = { surfaceId: id, generation: before.generation, events: [{ seq: before.seq + 1, event }] };
  snapshots.set(id, applyPiNativeBatch(before, batch));
  listeners.forEach(cb => cb(batch));
}
let failNextStart = false;
let runtimeGeneration = 0;
const bridge: PiNativeBridge = {
  attach: async id => { const s = snapshots.get(id); if (!s) throw Error('No runtime'); return s; },
  start: async (id, target, options = {}) => {
    calls.push(['start', id, target, options]);
    const old = snapshots.get(id);
    if (old && !options.restart) return old;
    if (failNextStart) { failNextStart = false; throw Error('Synthetic launch failure'); }
    if (target.host === 'context') throw Error('Fixture requires captured target');
    const next: PiNativeSnapshot = { surfaceId: id, generation: `${id}:${++runtimeGeneration}`, seq: 0, target, phase: 'live', sessionFile: options.sessionFile ?? null,
      projection: { busy: false, dialogs: [], entries: options.sessionFile ? [{ id: 'saved', complete: true, message: { role: 'assistant', content: 'Synthetic saved history' } }] : [] } };
    snapshots.set(id, next); return next;
  },
  prompt: async (id, text) => { calls.push(['prompt', id, text]); emit(id, { type: 'message_start', message: { role: 'user', content: text } }); return 'queued'; },
  answerQuestions: async (id, generation, conversation, answers) => {
    calls.push(['answerQuestions', id, generation, conversation, answers]);
    emit(id, { type: 'questions_sent', count: answers.length });
    return 'queued';
  },
  abort: async id => { calls.push(['abort', id]); emit(id, { type: 'agent_settled' }); },
  models: async () => [{ provider: 'fixture', id: 'fake', name: 'Fake model' }],
  setThinking: async (id, level) => { calls.push(['setThinking', id, level]); emit(id, { type: 'thinking_level_changed', level }); },
  setModel: async (id, provider, modelId) => { const model = { provider, id: modelId }; emit(id, { type: 'model_changed', model }); return model; },
  stop: async id => { calls.push(['stop', id]); if (snapshots.has(id)) emit(id, { type: 'runtime_phase', phase: 'stopped' }); }, dialog: async (id, generation, requestId, answer) => {
    const snapshot = snapshots.get(id)!;
    if (snapshot.generation !== generation || !snapshot.projection.dialogs.some(d => d.id === requestId)) throw new Error('Stale Pi dialog');
    calls.push(['dialog', id, generation, requestId, answer]); emit(id, { type: 'dialog_closed', id: requestId });
  },
  onEvents: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
};
const style = document.createElement('style');
style.textContent = `:root { --ui-text-primary:#ddd; --ui-text-muted:#999; --ui-bg-1:#181818; --ui-bg-2:#252525; --ui-overlay-rgb:255,255,255; --ui-font:system-ui; --ui-accent:#7bb6e8; } body { margin:0; font:12px system-ui; background:#181818; } #root { display:grid; grid-template-columns:1fr 1fr; gap:1px; height:100vh; } a { color:#7bb6e8; }`;
document.head.append(style);
useStore.setState({ workspaces: [{ id: 'ws-fixture' as WorkspaceId, title: 'Fixture', splitTree: { type: 'leaf', paneId: 'pane-fixture' as PaneId, activeSurfaceIndex: 0, surfaces: ['surf-left', 'surf-right'].map(id => ({ id: id as SurfaceId, type: 'pi' as const, piTarget: snapshots.get(id)!.target })) } }] });
subscribePiMetadata(bridge);
Object.assign(window, { wmux: { piNative: bridge, system: { openExternal: (url: string) => calls.push(['openExternal', url]) } } });
const root = createRoot(document.getElementById('root')!);
let generation = 0;
function fixtureSurface(id: string) {
  const tree = useStore.getState().workspaces[0].splitTree;
  if (tree.type !== 'leaf') throw Error('Fixture leaf');
  return tree.surfaces.find(s => s.id === id)!;
}
useStore.subscribe(() => render());
function render() { root.render(<>{['surf-left', 'surf-right'].map(id => <PiNativePane key={`${id}:${generation}`} surface={fixtureSurface(id)} bridge={bridge} />)}</>); }
render();
function largeImage(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1200;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#303840';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#ffffff';
  context.font = '48px monospace';
  for (let y = 80; y < 1200; y += 100) context.fillText(`Synthetic screenshot 2048 × 1200 · row ${y}`, 40, y);
  return canvas.toDataURL('image/png').split(',')[1];
}
const markdownSample = [
  '# Markdown rendering test',
  'Regular prose, **important text**, *emphasis*, ~~removed text~~ and `inline code`.',
  '', '## Nested lists',
  '1. First item',
  '   - Alpha',
  '   - Beta with a longer continuation that must wrap within its own indentation, never outside the pane.',
  '     - Beta-one',
  '     - Beta-two',
  '2. Tasks',
  '   - [x] Completed',
  '   - [ ] Still pending',
  '', '## Quotes and links',
  '> A muted quote with **one important phrase**.',
  '>',
  '> > A nested quote.',
  '', '[Renderer guide](https://example.com/docs/rendering#markdown)',
  '', '<https://example.com/documentation/terminal-rendering/accessibility/a-long-path-without-shortcuts?theme=cool-editor&contrast=comfortable>',
  '', '| Feature | Syntax | Example |', '| :--- | :--- | :--- |',
  '| Bold | `**…**` | **Strong text** |',
  '| Code | `LongIdentifierWithoutBreaks` | `const answer = 42;` |',
  '', '## Code blocks', '```typescript',
  'type Result<T> = { ok: true; value: T } | { ok: false; error: Error };',
  'function unwrap<T>(result: Result<T>): T {',
  '  // Preserve the original error.',
  '  if (!result.ok) throw result.error;',
  '  return result.value;',
  '}',
  'const answer = unwrap({ ok: true, value: 42 });',
  'const label = "Ready to render";', '```',
  '', '```json', '{ "theme": "cool-editor", "retries": 3, "enabled": true, "fallback": null }', '```',
  '', '```bash', 'wmux browser open --dir ./preview/markdown-rendering-comparison --entry index.html --panel --js', '```',
].join('\n');
Object.assign(window, { piFixture: { bridge, emit, snapshots, calls, listeners,
  subagents: (id = 'surf-left') => {
    const observations: PiSubagent[] = [
      { id: 'explore', name: 'Explore', description: 'Trace Markdown entry points', prompt: 'Find the renderer entry points and report the ownership boundaries.', status: 'active', activity: 'Reading native-markdown.ts', model: 'gpt-5.6-luna', toolUses: 7 },
      { id: 'review', name: 'Review', description: 'Check sanitization and scrolling', status: 'active', activity: 'Waiting in foreground queue' },
      { id: 'security', name: 'Security', description: 'Check untrusted Markdown boundaries', status: 'accepted', background: true },
      { id: 'perf', name: 'Performance', description: 'Measure large-message rendering', status: 'completed', result: '### Findings\nRendering stays bounded.\n\n' + 'Observed output. '.repeat(400), tokens: '4.2k tokens', durationMs: 58000 },
      { id: 'tests', name: 'Tests', description: 'Verify narrow-pane layouts', status: 'failed', error: 'Worker exited before producing a result.' },
      { id: 'docs', name: 'Docs', description: 'Review task labels', status: 'stopped' },
      { id: 'history', name: 'Earlier review', description: 'Historical observation', status: 'unknown', result: 'No live status available.' },
    ];
    const before = snapshots.get(id)!;
    snapshots.set(id, { ...before, projection: { ...before.projection, subagents: observations } });
    piPresentation(id).subagents = { generation: before.generation, expanded: true, order: [], listTop: 0, scroll: new Map() };
    generation++; render();
  },
  markdown: (id: string) => emit(id, { type: 'message_end', message: { role: 'assistant', content: markdownSample } }),
  edgeMessages: (id = 'surf-left') => {
    for (const message of [
      { role: 'bashExecution', command: 'pwd', output: '/fixture/project', exitCode: 0 },
      { role: 'compactionSummary', summary: 'Earlier **context** remains available after compaction.' },
      { role: 'branchSummary', summary: 'A different branch of this conversation.' },
      { role: 'custom', content: [null, 'Extension output', { type: 'future', payload: 'Unknown blocks remain readable.' }] },
    ]) emit(id, { type: 'message_end', message });
  },
  saved: (id: string, file = 'C:/fixture/saved.jsonl') => { snapshots.delete(id); useStore.getState().updateSurface('ws-fixture' as WorkspaceId, 'pane-fixture' as PaneId, id as SurfaceId, { piSessionFile: file }); restoreNativePiSessions(); generation++; render(); },
  failNew: (id: string) => { failNextStart = true; emit(id, { type: 'runtime_phase', phase: 'failed', error: 'Synthetic failure' }); },
  metadata: (id: string, file: string | null) => emit(id, { type: 'session_metadata', sessionFile: file }),
  surface: fixtureSurface, remount: () => { generation++; render(); },
  stream: (id: string, text: string) => { emit(id, { type: 'agent_start' }); emit(id, { type: 'message_start', message: { role: 'assistant', content: [] } }); emit(id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }); },
  image: (id: string, data = largeImage()) => emit(id, { type: 'message_end', message: { role: 'toolResult', toolCallId: 'image', content: [{ type: 'image', mimeType: 'image/png', data }] } }),
} });
