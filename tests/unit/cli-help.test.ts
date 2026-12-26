import { describe, expect, it } from 'vitest';
import { browserRequest, COMMAND_SPECS } from '../../src/cli/wmux';
import { ALLOWED_MD_EXT, MAX_MD_BYTES } from '../../src/main/markdown-file';

const browser = COMMAND_SPECS.browser.usage;

describe('standalone CLI guidance', () => {
  it('distinguishes browser targets from callers and explains how to recover after an uncertain action', () => {
    expect(browser).toContain('returns surfaceId');
    expect(browser).toContain('WMUX_SURFACE_ID is caller context, not the browser target');
    expect(browser).toContain('never blindly retry');
    expect(browser).toContain('fresh targeted snapshot');
    expect(browser).toContain('memory-only');
    expect(browser).toContain('agent-browser');
  });

  it('keeps the advertised command forms executable by the browser parser', () => {
    const values: Record<string, string> = {
      surfaceId: 'surf-00000000-0000-4000-8000-000000000001',
      id: 'ws-help', 'http(s)-url': 'https://example.com',
      ref: 'e1-snapshot-suffix', text: 'hello', value: 'hello', js: '1',
    };
    for (const line of browser.split('\n').filter(line => line.startsWith('wmux browser '))) {
      const [first, ...alternatives] = line.split(/\s+#/)[0].split(' | ');
      const prefix = first.startsWith('wmux browser --surface')
        ? 'wmux browser --surface <surfaceId> ' : 'wmux browser ';
      for (const form of [first, ...alternatives.map(verb => prefix + verb)]) {
        const args = form.replace(/<([^>]+)>/g, (_, name: string) => values[name])
          .replace(/\[ms\]/g, '100').replace(/[\[\]]/g, '').split(/\s+/).slice(1);
        expect(browserRequest(args, 'caller'), form).not.toBeNull();
      }
    }
  });

  it('lists the actual allowed file types, binary size limit and caller-relative paths', () => {
    const markdown = COMMAND_SPECS.markdown.usage;
    expect(new Set(markdown.match(/\.[a-z]+/g))).toEqual(ALLOWED_MD_EXT);
    expect(markdown).toContain(`${MAX_MD_BYTES / 1024 ** 2} MiB`);
    expect(markdown).toContain("caller's cwd");
  });
});
