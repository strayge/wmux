// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeToolOutput } from '../../src/renderer/components/NativeAgent/NativeToolOutput';
import type { NativeAgent, NativeEntry } from '../../src/shared/native-agent';
import { makeT } from '../../src/renderer/i18n/core';

vi.mock('../../src/renderer/store', () => ({ useStore: vi.fn() }));
vi.mock('../../src/renderer/i18n', () => ({ useT: vi.fn() }));

let root: Root;
let container: HTMLDivElement;
const t = makeT('en');
const entry = (toolName: string, args: unknown, text = '', extra: Record<string, unknown> = {}): NativeEntry => ({
  id: 'synthetic-tool', complete: true, message: { role: 'toolResult', toolName, args, content: [{ type: 'text', text }], ...extra },
});
async function mount(message: NativeEntry, expanded: boolean, provider: NativeAgent = 'pi') {
  const output = nativeToolOutput(message, provider, expanded, t)!;
  expect(output).toBeDefined();
  if (expanded) expect(output.preview).toBeNull();
  else expect(output.body).toBeFalsy();
  await act(async () => root.render(React.createElement(React.Fragment, null, output.preview, output.body)));
  expect(container.querySelector('button')).toBeNull();
  return output;
}
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe('native tool output', () => {
  it('leaves unknown, read, Agent and image tools to the existing fallback', () => {
    expect(nativeToolOutput(entry('bash', { command: 'pwd' }), 'codex', false, t)).toBeUndefined();
    for (const name of ['read', 'Agent', 'image', 'custom']) expect(nativeToolOutput(entry(name, {}), 'pi', false, t)).toBeUndefined();
    expect(nativeToolOutput({ id: 'assistant', complete: true, message: { role: 'assistant', content: 'text' } }, 'pi', false, t)).toBeUndefined();
  });

  it('keeps Codex command context and file paths without repeating the patch as a status', async () => {
    await mount(entry('commandExecution', { command: 'pwd', cwd: '/repo' }, 'output', { exitCode: 0 }), true, 'codex');
    expect(container.textContent).toContain('/repo');
    expect(container.textContent).toContain('Exit code: 0');
    const changes = 'a.ts\n@@ -1 +1 @@\n-old\n+new\nb.ts\n+other';
    await mount(entry('fileChange', { paths: 'a.ts\nb.ts' }, changes), true, 'codex');
    expect(container.querySelectorAll('.native-tool-output__line--add')).toHaveLength(2);
    expect(container.textContent?.match(/b\.ts/g)).toHaveLength(1);
    expect(container.textContent?.match(/other/g)).toHaveLength(1);
  });

  it('summarizes the actual bash command and timeout with a short literal tail preview', async () => {
    const message = entry('bash', { command: 'printf "<b>literal</b>"', timeout: 12 }, 'first\nsecond\nthird\nfourth\nfifth\n\u001b[31mlast\u001b[0m\n');
    const output = await mount(message, false);
    expect(output.summary).toBe('$ printf "<b>literal</b>" (timeout: 12s)');
    expect(output.hiddenLines).toBe(2);
    expect(container.textContent).toBe('third\nfourth\nfifth\nlast');
    await mount(message, true);
    expect(container.textContent).toContain('first\nsecond');
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).not.toContain('"command":');
  });

  it('keeps written Markdown and HTML literal, including fences, quotes and indentation', async () => {
    const content = '# Title\n```html\n\t<img src="x">\n```\n[link](https://example.com)\n';
    const message = entry('write', { file_path: 'notes.md', content }, 'Successfully wrote file');
    for (const expanded of [false, true]) {
      expect((await mount(message, expanded)).summary).toBe('notes.md');
      expect(container.textContent).toBe(content);
      expect(container.querySelector('img,h1,a')).toBeNull();
    }
    expect(nativeToolOutput(message, 'codex', false, t)).toBeUndefined();
    expect(nativeToolOutput(entry('write', { path: 'notes.md' }), 'pi', true, t)).toBeUndefined();
  });

  it('shows the error instead of presenting an unsuccessful write as applied', async () => {
    const message = entry('write', { path: 'denied.ts', content: 'never written' }, 'Denied <b>here</b>', { isError: true });
    expect((await mount(message, false)).preview).toBeNull();
    await mount(message, true);
    expect(container.textContent).toBe('Denied <b>here</b>');
  });

  it('bounds a single long write line in both preview and expanded source', async () => {
    const message = entry('write', { path: 'bundle.js', content: 'x'.repeat(150_000) });
    await mount(message, false);
    expect(container.querySelector('pre')!.textContent).toHaveLength(4000);
    await mount(message, true);
    expect(container.querySelector('pre')!.textContent).toHaveLength(120_000);
    expect(container.querySelector('small')!.textContent).toBe(t('pi.outputTruncated'));
  });

  it('renders the stored Pi numbered diff, preserving context, source indentation and separators', async () => {
    const message = entry('edit', { path: 'src/sample.ts', oldText: 'wrong old', newText: 'wrong new' }, 'Successfully replaced text.', {
      details: { diff: '  40 before\n- 41   old value\n+ 41   new value\n  42 after\n    ...\n+100 last' },
    });
    const preview = await mount(message, false);
    expect(preview.summary).toBe('src/sample.ts');
    expect(preview.hiddenLines).toBe(1);
    expect(container.querySelector('.native-tool-output__line pre')!.textContent).toBe('  old value');
    await mount(message, true);
    const removed = container.querySelector('.native-tool-output__line--remove')!;
    const added = container.querySelector('.native-tool-output__line--add')!;
    expect(removed.querySelector('.native-tool-output__number')!.textContent).toBe('41');
    expect(removed.querySelector('pre')!.textContent).toBe('  old value');
    expect(added.querySelector('.native-tool-output__number')!.textContent).toBe('41');
    expect(added.querySelector('pre')!.textContent).toBe('  new value');
    expect(container.textContent).toContain('before');
    expect(container.textContent).toContain('after');
    expect(container.querySelector('.native-tool-output__line--separator')!.textContent).toContain('...');
    expect(container.textContent).not.toContain('wrong');
    expect(container.textContent).toContain('Successfully replaced text.');
  });

  it('prioritizes the stored unified patch over numbered diff and uses the existing parser', async () => {
    await mount(entry('edit', { path: 'sample.txt' }, '', { details: {
      patch: '--- a/sample.txt\n+++ b/sample.txt\n@@ -12,2 +12,2 @@ section\n before\n-old\n+new\n', diff: '+1 lower priority',
    } }), true);
    expect(container.querySelector('.native-tool-output__line--remove .native-tool-output__number')!.textContent).toBe('13');
    expect(container.querySelector('.native-tool-output__line--add .native-tool-output__number')!.textContent).toBe('13');
    expect(container.textContent).toContain('section');
    expect(container.textContent).not.toContain('lower priority');
  });

  it('starts previews at the change and reports clipping when a patch hits the character cap before the row cap', async () => {
    const patch = '@@ -1,5 +1,6 @@\n a\n b\n c\n d\n-old\n+new\n+' + 'x'.repeat(125_000);
    const message = entry('edit', { path: 'sample.txt' }, '', { details: { patch } });
    expect((await mount(message, false)).hiddenLines).toBeUndefined();
    expect(container.querySelector('.native-tool-output__line pre')?.textContent).toBe('old');
    expect(container.textContent).toContain('new');
    await mount(message, true);
    expect(container.querySelector('small')?.textContent).toBe(t('pi.outputTruncated'));
  });

  it('shows only the literal result when no stored diff exists, never reconstructing proposed snippets', async () => {
    const message = entry('edit', { path: 'sample.txt', oldText: 'never old', newText: 'never new', edits: [
      { oldText: 'second old', newText: 'second new' },
    ] }, '<img src=x onerror=alert(1)>\nEdit result');
    for (const expanded of [false, true]) {
      await mount(message, expanded);
      expect(container.querySelector('.native-tool-output__diff,img')).toBeNull();
      expect(container.textContent).toBe('<img src=x onerror=alert(1)>\nEdit result');
    }
  });

  it('preserves failed edit output without pretending proposed snippets were applied', async () => {
    const message = entry('edit', { path: 'missing.txt', oldText: 'never old', newText: 'never new' }, 'Could not find file.\n<pre>literal error</pre>', {
      isError: true, details: { diff: '+1 never changed' },
    });
    expect((await mount(message, false)).preview).toBeNull();
    await mount(message, true);
    expect(container.textContent).toBe('Could not find file.\n<pre>literal error</pre>');
    expect(container.querySelector('.native-tool-output__diff')).toBeNull();
  });

  it('opens large literal output directly up to the safety limit', async () => {
    await mount(entry('bash', { command: 'synthetic-output' }, 'x'.repeat(150_000)), true);
    expect(container.querySelector('pre')!.textContent).toBe('x'.repeat(120_000) + '\n…');
    expect(container.querySelector('small')!.textContent).toBe(t('pi.outputTruncated'));
  });

  it('bounds large diffs, provides six collapsed rows, and expands the remaining output', async () => {
    const diff = Array.from({ length: 1600 }, (_, index) => `+${String(index + 1).padStart(4)} synthetic ${index}`).join('\n');
    const message = entry('edit', { path: 'large.txt' }, '', { details: { diff } });
    expect((await mount(message, false)).hiddenLines).toBe(1594);
    expect(container.querySelectorAll('.native-tool-output__line')).toHaveLength(6);
    await mount(message, true);
    expect(container.querySelectorAll('.native-tool-output__line')).toHaveLength(1501);
    expect(container.querySelector('small')!.textContent).toBe(t('pi.outputTruncated'));
  });
});
