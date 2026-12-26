import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../src/main/wsl-claude-hooks', () => ({ listWslIntegrations: async () => [] }));
let home: string;
let listIntegrations: typeof import('../../src/main/agent-integration').listIntegrations;
let changeIntegration: typeof import('../../src/main/agent-integration').changeIntegration;
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-inventory-'));
  vi.resetModules();
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', path.join(home, 'appdata'));
  vi.stubEnv('PI_CODING_AGENT_DIR', '');
  vi.stubEnv('PI_CONFIG_DIR', '');
  vi.stubEnv('GROK_HOME', '');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.stubEnv('QWEN_HOME', '');
  vi.stubEnv('HERMES_HOME', path.join(home, '.hermes'));
  ({ listIntegrations, changeIntegration } = await import('../../src/main/agent-integration'));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });
const mkdir = (relative: string) => fs.mkdirSync(path.join(home, relative), { recursive: true });
const target = async (id: string) => (await listIntegrations()).find(row => row.id === id)!;

describe('persistent provider inventory', () => {
  it('lists unsupported homes without creating them, even with an old decision', async () => {
    const { saveSetting } = await import('../../src/main/settings-store');
    saveSetting('agentIntegration', { decision: 'granted', features: { hooks: true } });
    const before = fs.readdirSync(home);
    expect((await listIntegrations()).map(row => row.id)).toEqual(expect.arrayContaining(['claude', 'pi', 'omp', 'opencode', 'kiro', 'qwen', 'grok', 'agy', 'hermes:default']));
    expect((await target('claude')).available).toBe(false);
    expect(fs.readdirSync(home)).toEqual(before);
    await expect(changeIntegration('claude', 'status', true)).rejects.toThrow('home does not exist');
  });

  it('offers replacement of verified older Claude guidance only on explicit removal and install', async () => {
    mkdir('.claude/skills/wmux');
    const file = path.join(home, '.claude/CLAUDE.md');
    const skill = path.join(home, '.claude/skills/wmux/SKILL.md');
    const old = '# Mine\n\n<!-- wmux:start -->\nold stub\n<!-- wmux:end -->';
    fs.writeFileSync(file, old);
    fs.writeFileSync(skill, 'old skill');
    const { rememberArtifacts } = await import('../../src/main/integration-ownership');
    rememberArtifacts([{ owner: 'claude', path: file, kind: 'block' }, { owner: 'claude', path: skill }]);
    const preview = (await target('claude')).instructions!;
    expect(preview).toMatchObject({ state: 'installed', updateAvailable: true, paths: [file, skill] });
    expect(fs.readFileSync(file, 'utf8')).toBe(old);
    fs.appendFileSync(skill, ' changed');
    await expect(changeIntegration('claude', 'instructions', false, preview)).rejects.toThrow('changed since confirmation');
    expect((await target('claude')).instructions?.state).toBe('conflict');
    fs.writeFileSync(skill, 'old skill');
    await changeIntegration('claude', 'instructions', false, preview);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe('# Mine');
    const install = (await target('claude')).instructions!;
    expect(install.paths).toEqual([file]);
    await changeIntegration('claude', 'instructions', true, install);
    expect((await target('claude')).instructions?.updateAvailable).toBeFalsy();
    expect(fs.existsSync(skill)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toContain('wmux whoami');
  });

  it('changes only the selected provider and feature and persists ownership', async () => {
    mkdir('.omp/agent'); mkdir('.qwen');
    const preview = (await target('omp')).status!;
    await changeIntegration('omp', 'status', true, preview);
    expect((await target('omp')).status!.state).toBe('installed');
    expect((await target('omp')).instructions!.state).toBe('absent');
    expect(fs.readdirSync(path.join(home, '.qwen'))).toEqual([]);
    vi.resetModules();
    const reloaded = await import('../../src/main/agent-integration');
    expect((await reloaded.listIntegrations()).find(row => row.id === 'omp')!.status!.state).toBe('installed');
    await reloaded.changeIntegration('omp', 'status', false);
    expect(fs.existsSync(preview.paths[0])).toBe(false);
  });

  it('refuses edited owned entries and stale confirmations', async () => {
    mkdir('.omp/agent');
    await changeIntegration('omp', 'status', true);
    const before = (await target('omp')).status!;
    fs.appendFileSync(before.paths[0], '\n// personal edit\n');
    expect((await target('omp')).status!.state).toBe('conflict');
    await expect(changeIntegration('omp', 'status', false, before)).rejects.toThrow('changed since confirmation');
    await expect(changeIntegration('omp', 'status', false)).rejects.toThrow('Changed since wmux installed');
    expect(fs.readFileSync(before.paths[0], 'utf8')).toContain('personal edit');
  });

  it('preserves shared user instructions and unrelated hooks', async () => {
    mkdir('.qwen');
    fs.writeFileSync(path.join(home, '.qwen/QWEN.md'), '# My rules\n');
    fs.writeFileSync(path.join(home, '.qwen/settings.json'), JSON.stringify({ model: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-hook' }] }] } }));
    await changeIntegration('qwen', 'instructions', true);
    await changeIntegration('qwen', 'status', true);
    const settings = path.join(home, '.qwen/settings.json');
    const parsed = JSON.parse(fs.readFileSync(settings, 'utf8')); parsed.model = 'changed';
    fs.writeFileSync(settings, JSON.stringify(parsed));
    await changeIntegration('qwen', 'status', false);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ model: 'changed', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-hook' }] }] } });
    expect((await target('qwen')).instructions!.state).toBe('installed');
    await changeIntegration('qwen', 'instructions', false);
    expect(fs.readFileSync(path.join(home, '.qwen/QWEN.md'), 'utf8').trim()).toBe('# My rules');
  });

  it('recognizes receiptless Windows Pi extensions without normalizing confirmed revisions', async () => {
    mkdir('.pi/agent');
    const { ensurePiExtension, getPiExtensionPath } = await import('../../src/main/pi-context');
    ensurePiExtension({ instructions: false, hooks: true });
    const file = getPiExtensionPath();
    const lf = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    fs.writeFileSync(file, lf.replaceAll('\n', '\r\n'));
    const preview = (await target('pi')).status!;
    expect(preview.state).toBe('legacy');
    fs.writeFileSync(file, lf);
    await expect(changeIntegration('pi', 'status', false, preview)).rejects.toThrow('changed since confirmation');
    fs.writeFileSync(file, `// user edit\r\n${lf}`);
    expect((await target('pi')).status!.state).toBe('conflict');
  });

  it('keeps Pi status independent and creates no hooks-only reference', async () => {
    mkdir('.pi/agent');
    await changeIntegration('pi', 'status', true);
    const row = await target('pi');
    expect(row.status!.state).toBe('installed');
    expect(row.instructions!.state).toBe('absent');
    expect(fs.existsSync(path.join(home, '.pi/agent/extensions/wmux/reference.md'))).toBe(false);
    await changeIntegration('pi', 'instructions', true);
    await changeIntegration('pi', 'status', false);
    expect((await target('pi')).instructions!.state).toBe('installed');
    expect((await target('pi')).status!.state).toBe('absent');
    await changeIntegration('pi', 'instructions', false);
    expect(fs.existsSync(path.join(home, '.pi/agent/extensions/wmux/index.js'))).toBe(false);
  });

  it('preserves whitespace and refuses to rewrite invalid UTF-8 in shared instructions', async () => {
    mkdir('.omp/agent');
    const file = path.join(home, '.omp/agent/AGENTS.md');
    const original = 'user text\n\n\n\nmore notes\n';
    fs.writeFileSync(file, original);
    await changeIntegration('omp', 'instructions', true);
    await changeIntegration('omp', 'instructions', false);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    const invalid = Buffer.from([0xff, 0x41]);
    fs.writeFileSync(file, invalid);
    await expect(changeIntegration('omp', 'instructions', true)).rejects.toThrow();
    expect(fs.readFileSync(file)).toEqual(invalid);
  });

  it('does not let Pi consume an OMP extension through a shared home override', async () => {
    const shared = path.join(home, 'shared-agent');
    fs.mkdirSync(shared);
    process.env.PI_CODING_AGENT_DIR = shared;
    await changeIntegration('omp', 'status', true);
    const file = path.join(shared, 'extensions/wmux.js');
    const before = fs.readFileSync(file, 'utf8');
    expect((await target('pi')).status!.state).toBe('conflict');
    await expect(changeIntegration('pi', 'status', true)).rejects.toThrow();
    await expect(changeIntegration('pi', 'status', false)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('does not treat a linked user context as a local Pi extension', async () => {
    mkdir('.pi/agent');
    const doc = path.join(home, 'notes');
    fs.writeFileSync(doc, '# wmux\nMy own notes');
    fs.symlinkSync(doc, path.join(home, '.pi/agent/AGENTS.md'));
    expect((await target('pi')).localIssue).toBeUndefined();
    fs.writeFileSync(doc, '<!-- wmux:start -->\nold bridge\n<!-- wmux:end -->');
    expect((await target('pi')).localIssue).toBeUndefined();
    expect((await target('pi')).instructions?.state).toBe('conflict');
  });

  it('does not touch a Pi reference or legacy instructions when changing status', async () => {
    mkdir('.pi/agent');
    await changeIntegration('pi', 'instructions', true);
    const reference = path.join(home, '.pi/agent/extensions/wmux/reference.md');
    fs.appendFileSync(reference, '\nmy reference notes\n');
    const legacy = path.join(home, '.pi/agent/AGENTS.md');
    fs.writeFileSync(legacy, '<!-- wmux:start -->\nmy legacy notes\n<!-- wmux:end -->');
    const before = fs.readFileSync(reference, 'utf8');
    await changeIntegration('pi', 'status', true);
    expect(fs.readFileSync(reference, 'utf8')).toBe(before);
    expect(fs.readFileSync(legacy, 'utf8')).toContain('my legacy notes');
    expect((await target('pi')).instructions!.state).toBe('conflict');
  });

  it('lists Hermes profiles separately and never enables a sibling', async () => {
    mkdir('.hermes/profiles/work');
    fs.writeFileSync(path.join(home, '.hermes/profiles/work/config.yaml'), '');
    expect((await listIntegrations()).filter(row => row.id.startsWith('hermes:')).map(row => row.id)).toEqual(['hermes:default', 'hermes:work']);
    expect((await target('hermes:work')).status!.paths).toContain(path.join(home, '.hermes/profiles/work/config.yaml'));
    await expect(changeIntegration('hermes:work', 'status', true)).rejects.toThrow('executable is unavailable');
    expect(fs.existsSync(path.join(home, '.hermes/plugins'))).toBe(false);
  });

  it('freezes unverified marked files and rejects symlinks', async () => {
    mkdir('.kiro/steering');
    const file = path.join(home, '.kiro/steering/wmux.md');
    fs.writeFileSync(file, '<!-- wmux:start -->\npersonal edit\n<!-- wmux:end -->');
    expect((await target('kiro')).instructions!.state).toBe('conflict');
    await expect(changeIntegration('kiro', 'instructions', false)).rejects.toThrow('manual review');
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(home, '.kiro/steering/other.md'), file);
    expect((await target('kiro')).instructions!.state).toBe('conflict');
    await expect(changeIntegration('kiro', 'instructions', true)).rejects.toThrow('symlink');
  });
});
