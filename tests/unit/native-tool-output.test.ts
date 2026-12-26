// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeToolOutput, type NativeToolOutput, type NativeToolOutputOptions } from '../../src/renderer/components/NativeAgent/NativeToolOutput';
import type { NativeEntry } from '../../src/shared/native-agent';
import { makeT } from '../../src/renderer/i18n/core';

vi.mock('../../src/renderer/store', () => ({ useStore: vi.fn() }));
vi.mock('../../src/renderer/i18n', () => ({ useT: vi.fn() }));

let root: Root;
let container: HTMLDivElement;
let options: NativeToolOutputOptions;
const entry = (toolName: string, args: unknown, text = '', extra: Record<string, unknown> = {}): NativeEntry => ({
  id: 'synthetic-tool', complete: true, message: { role: 'toolResult', toolName, args, content: [{ type: 'text', text }], ...extra },
});
async function mount(output: NativeToolOutput | undefined) {
  expect(output).toBeDefined();
  await act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement('span', { 'data-summary': true }, output!.summary),
    React.createElement('div', { 'data-preview': true }, output!.preview),
    React.createElement('div', { 'data-body': true }, output!.body))));
}
const body = () => container.querySelector('[data-body]')!;
const preview = () => container.querySelector('[data-preview]')!;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  options = { outputExpanded: false, toggleOutput: vi.fn(), t: makeT('en') };
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe('native tool output', () => {
  it('leaves unknown, read, Agent and image tools to the existing fallback', () => {
    expect(nativeToolOutput(entry('bash', { command: 'pwd' }), 'codex', false, options)).toBeUndefined();
    for (const name of ['read', 'Agent', 'image', 'custom']) expect(nativeToolOutput(entry(name, {}), 'pi', false, options)).toBeUndefined();
    expect(nativeToolOutput({ id: 'assistant', complete: true, message: { role: 'assistant', content: 'text' } }, 'pi', false, options)).toBeUndefined();
  });

  it('keeps Codex command context and file paths without repeating the patch as a status', async () => {
    await mount(nativeToolOutput(entry('commandExecution', { command: 'pwd', cwd: '/repo' }, 'output', { exitCode: 0 }), 'codex', true, options));
    expect(body().textContent).toContain('/repo');
    expect(body().textContent).toContain('Exit code: 0');
    const changes = 'a.ts\n@@ -1 +1 @@\n-old\n+new\nb.ts\n+other';
    await mount(nativeToolOutput(entry('fileChange', { paths: 'a.ts\nb.ts' }, changes), 'codex', true, options));
    expect(body().querySelectorAll('.native-tool-output__line--add')).toHaveLength(2);
    expect(body().textContent?.match(/b\.ts/g)).toHaveLength(1);
    expect(body().textContent?.match(/other/g)).toHaveLength(1);
  });

  it('summarizes the actual bash command and timeout with a short literal tail preview', async () => {
    const output = nativeToolOutput(entry('bash', { command: 'printf "<b>literal</b>"', timeout: 12 }, 'first\nsecond\nthird\nfourth\nfifth\n\u001b[31mlast\u001b[0m\n'), 'pi', false, options)!;
    await mount(output);
    expect(output.summary).toBe('$ printf "<b>literal</b>" (timeout: 12s)');
    expect(preview().textContent).toBe('third\nfourth\nfifth\nlast');
    expect(body().textContent).toContain('first\nsecond');
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).not.toContain('"command":');
    expect(nativeToolOutput(entry('bash', { command: 'pwd' }, 'output'), 'pi', true, options)!.preview).toBeNull();
  });

  it('renders the stored Pi numbered diff, preserving context, source indentation and separators', async () => {
    await mount(nativeToolOutput(entry('edit', { path: 'src/sample.ts', oldText: 'wrong old', newText: 'wrong new' }, 'Successfully replaced text.', {
      details: { diff: '  40 before\n- 41   old value\n+ 41   new value\n  42 after\n    ...\n+100 last' },
    }), 'pi', false, options));
    expect(container.querySelector('[data-summary]')!.textContent).toBe('src/sample.ts');
    const removed = body().querySelector('.native-tool-output__line--remove')!;
    const added = body().querySelector('.native-tool-output__line--add')!;
    expect(removed.querySelector('.native-tool-output__number')!.textContent).toBe('41');
    expect(removed.querySelector('pre')!.textContent).toBe('  old value');
    expect(added.querySelector('pre')!.textContent).toBe('  new value');
    expect(body().textContent).toContain('before');
    expect(body().textContent).toContain('after');
    expect(body().querySelector('.native-tool-output__line--separator')!.textContent).toContain('...');
    expect(preview().querySelector('.native-tool-output__line pre')!.textContent).toBe('  old value');
    expect(container.textContent).not.toContain('wrong');
    expect(body().textContent).toContain('Successfully replaced text.');
  });

  it('prioritizes the stored unified patch over numbered diff and uses the existing parser', async () => {
    await mount(nativeToolOutput(entry('edit', { path: 'sample.txt' }, '', { details: {
      patch: '--- a/sample.txt\n+++ b/sample.txt\n@@ -12,2 +12,2 @@ section\n before\n-old\n+new\n', diff: '+1 lower priority',
    } }), 'pi', true, options));
    expect(preview().textContent).toBe('');
    expect(body().querySelector('.native-tool-output__line--remove .native-tool-output__number')!.textContent).toBe('13');
    expect(body().querySelector('.native-tool-output__line--add .native-tool-output__number')!.textContent).toBe('13');
    expect(body().textContent).toContain('section');
    expect(body().textContent).not.toContain('lower priority');
  });

  it('starts previews at the change and reports clipping even when a patch hits the character cap before the row cap', async () => {
    const patch = '@@ -1,5 +1,6 @@\n a\n b\n c\n d\n-old\n+new\n+' + 'x'.repeat(125_000);
    const message = entry('edit', { path: 'sample.txt' }, '', { details: { patch } });
    await mount(nativeToolOutput(message, 'pi', false, options));
    expect(preview().querySelector('.native-tool-output__line pre')?.textContent).toBe('old');
    expect(preview().textContent).toContain('new');
    await mount(nativeToolOutput(message, 'pi', true, { ...options, outputExpanded: true }));
    expect(body().querySelector('small')?.textContent).toBe(options.t('pi.outputTruncated'));
  });

  it('shows only the literal result when no stored diff exists, never reconstructing proposed snippets', async () => {
    await mount(nativeToolOutput(entry('edit', { path: 'sample.txt', oldText: 'never old', newText: 'never new', edits: [
      { oldText: 'second old', newText: 'second new' },
    ] }, '<img src=x onerror=alert(1)>\nEdit result'), 'pi', false, options));
    expect(body().querySelector('.native-tool-output__diff')).toBeNull();
    expect(body().querySelector('img')).toBeNull();
    expect(body().textContent).toBe('<img src=x onerror=alert(1)>\nEdit result');
    expect(preview().textContent).toBe('<img src=x onerror=alert(1)>\nEdit result');
    expect(container.textContent).not.toContain('never');
    expect(container.textContent).not.toContain('second old');
    expect(container.textContent).not.toContain('second new');
    expect(body().textContent).not.toContain('"oldText"');
  });

  it('preserves failed edit output without pretending proposed snippets were applied', async () => {
    await mount(nativeToolOutput(entry('edit', { path: 'missing.txt', oldText: 'never old', newText: 'never new' }, 'Could not find file.\n<pre>literal error</pre>', {
      isError: true, details: { diff: '+1 never changed' },
    }), 'pi', false, options));
    expect(body().textContent).toBe('Could not find file.\n<pre>literal error</pre>');
    expect(body().querySelector('.native-tool-output__diff')).toBeNull();
    expect(preview().textContent).toBe('');
    expect(body().textContent).not.toContain('never');
  });

  it('keeps expansion controlled by the parent and bounds very large literal output', async () => {
    const message = entry('bash', { command: 'synthetic-output' }, 'x'.repeat(150_000));
    await mount(nativeToolOutput(message, 'pi', true, options));
    expect(body().querySelector('pre')!.textContent!.length).toBeLessThan(2500);
    const button = body().querySelector('button')!;
    expect(button.textContent).toBe(options.t('pi.expandOutput'));
    await act(async () => button.click());
    expect(options.toggleOutput).toHaveBeenCalledOnce();
    options.outputExpanded = true;
    await mount(nativeToolOutput(message, 'pi', true, options));
    expect(body().querySelector('pre')!.textContent!.length).toBeLessThan(121_000);
    expect(body().querySelector('small')!.textContent).toBe(options.t('pi.outputTruncated'));
    expect(body().querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
    expect(body().querySelector('button')!.textContent).toBe(options.t('pi.collapseOutput'));
  });

  it('bounds large diffs, provides six collapsed rows, and expands the remaining output', async () => {
    const diff = Array.from({ length: 1600 }, (_, index) => `+${String(index + 1).padStart(4)} synthetic ${index}`).join('\n');
    const message = entry('edit', { path: 'large.txt' }, '', { details: { diff } });
    await mount(nativeToolOutput(message, 'pi', false, options));
    expect(preview().querySelectorAll('.native-tool-output__line')).toHaveLength(6);
    expect(body().querySelectorAll('.native-tool-output__line')).toHaveLength(31);
    expect(body().querySelector('button')).not.toBeNull();
    options.outputExpanded = true;
    await mount(nativeToolOutput(message, 'pi', true, options));
    expect(preview().textContent).toBe('');
    expect(body().querySelectorAll('.native-tool-output__line')).toHaveLength(1501);
    expect(body().querySelector('small')!.textContent).toBe(options.t('pi.outputTruncated'));
  });
});
