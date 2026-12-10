/** Test-only browser document. No preload, process, provider or live model. */
import React from 'react';
import '../../src/renderer/styles/global.css';
import { createRoot } from 'react-dom/client';
import PiNativePane from '../../src/renderer/components/PiNative/PiNativePane';
import { applyPiNativeBatch, type PiNativeBridge, type PiNativeBatch, type PiNativeSnapshot, type PiRecord } from '../../src/shared/pi-native-state';
import type { SurfaceId } from '../../src/shared/types';

const snapshots = new Map<string, PiNativeSnapshot>();
const listeners = new Set<(batch: PiNativeBatch) => void>();
const calls: unknown[] = [];
for (const id of ['surf-left', 'surf-right']) snapshots.set(id, {
  surfaceId: id, generation: id, seq: 0, phase: 'live', target: { host: 'windows', cwd: `C:/fixture/${id}` },
  projection: { busy: false, dialogs: [], entries: Array.from({ length: 20 }, (_, i) => ({
    id: `seed:${id}:${i}`, complete: true, message: { role: i % 2 ? 'assistant' : 'user', content: i % 2
      ? [{ type: 'text', text: `### Response ${i}\nOriginal **Markdown**, [safe link](https://example.com).\n\n${'Dense output. '.repeat(60)}` }, { type: 'thinking', thinking: 'Collapsed reasoning example' }]
      : `Prompt ${i}` },
  })) },
});
function emit(id: string, event: PiRecord) {
  const before = snapshots.get(id)!;
  const batch = { surfaceId: id, generation: before.generation, events: [{ seq: before.seq + 1, event }] };
  snapshots.set(id, applyPiNativeBatch(before, batch));
  listeners.forEach(cb => cb(batch));
}
const bridge: PiNativeBridge = {
  attach: async id => snapshots.get(id)!, start: async id => snapshots.get(id)!,
  prompt: async (id, text) => { calls.push(['prompt', id, text]); emit(id, { type: 'message_start', message: { role: 'user', content: text } }); return 'queued'; },
  abort: async id => { calls.push(['abort', id]); emit(id, { type: 'agent_settled' }); },
  models: async () => [{ provider: 'fixture', id: 'fake', name: 'Fake model' }],
  setModel: async (id, provider, modelId) => { const model = { provider, id: modelId }; emit(id, { type: 'model_changed', model }); return model; },
  stop: async id => { calls.push(['stop', id]); }, dialog: async (id, generation, requestId, answer) => {
    const snapshot = snapshots.get(id)!;
    if (snapshot.generation !== generation || !snapshot.projection.dialogs.some(d => d.id === requestId)) throw new Error('Stale Pi dialog');
    calls.push(['dialog', id, generation, requestId, answer]); emit(id, { type: 'dialog_closed', id: requestId });
  },
  onEvents: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
};
const style = document.createElement('style');
style.textContent = `:root { --ui-text-primary:#ddd; --ui-text-muted:#999; --ui-bg-1:#181818; --ui-bg-2:#252525; --ui-overlay-rgb:255,255,255; --ui-font:system-ui; --ui-accent:#7bb6e8; } body { margin:0; font:12px system-ui; background:#181818; } #root { display:grid; grid-template-columns:1fr 1fr; gap:1px; height:100vh; } a { color:#7bb6e8; }`;
document.head.append(style);
Object.assign(window, { wmux: { system: { openExternal: (url: string) => calls.push(['openExternal', url]) } } });
const root = createRoot(document.getElementById('root')!);
let generation = 0;
function render() { root.render(<>{['surf-left', 'surf-right'].map(id => <PiNativePane key={`${id}:${generation}`} surface={{ id: id as SurfaceId, type: 'pi' }} bridge={bridge} />)}</>); }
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
Object.assign(window, { piFixture: { bridge, emit, snapshots, calls, listeners, remount: () => { generation++; render(); },
  stream: (id: string, text: string) => { emit(id, { type: 'agent_start' }); emit(id, { type: 'message_start', message: { role: 'assistant', content: [] } }); emit(id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }); },
  image: (id: string, data = largeImage()) => emit(id, { type: 'message_end', message: { role: 'toolResult', toolCallId: 'image', content: [{ type: 'image', mimeType: 'image/png', data }] } }),
} });
