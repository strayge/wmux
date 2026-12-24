import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Keep Claude and Qwen writers real; unrelated integrations and system probes
// are outside this regression's filesystem boundary.
vi.mock('../../src/main/opencode-context', () => ({
  ensureOpencodeContext: vi.fn(), ensureOpencodePlugin: vi.fn(),
  removeOpencodeContext: vi.fn(), removeOpencodePlugin: vi.fn(),
}));
vi.mock('../../src/main/kiro-context', () => ({ ensureKiroContext: vi.fn(), removeKiroContext: vi.fn() }));
vi.mock('../../src/main/omp-context', () => ({
  ensureOmpContext: vi.fn(), removeOmpContext: vi.fn(), ensureOmpExtension: vi.fn(), removeOmpExtension: vi.fn(),
}));
vi.mock('../../src/main/grok-context', () => ({
  ensureGrokContext: vi.fn(), ensureGrokHooks: vi.fn(), removeGrokContext: vi.fn(), removeGrokHooks: vi.fn(),
}));
vi.mock('../../src/main/agy-context', () => ({ ensureAgyPlugin: vi.fn(), removeAgyPlugin: vi.fn() }));
vi.mock('../../src/main/hermes-context', () => ({ ensureHermesPlugin: vi.fn(), removeHermesPlugin: vi.fn() }));
vi.mock('../../src/main/wsl-claude-hooks', () => ({ setWslClaudeHooksWanted: vi.fn() }));
vi.mock('../../src/main/pi-context', () => ({
  ensurePiExtension: vi.fn(), removePiExtension: vi.fn(), removePiContext: vi.fn(),
}));
vi.mock('../../src/main/settings-store', () => ({ loadSettings: vi.fn(), saveSetting: vi.fn() }));

import { applyConsent } from '../../src/main/agent-integration';

describe('retired browser MCP integration', () => {
  let home: string;
  let saved: Record<string, string | undefined>;
  const keys = ['HOME', 'USERPROFILE', 'QWEN_HOME'];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-retired-mcp-'));
    saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.QWEN_HOME = path.join(home, 'custom-qwen');
    expect(os.homedir()).toBe(home);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    { decision: 'unset', enabled: true },
    { decision: 'granted', enabled: true },
    { decision: 'granted', enabled: false },
    { decision: 'declined', enabled: true },
  ] as const)('preserves existing MCP data and plugin flags for %j', ({ decision, enabled }) => {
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
      applyConsent({ decision, features: { instructions: enabled, hooks: enabled, orchestrator: enabled, browserMcp } });
      for (const [index, file] of files.entries()) {
        const raw = fs.readFileSync(file, 'utf8');
        const actual = JSON.parse(raw);
        if (decision === 'granted' && enabled && (index === 1 || index === 3)) {
          expect(actual.hooks.SessionStart.length).toBeGreaterThan(0);
          delete actual.hooks;
          expect(actual).toEqual(original);
        } else {
          expect(raw).toBe(config);
          expect(fs.statSync(file).mtimeMs).toBe(modified[index]);
        }
      }
    }
  });
});
