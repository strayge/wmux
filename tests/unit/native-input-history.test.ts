import { expect, it } from 'vitest';
import { appendInput } from '../../src/renderer/components/NativeAgent/native-input-history';

it('bounds recall without mutating a browsing snapshot or clipping a prompt', () => {
  const browsing = Array.from({ length: 400 }, (_, i) => String(i));
  const updated = appendInput('pi', browsing, 'latest');
  expect(updated).toEqual([...browsing.slice(1), 'latest']);
  expect(browsing[0]).toBe('0');
  const large = 'x'.repeat(999_999);
  expect(appendInput('codex', ['old', 'a'], large)).toEqual(['a', large]);
  expect(appendInput('codex', updated, large + 'xx')).toBe(updated);
});
