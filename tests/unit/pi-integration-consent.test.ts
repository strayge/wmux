import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changeIntegration, inspectLocalIntegration, listIntegrations } from '../../src/main/agent-integration';
import { piInstructions, piInstructionsForReference } from '../../src/main/pi-context';
import * as ownership from '../../src/main/integration-ownership';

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
      expect(fs.existsSync(reference)).toBe(false);
      if (status || instructions) {
        const config = JSON.parse(fs.readFileSync(extension, 'utf8').match(/wmuxExtension\.config = (\{.*\});/)![1]);
        expect(config.hooks).toBe(status);
        expect(!!config.instructions).toBe(instructions);
        expect(config.instructions).toBe(instructions ? piInstructions() : '');
        expect(config.instructions).not.toContain('report-agent');
        expect(config.instructions).not.toContain('reference.md');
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

  it('keeps status usable and legacy cleanup retryable after a failed instruction removal', async () => {
    fs.mkdirSync(root, { recursive: true });
    await changeIntegration('pi', 'status', true);
    await changeIntegration('pi', 'instructions', true);
    const dir = path.join(root, 'extensions', 'wmux');
    const file = path.join(dir, 'index.js');
    const reference = path.join(dir, 'reference.md');
    const old = piInstructionsForReference(reference, true, 'v11');
    const source = fs.readFileSync(file, 'utf8').replace(JSON.stringify(piInstructions()), () => JSON.stringify(old));
    fs.writeFileSync(file, source);
    fs.writeFileSync(reference, 'old managed reference');
    ownership.rememberArtifacts([file, reference].map(path => ({ path, owner: 'pi' })));
    const before = inspectLocalIntegration('pi')!;
    expect(before.status?.detail).toContain('older instructions');
    expect(before.instructions).toMatchObject({ state: 'installed', updateAvailable: true });
    expect(fs.readFileSync(file, 'utf8')).toBe(source);
    const failure = vi.spyOn(ownership, 'removeArtifacts').mockImplementationOnce(() => { throw new Error('in use'); });
    try {
      await expect(changeIntegration('pi', 'instructions', false, before.instructions)).rejects.toThrow('in use');
    } finally { failure.mockRestore(); }
    const retry = inspectLocalIntegration('pi')!;
    expect(retry.status?.state).toBe('installed');
    expect(retry.instructions).toMatchObject({ state: 'installed', updateAvailable: true });
    await changeIntegration('pi', 'instructions', false, retry.instructions);
    expect(fs.existsSync(reference)).toBe(false);
    expect(inspectLocalIntegration('pi')!.status?.state).toBe('installed');
    expect(inspectLocalIntegration('pi')!.instructions?.state).toBe('absent');
  });

  it('does not accept an obsolete prompt spliced into a newer extension without a receipt', async () => {
    fs.mkdirSync(root, { recursive: true });
    await changeIntegration('pi', 'instructions', true);
    await changeIntegration('pi', 'status', true);
    const entry = path.join(root, 'extensions', 'wmux', 'index.js');
    const source = fs.readFileSync(entry, 'utf8');
    const config = JSON.parse(source.match(/wmuxExtension\.config = (\{.*\});/)![1]);
    const previous = piInstructionsForReference(path.join(path.dirname(entry), 'reference.md'), true, 'v10');
    expect(previous).toContain('wmux report-agent --blocked');
    settings.clear();
    expect(inspectLocalIntegration('pi')!.status!.state).toBe('legacy');
    fs.writeFileSync(entry, source.replace(JSON.stringify(config.instructions), () => JSON.stringify(previous)));
    expect(inspectLocalIntegration('pi')!.status!.state).toBe('conflict');
  });

  it('confirms the actual destination and manages both features through a linked extensions directory', async () => {
    const link = path.join(root, 'extensions');
    const target = path.join(home, 'my extensions');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
    const preview = inspectLocalIntegration('pi')!.instructions!;
    const entry = path.join(fs.realpathSync(target), 'wmux', 'index.js');
    expect(preview.state).toBe('absent');
    expect(preview.detail).toContain(link);
    expect(preview.paths).toContain(entry);
    await changeIntegration('pi', 'instructions', true, preview);
    await changeIntegration('pi', 'status', true);
    expect(fs.readFileSync(entry, 'utf8')).toContain('"hooks":true');
    await changeIntegration('pi', 'instructions', false);
    expect(fs.existsSync(path.join(target, 'wmux', 'reference.md'))).toBe(false);
    const removal = inspectLocalIntegration('pi')!.status!;
    expect(removal.detail).toContain(link);
    expect(removal.paths).toContain(entry);
    await changeIntegration('pi', 'status', false, removal);
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('rejects a redirected confirmation and never transfers ownership to a copy', async () => {
    const link = path.join(root, 'extensions');
    const first = path.join(home, 'first');
    const second = path.join(home, 'second');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.symlinkSync(first, link, 'junction');
    const preview = inspectLocalIntegration('pi')!.status!;
    fs.unlinkSync(link);
    fs.symlinkSync(second, link, 'junction');
    await expect(changeIntegration('pi', 'status', true, preview)).rejects.toThrow('changed since confirmation');
    expect(fs.readdirSync(second)).toEqual([]);
    await changeIntegration('pi', 'status', true);
    fs.cpSync(second, first, { recursive: true });
    fs.unlinkSync(link);
    fs.symlinkSync(first, link, 'junction');
    expect(inspectLocalIntegration('pi')!.status!.state).toBe('conflict');
    await expect(changeIntegration('pi', 'status', false)).rejects.toThrow();
    expect(fs.existsSync(path.join(first, 'wmux', 'index.js'))).toBe(true);
  });

  it('still rejects dangling, nested and agent-home links', async () => {
    const link = path.join(root, 'extensions');
    const target = path.join(home, 'target');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(target, link, 'junction');
    expect(inspectLocalIntegration('pi')!.status!.state).toBe('conflict');
    fs.mkdirSync(target);
    fs.symlinkSync(home, path.join(target, 'wmux'), 'junction');
    await expect(changeIntegration('pi', 'status', true)).rejects.toThrow('symlink');
    expect(fs.existsSync(path.join(home, 'index.js'))).toBe(false);
    fs.unlinkSync(path.join(target, 'wmux'));
    const alias = path.join(home, 'alias');
    fs.symlinkSync(root, alias, 'junction');
    vi.stubEnv('PI_CODING_AGENT_DIR', alias);
    expect(inspectLocalIntegration('pi')!.status!.state).toBe('conflict');
  });

  it.each(['granted', 'declined', 'unset', 'unknown'])('never creates Pi’s home from a %s decision', async decision => {
    settings.set('agentIntegration', { decision, features: { hooks: true } });
    const pi = (await listIntegrations()).find(item => item.id === 'pi');
    expect(pi?.available).toBe(false);
    await expect(changeIntegration('pi', 'status', true)).rejects.toThrow();
    expect(fs.existsSync(root)).toBe(false);
  });
});
