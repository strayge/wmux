import { describe, it, expect } from 'vitest';
import { toAgentBrowserArgv, normaliseRef } from '../../src/main/agent-browser-verbs';

const S = 'surf-abc';
const verb = (method: string, params?: any, screenshotPath?: string) => toAgentBrowserArgv(method, params, S, screenshotPath).slice(2);

describe('normaliseRef', () => {
  it('accepts only native snapshot refs', () => {
    expect(normaliseRef('@e12')).toBe('@e12');
    for (const ref of ['e12', '#submit', '.item a', 'text=Submit', '@e1 --help', '', '@e1\n']) {
      expect(() => normaliseRef(ref)).toThrow(expect.objectContaining({ rpcCode: -32602 }));
    }
  });
});

describe('toAgentBrowserArgv', () => {
  it('always pins the session first', () => {
    expect(toAgentBrowserArgv('browser.snapshot', {}, S)).toEqual(['--session', S, 'snapshot']);
  });

  it('maps navigate to open without a delimiter and preserves an explicit timeout', () => {
    expect(verb('browser.navigate', { url: 'https://example.com' })).toEqual(['open', 'https://example.com']);
    expect(verb('browser.navigate', { url: 'https://example.com', timeout: 0 })).toEqual(['open', 'https://example.com', '--timeout', '0']);
    expect(verb('browser.navigate', { url: 'https://example.com', timeout: 1500 })).toEqual(['open', 'https://example.com', '--timeout', '1500']);
  });

  it('maps click with a native ref', () => {
    expect(verb('browser.click', { ref: '@e2' })).toEqual(['click', '@e2']);
  });

  it('puts the delimiter immediately before literal type and fill operands', () => {
    expect(verb('browser.type', { ref: '@e3', text: '--help; $(whoami)' })).toEqual(['type', '@e3', '--', '--help; $(whoami)']);
    expect(verb('browser.fill', { ref: '@e3', value: 'a@b.com' })).toEqual(['fill', '@e3', '--', 'a@b.com']);
    expect(verb('browser.fill', { ref: '@e3', value: '' })).toEqual(['fill', '@e3', '--', '']);
  });

  it('uses get text for a ref or the whole page', () => {
    expect(verb('browser.get_text', { ref: '@e1' })).toEqual(['get', 'text', '@e1']);
    expect(verb('browser.get_text', {})).toEqual(['get', 'text', 'body']);
  });

  it('places the supplied screenshot path before options without adding --json', () => {
    expect(verb('browser.screenshot', {}, '/private/shot 1.png')).toEqual(['screenshot', '/private/shot 1.png']);
    expect(verb('browser.screenshot', { fullPage: true }, '/private/shot.png')).toEqual(['screenshot', '/private/shot.png', '--full']);
    expect(verb('browser.screenshot', {})).toEqual(['screenshot']);
  });

  it('prefixes eval with one JS whitespace, never a literal delimiter', () => {
    for (const js of ['1+1', '--counter', 'a && b; rm -rf /', ' leading', '']) {
      expect(verb('browser.eval', { js })).toEqual(['eval', ` ${js}`]);
    }
  });

  it('keeps bounded ref waits and explicit numeric waits, including zero', () => {
    expect(verb('browser.wait', { ref: '@e5' })).toEqual(['wait', '@e5', '--timeout', '10000']);
    expect(verb('browser.wait', { ref: '@e5', timeout: 0 })).toEqual(['wait', '@e5', '--timeout', '0']);
    expect(verb('browser.wait', { ref: '@e5', timeout: 9999 })).toEqual(['wait', '@e5', '--timeout', '9999']);
    expect(verb('browser.wait', { timeout: 500 })).toEqual(['wait', '500']);
    expect(verb('browser.wait', { timeout: 0 })).toEqual(['wait', '0']);
    expect(() => verb('browser.wait')).toThrow(expect.objectContaining({ rpcCode: -32602 }));
  });

  it('maps the history verbs', () => {
    expect(verb('browser.back')).toEqual(['back']);
    expect(verb('browser.forward')).toEqual(['forward']);
    expect(verb('browser.reload')).toEqual(['reload']);
  });

  it('throws -32601 for an unknown method', () => {
    expect(() => verb('browser.nope')).toThrow(expect.objectContaining({ rpcCode: -32601 }));
  });

  it.each(['browser.click', 'browser.type', 'browser.fill'])('%s rejects missing or invalid refs', (method) => {
    for (const ref of [undefined, '', 123, null, 'e2', '#submit']) {
      expect(() => verb(method, { ref })).toThrow(expect.objectContaining({ rpcCode: -32602 }));
    }
  });

  it.each(['browser.get_text', 'browser.wait'])('%s rejects invalid optional refs rather than treating them as absent', (method) => {
    for (const ref of ['', 123, null, 'e2', '#submit']) {
      expect(() => verb(method, { ref, timeout: 0 })).toThrow(expect.objectContaining({ rpcCode: -32602 }));
    }
  });
});
