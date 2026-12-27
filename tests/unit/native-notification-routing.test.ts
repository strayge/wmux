import { describe, expect, it } from 'vitest';
import { classifyNativeNotification } from '../../src/shared/native-agent';

describe('native notification classification', () => {
  it.each([
    ['PiInput', 'Pi', true],
    ['PiFinished', 'Pi', false],
    ['CodexInput', 'Codex', true],
    ['CodexFinished', 'Codex', false],
  ] as const)('classifies %s consistently for hook rejection and notification routing', (event, provider, input) => {
    expect(classifyNativeNotification(event)).toEqual({ provider, input });
  });

  it('leaves terminal lifecycle events and malformed or unrecognized names untouched', () => {
    for (const event of [undefined, null, {}, 1, 'Notification', 'Stop', 'PostToolUse', 'SubagentStop',
      'codexInput', 'CodexInput ', 'CodexFinishedChild', 'toString', '__proto__']) {
      expect(classifyNativeNotification(event)).toBeUndefined();
    }
  });
});
