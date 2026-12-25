import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { changeIntegration } from '../../src/main/agent-integration';
import { changeWslIntegration } from '../../src/main/wsl-claude-hooks';

vi.mock('../../src/main/wsl-claude-hooks', () => ({ changeWslIntegration: vi.fn() }));

describe('target-specific WSL consent', () => {
  it('only forwards the named distribution, action and reviewed files', async () => {
    const entry = { paths: ['Ubuntu:~/.claude/settings.json'], state: 'absent' } as const;
    await changeIntegration('wsl:Ubuntu', 'status', true, { ...entry, paths: [...entry.paths] });
    expect(changeWslIntegration).toHaveBeenCalledExactlyOnceWith('Ubuntu', 'status', true, entry);
  });
  it('cannot schedule installation or cleanup at startup or on a pane opening', () => {
    for (const file of ['index.ts', 'pty-manager.ts']) {
      const text = fs.readFileSync(path.resolve(__dirname, '../../src/main', file), 'utf8');
      expect(text).not.toMatch(/initAgentIntegration|wsl-claude-hooks|changeIntegration\(/);
    }
  });
});
