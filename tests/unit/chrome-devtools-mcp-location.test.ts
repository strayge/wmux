import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { changeIntegration, listIntegrations } from '../../src/main/agent-integration';

const settings = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../src/main/settings-store', () => ({
  loadSettings: () => Object.fromEntries(settings), saveSetting: (k: string, v: unknown) => !!settings.set(k, v),
}));
vi.mock('../../src/main/wsl-claude-hooks', () => ({ listWslIntegrations: async () => [] }));

describe('retired browser MCP integration', () => {
  let home: string;
  beforeEach(() => {
    settings.clear();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-retired-mcp-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', path.join(home, 'custom-qwen'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    expect(os.homedir()).toBe(home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });
  it.each(['unset', 'granted', 'declined'])('leaves old %s settings alone, even during explicit hook changes', async decision => {
    const original = {
      oauthAccount: { id: 'keep' },
      mcpServers: {
        'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.2.0', '--browserUrl=http://127.0.0.1:9222'] },
        mine: { command: 'my-server' },
      },
      enabledPlugins: { 'chrome-devtools-mcp@claude-plugins-official': false, 'my-plugin@mine': true },
    };
    const config = JSON.stringify(original) + '\n';
    const files = ['.claude.json', '.claude/settings.json', '.qwen/settings.json', 'custom-qwen/settings.json']
      .map(file => path.join(home, file));
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, config);
    }
    const modified = files.map(file => fs.statSync(file).mtimeMs);
    for (const browserMcp of [true, false]) {
      settings.set('agentIntegration', { decision, features: { browserMcp } });
      await listIntegrations();
      for (const [index, file] of files.entries()) {
        expect(fs.readFileSync(file, 'utf8')).toBe(config);
        expect(fs.statSync(file).mtimeMs).toBe(modified[index]);
      }
    }
    for (const [id, file] of [['claude', files[1]], ['qwen', files[3]]]) {
      await changeIntegration(id, 'status', true);
      const { hooks, ...actual } = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(hooks.SessionStart.length).toBeGreaterThan(0);
      expect(actual).toEqual(original);
      await changeIntegration(id, 'status', false);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original);
    }
    for (const file of [files[0], files[2]]) expect(fs.readFileSync(file, 'utf8')).toBe(config);
  });
});
