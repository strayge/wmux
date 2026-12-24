import { expect, it } from 'vitest';
import { browserRequest } from '../../src/cli/wmux';
const surface = 'surf-00000000-0000-4000-8000-000000000001';
it('keeps the explicit target separate from ambient caller workspace context', () => {
  expect(browserRequest(['browser', 'snapshot', '--surface', surface], 'terminal')?.params).toEqual({ caller: 'terminal', surfaceId: surface });
});
it('parses selectors in type/fill commands without silently losing the target', () => {
  expect(browserRequest(['browser', 'type', '@e1', '--surface', surface, 'hello', 'world'], 'terminal')?.params).toEqual({ ref: '@e1', text: 'hello world', caller: 'terminal', surfaceId: surface });
  expect(browserRequest(['browser', '--surface', surface, 'fill', '@e1', '--', '--surface', 'literal', '--panel'])?.params).toEqual({ ref: '@e1', value: '--surface literal --panel', surfaceId: surface });
});
it('exposes list, fresh open, and explicit navigate, but no engine or aliases', () => {
  expect(browserRequest(['browser', 'list'])?.method).toBe('browser.list');
  expect(browserRequest(['browser', 'open', 'https://example.com'])?.method).toBe('browser.open');
  expect(browserRequest(['browser', 'navigate', 'https://example.com', '--surface', surface])?.method).toBe('browser.navigate');
  expect(browserRequest(['browser', 'engine'])).toBeNull();
  expect(browserRequest(['browser', 'use', surface])).toBeNull();
  expect(() => browserRequest(['browser', 'snapshot', '--surface', 'b1'])).toThrow(/full surf-UUID/);
});
it('only known reads permit an omitted surface; old panel targeting gives migration help', () => {
  for (const verb of ['snapshot', 'get-text', 'wait', 'screenshot']) expect(browserRequest(['browser', verb], 'terminal')?.params).not.toHaveProperty('surfaceId');
  expect(() => browserRequest(['browser', '--panel', 'snapshot'])).toThrow(/browser list.*--surface/);
  for (const verb of ['click', 'type', 'fill', 'eval', 'navigate', 'back', 'forward', 'reload']) expect(() => browserRequest(['browser', verb])).toThrow(/requires --surface/);
  expect(() => browserRequest(['browser', '--panel', 'eval', '1'])).toThrow(/removed/);
  expect(() => browserRequest(['browser', 'open', 'https://example.com', '--surface', surface])).toThrow(/fresh tab/);
});
it('rejects malformed or duplicate selectors before any request', () => {
  expect(() => browserRequest(['browser', 'snapshot', '--surface'])).toThrow();
  expect(() => browserRequest(['browser', 'snapshot', '--surface', surface, '--surface', surface])).toThrow();
  expect(() => browserRequest(['browser', 'snapshot', '--surface', surface, '--panel'])).toThrow();
  expect(() => browserRequest(['browser', 'open', 'javascript:1'])).toThrow(/http/);
});
