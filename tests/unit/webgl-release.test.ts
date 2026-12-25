import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it, expect, vi } from 'vitest';
import type { WebglAddon } from '@xterm/addon-webgl';
import { disposeWebglAddon } from '../../src/renderer/utils/webgl-release';

describe('disposeWebglAddon', () => {
  it('drops the canvas backing store even when the addon already disposed its renderer', () => {
    const canvas = { width: 1407, height: 1290 };
    const addon = {
      _renderer: { _canvas: canvas },
      dispose() { throw new Error('already disposed'); },
    };
    disposeWebglAddon(addon as unknown as WebglAddon);
    expect(canvas).toEqual({ width: 0, height: 0 });
  });

  it('tolerates an addon whose internals changed shape', () => {
    const dispose = vi.fn();
    disposeWebglAddon({ dispose } as unknown as WebglAddon);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('pins the canvas access and upstream cleanup that keep hidden terminals from leaking', () => {
    const require = createRequire(import.meta.url);
    const map = JSON.parse(readFileSync(require.resolve('@xterm/addon-webgl/lib/addon-webgl.js.map'), 'utf-8')) as {
      sources: string[]; sourcesContent: string[];
    };
    const src = (name: string) => map.sourcesContent[map.sources.findIndex((s) => s.endsWith(name))];
    expect(src('/WebglAddon.ts')).toMatch(/this\._renderer = /);
    const renderer = src('/WebglRenderer.ts');
    expect(renderer).toMatch(/this\._canvas = /);
    expect(renderer).toMatch(/_cursorBlinkStateManager.*= this\._register\(/);
    expect(renderer).toContain("getExtension('WEBGL_lose_context')?.loseContext()");
  });
});
