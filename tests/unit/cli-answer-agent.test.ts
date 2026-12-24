import { describe, expect, it, vi } from 'vitest';
import { answerAgentParams } from '../../src/cli/wmux';

const TARGET = ['--surface', 'surf-target'];

describe('answerAgentParams', () => {
  it('sends the inspected prompt ID as a number with the explicit target and choice', () => {
    expect(answerAgentParams(['--choice', 'allow', '--prompt-id', '42', ...TARGET])).toEqual({
      params: { surfaceId: 'surf-target', promptId: 42, choiceId: 'allow' },
    });
  });

  it.each(['1', '9007199254740991', '00042'])('accepts safe positive decimal %s', (raw) => {
    expect(answerAgentParams([...TARGET, '--prompt-id', raw])).toEqual({
      params: { surfaceId: 'surf-target', promptId: Number(raw), choiceId: null },
    });
  });

  it('preserves positional choice and explicit choice precedence', () => {
    expect(answerAgentParams(['allow', ...TARGET, '--prompt-id', '42'])).toEqual({
      params: { surfaceId: 'surf-target', promptId: 42, choiceId: 'allow' },
    });
    expect(answerAgentParams(['allow', ...TARGET, '--prompt-id', '42', '--choice', 'deny'])).toEqual({
      params: { surfaceId: 'surf-target', promptId: 42, choiceId: 'deny' },
    });
  });

  it('requires an inspected prompt ID rather than filling it in', () => {
    expect(answerAgentParams([...TARGET, '--choice', 'allow'])).toEqual({
      error: expect.stringMatching(/--prompt-id.*positive safe decimal integer.*agent-state.*promptId/),
    });
  });

  it.each([
    '', '0', '-1', '+1', '1.0', '1.5', '1e3', '0x10', ' 42', '42 ',
    'NaN', 'Infinity', '42junk', '9007199254740992', '999999999999999999999999999999',
  ])('refuses invalid prompt ID %j', (raw) => {
    expect(answerAgentParams([...TARGET, '--prompt-id', raw])).toEqual({
      error: expect.stringContaining('--prompt-id'),
    });
  });

  it('does not use the ambient pane as the answer target', () => {
    vi.stubEnv('WMUX_SURFACE_ID', 'surf-caller');
    try {
      expect(answerAgentParams(['--prompt-id', '42', '--choice', 'allow'])).toEqual({
        error: expect.stringContaining('--surface required'),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    [...TARGET, '--prompt-id'],
    [...TARGET, '--prompt-id', '--choice', 'allow'],
    ['--surface', '--prompt-id', '42'],
    [...TARGET, '--prompt-id', '41', '--prompt-id', '42'],
    [...TARGET, '--prompt-id', '42', '--choice'],
    [...TARGET, '--prompt-id', '42', '--unknown', 'x'],
  ])('refuses malformed flags %j', (...args) => {
    expect(answerAgentParams(args)).toEqual({ error: expect.any(String) });
  });
});
