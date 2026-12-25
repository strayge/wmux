import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changeIntegration, listIntegrations } from '../../src/main/agent-integration';

const settings = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../src/main/settings-store', () => ({
  loadSettings: () => Object.fromEntries(settings),
  saveSetting: (k: string, v: unknown) => !!settings.set(k, v),
}));
vi.mock('../../src/main/wsl-claude-hooks', () => ({ listWslIntegrations: async () => [] }));

let home: string;
let root: string;
beforeEach(() => {
  settings.clear();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pi-grant-'));
  root = path.join(home, '.pi', 'agent');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('PI_CODING_AGENT_DIR', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('Pi instruction and status consent', () => {
  it.each(['status', 'instructions'] as const)('preserves independent choices starting with %s', async first => {
    fs.mkdirSync(root, { recursive: true });
    const dir = path.join(root, 'extensions', 'wmux');
    const reference = path.join(dir, 'reference.md');
    const extension = path.join(dir, 'index.js');
    const second = first === 'status' ? 'instructions' : 'status';
    async function check(status: boolean, instructions: boolean) {
      const pi = (await listIntegrations()).find(target => target.id === 'pi')!;
      expect(pi.status?.state).toBe(status ? 'installed' : 'absent');
      expect(pi.instructions?.state).toBe(instructions ? 'installed' : 'absent');
      expect(fs.existsSync(reference)).toBe(instructions);
      if (status || instructions) {
        const config = JSON.parse(fs.readFileSync(extension, 'utf8').match(/wmuxExtension\.config = (\{.*\});/)![1]);
        expect(config.hooks).toBe(status);
        expect(!!config.instructions).toBe(instructions);
      } else expect(fs.existsSync(extension)).toBe(false);
    }
    await changeIntegration('pi', first, true);
    await check(first === 'status', first === 'instructions');
    await changeIntegration('pi', second, true);
    await check(true, true);
    await changeIntegration('pi', first, false);
    await check(second === 'status', second === 'instructions');
    await changeIntegration('pi', second, false);
    await check(false, false);
    expect(fs.readdirSync(home)).toEqual(['.pi']);
  });
  it.each(['granted', 'declined', 'unset', 'unknown'])('never creates Pi’s home from a %s decision', async decision => {
    settings.set('agentIntegration', { decision, features: { hooks: true } });
    const pi = (await listIntegrations()).find(item => item.id === 'pi');
    expect(pi?.available).toBe(false);
    await expect(changeIntegration('pi', 'status', true)).rejects.toThrow();
    expect(fs.existsSync(root)).toBe(false);
  });
});
