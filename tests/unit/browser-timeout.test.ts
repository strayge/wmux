import { expect, it } from 'vitest';
import { browserRequest, timeoutMessage } from '../../src/cli/wmux';
const surface = 'surf-00000000-0000-4000-8000-000000000001';
it('outwaits guest readiness plus native browser command budgets', () => {
  for (const verb of ['snapshot', 'screenshot', 'get-text']) expect(browserRequest(['browser', verb])!.timeoutMs).toBeGreaterThan(40_000);
  expect(browserRequest(['browser', 'navigate', 'https://example.com', '--surface', surface])!.timeoutMs).toBeGreaterThan(35_000);
  expect(browserRequest(['browser', 'wait', '@e1', '120000'])!.timeoutMs).toBeGreaterThan(125000);
});
it('preserves zero waits and rejects partial, negative or oversized timeouts', () => {
  expect(browserRequest(['browser', 'wait', 'ref', '0'])!.params.timeout).toBe(0);
  for (const ms of ['-1', '100oops', '1.2', '300001']) {
    expect(() => browserRequest(['browser', 'wait', 'ref', ms])).toThrow(/timeout/);
  }
});
it('keeps transport timeout diagnostics actionable', () => {
  expect(timeoutMessage('browser.snapshot', 45000)).toContain('browser.snapshot');
});
