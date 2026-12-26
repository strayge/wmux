import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import {
  ensurePiExtension,
  getPiAgentDir,
  getPiExtensionPath,
  piInstructions,
  piInstructionsForReference,
  removePiExtension,
  PI_CONTEXT_FILE_NAMES,
} from '../../src/main/pi-context';
import * as instructionSource from '../../src/main/agent-instructions';

const require_ = createRequire(import.meta.url);
const { AGENTS } = require_('../../resources/wmux-orchestrator/scripts/launch-agent.js') as {
  AGENTS: Record<string, { bin: string; args: (p: string) => string[] }>;
};

const BOTH = { instructions: true, hooks: true };
const BLOCK = '<!-- wmux:start -->\nold instructions\n<!-- wmux:end -->';

describe('Pi scoped instruction installation', () => {
  let tmp: string;
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pi-'));
    saved = { ...process.env };
    process.env.USERPROFILE = tmp;
    process.env.HOME = tmp;
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.WMUX_NATIVE_PI;
    delete process.env.WMUX_PI_OWNER;
    delete process.env.WMUX_PI_REFERENCE;
    expect(os.homedir()).toBe(tmp);
    fs.mkdirSync(path.join(tmp, '.pi/agent'), { recursive: true });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, Symbol.for('wmux:pi-owner'));
    for (const key of ['WMUX_PI_OWNER', 'USERPROFILE', 'HOME', 'PI_CODING_AGENT_DIR', 'WMUX', 'WMUX_SURFACE_ID', 'WMUX_NATIVE_PI', 'WMUX_PI_REFERENCE', 'WMUX_PI_INSTRUCTIONS', 'PI_IMAGE_PROTOCOL']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const agentDir = () => path.join(tmp, '.pi', 'agent');
  const dest = () => path.join(agentDir(), 'extensions', 'wmux', 'index.js');
  const reference = () => path.join(path.dirname(dest()), 'reference.md');
  const legacy = () => path.join(agentDir(), 'extensions', 'wmux.js');
  const read = (file = dest()) => fs.readFileSync(file, 'utf-8');
  const write = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf-8');
  };

  it('honours the agent directory override, including tilde expansion', () => {
    expect(getPiAgentDir()).toBe(agentDir());
    expect(getPiExtensionPath()).toBe(dest());
    process.env.PI_CODING_AGENT_DIR = '~/custom-pi';
    expect(getPiAgentDir()).toBe(path.join(tmp, 'custom-pi'));
    process.env.PI_CODING_AGENT_DIR = path.join(tmp, 'elsewhere');
    fs.mkdirSync(getPiAgentDir(), { recursive: true });
    ensurePiExtension(BOTH);
    expect(fs.existsSync(getPiExtensionPath())).toBe(true);
    expect(fs.existsSync(dest())).toBe(false);
  });

  it('does not redirect a relative agent directory override into the default profile', () => {
    process.env.PI_CODING_AGENT_DIR = 'relative-agent';
    expect(getPiAgentDir()).toBe(agentDir());
  });

  it('delivers the shared static note without treating inherited environment as launch verification', async () => {
    Object.assign(process.env, { WMUX: '1', WMUX_SURFACE_ID: 'surf-test' });
    ensurePiExtension(BOTH);
    expect(fs.existsSync(reference())).toBe(false);
    for (const name of PI_CONTEXT_FILE_NAMES) expect(fs.existsSync(path.join(agentDir(), name))).toBe(false);

    const factory = (await import(/* @vite-ignore */ dest())).default;
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    factory({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, [...handlers.get(name) ?? [], handler]) });
    const ctx = { mode: 'tui' };
    for (const handler of handlers.get('session_start')!) await handler({}, ctx);
    const event = { systemPromptOptions: { sections: { personal: 'keep me' } } };
    for (const handler of handlers.get('before_agent_start')!) await handler(event, ctx);
    const sections = event.systemPromptOptions.sections as Record<string, string>;
    expect(sections.personal).toBe('keep me');
    expect(sections.wmux).toBe(instructionSource.readRenderedInstructions()!.trim());
    expect(sections.wmux).not.toContain('This session is running inside wmux.');
    expect(sections.wmux).toContain('wmux help browser');
    expect(sections.wmux).toContain('wmux markdown');
    expect(sections.wmux).not.toContain('reference.md');
    expect(sections.wmux).not.toContain('report-agent');
    expect(sections.wmux).not.toContain('wmux ping');
    expect(sections.wmux).not.toContain('{{WMUX_CLI_BIN}}');
  });

  it('leaves Native Pi instructions to its bundle regardless of installed consent', async () => {
    ensurePiExtension({ instructions: true, hooks: false });
    Object.assign(process.env, { WMUX: '1', WMUX_SURFACE_ID: 'surf-test', WMUX_NATIVE_PI: 'surf-test', WMUX_PI_INSTRUCTIONS: '0' });
    const factory = (await import(/* @vite-ignore */ dest())).default;
    const handlers = new Map();
    factory({ on: (name: string, handler: unknown) => handlers.set(name, handler) });
    expect(handlers.size).toBe(0);
  });

  it('does not rewrite unchanged files, but updates consent even at the same version', () => {
    ensurePiExtension(BOTH);
    const source = read();
    const mtime = fs.statSync(dest()).mtimeMs;
    ensurePiExtension(BOTH);
    expect(fs.statSync(dest()).mtimeMs).toBe(mtime);
    ensurePiExtension({ instructions: false, hooks: true });
    expect(read()).not.toBe(source);
    expect(read()).toContain('"instructions":"","hooks":true');
    expect(fs.existsSync(reference())).toBe(false);
  });

  it('installs the complete extension even for hooks-only consent, then removes the legacy entry point', () => {
    write(legacy(), '// wmux-plugin-version: 0\n// stale\n');
    ensurePiExtension({ instructions: false, hooks: true });
    expect(read()).toContain('"instructions":"","hooks":true');
    expect(fs.existsSync(legacy())).toBe(false);
    expect(fs.existsSync(reference())).toBe(false);
  });

  it.each(['legacy', 'directory'])('does not overwrite an unmanaged %s extension', (layout) => {
    const file = layout === 'legacy' ? legacy() : dest();
    write(file, 'export default () => {};\n');
    ensurePiExtension(BOTH);
    expect(read(file)).toBe('export default () => {};\n');
    expect(fs.existsSync(reference())).toBe(false);
    removePiExtension();
    expect(fs.existsSync(file)).toBe(true);
  });

  it.each(['index.ts', 'package.json'])('keeps the legacy extension when %s would shadow its replacement', (entry) => {
    write(legacy(), '// wmux-plugin-version: 0\n');
    const other = path.join(path.dirname(dest()), entry);
    write(other, entry === 'package.json' ? '{"pi":{"extensions":["custom.js"]}}' : 'export default () => {};\n');
    if (entry === 'package.json') write(path.join(path.dirname(dest()), 'custom.js'), 'export default () => {};\n');
    ensurePiExtension(BOTH);
    expect(fs.existsSync(legacy())).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(dest())).toBe(false);
    expect(fs.existsSync(reference())).toBe(false);
  });

  it.each(['# My reference\n', '<!-- wmux-pi-reference — AUTO-MANAGED BY wmux. -->\nold guide\n'])('never reads, rewrites or removes a pre-existing reference', contents => {
    write(reference(), contents);
    const mtime = fs.statSync(reference()).mtimeMs;
    ensurePiExtension(BOTH);
    expect(read(reference())).toBe(contents);
    expect(read()).toContain(JSON.stringify(piInstructions()));
    ensurePiExtension({ instructions: false, hooks: true });
    removePiExtension();
    expect(read(reference())).toBe(contents);
    expect(fs.statSync(reference()).mtimeMs).toBe(mtime);
  });

  it('does not remove the legacy entry point if replacement installation fails', () => {
    write(legacy(), '// wmux-plugin-version: 0\n');
    fs.mkdirSync(dest(), { recursive: true });
    ensurePiExtension(BOTH);
    expect(fs.existsSync(legacy())).toBe(true);
  });

  it('removes managed files and the empty directory, preserving other directory contents', () => {
    ensurePiExtension(BOTH);
    const personal = path.join(path.dirname(dest()), 'notes.md');
    write(personal, 'mine');
    removePiExtension();
    expect(fs.existsSync(dest())).toBe(false);
    expect(fs.existsSync(reference())).toBe(false);
    expect(read(personal)).toBe('mine');
    fs.unlinkSync(personal);
    ensurePiExtension(BOTH);
    removePiExtension();
    expect(fs.existsSync(path.dirname(dest()))).toBe(false);
    expect(() => removePiExtension()).not.toThrow();
  });

  it('does not remove an empty directory it did not create', () => {
    fs.mkdirSync(path.dirname(dest()), { recursive: true });
    removePiExtension();
    expect(fs.existsSync(path.dirname(dest()))).toBe(true);
  });

  it('cleans up managed legacy entry points even without a directory installation', () => {
    write(legacy(), '// wmux-plugin-version: 0\n');
    removePiExtension();
    expect(fs.existsSync(legacy())).toBe(false);
  });

  it('leaves legacy context blocks to the explicit instructions action', () => {
    for (const name of PI_CONTEXT_FILE_NAMES) write(path.join(agentDir(), name), `# Mine\n\n${BLOCK}\n\nKeep this.\n`);
    ensurePiExtension(BOTH);
    ensurePiExtension({ instructions: false, hooks: true });
    removePiExtension();
    for (const name of PI_CONTEXT_FILE_NAMES) {
      expect(read(path.join(agentDir(), name))).toBe(`# Mine\n\n${BLOCK}\n\nKeep this.\n`);
    }
  });

  it('fails before changing an existing extension when enabled instructions are unavailable', () => {
    ensurePiExtension(BOTH);
    const previous = read();
    vi.spyOn(instructionSource, 'readRenderedInstructions').mockReturnValue(null);
    expect(() => ensurePiExtension(BOTH)).toThrow('instructions are unavailable');
    expect(read()).toBe(previous);
    expect(fs.existsSync(reference())).toBe(false);
    expect(() => ensurePiExtension({ instructions: false, hooks: true })).not.toThrow();
  });
});

describe('Pi legacy instruction recognition', () => {
  it.each([
    ['legacy', false, '44d1f30f0d6efca45dfd1e6ec788e028141fe159c78837413d0694cd8e78ae75'],
    ['legacy', true, '44d1f30f0d6efca45dfd1e6ec788e028141fe159c78837413d0694cd8e78ae75'],
    ['v10', false, 'd64e3b777c4976f37f98bf50fdc9b4c6b0638f4c0f208ad239b28e74a81e7df8'],
    ['v10', true, '8a0b614d7f4f6d99f2095f90af93c00a0acafd8d28d8459ea17110b4c5238d78'],
    ['v11', false, '9c0aa6c62919b4dccc4f52799b6a22e6d1a091a083cf1d2e8a048746ee136191'],
    ['v11', true, '59bc2bb63c7e337edcb95f3cc6eb591236fa164878f87ef3468bd0045413b15a'],
  ] as const)('preserves exact %s instructions with hooks %s', (version, hooks, expected) => {
    const instructions = piInstructionsForReference('/reference.md', hooks, version);
    expect(createHash('sha256').update(instructions).digest('hex')).toBe(expected);
  });
});

describe('#231 orchestrator can launch pi workers', () => {
  it('knows pi alongside claude, opencode and omp', () => {
    expect(Object.keys(AGENTS)).toEqual(
      expect.arrayContaining(['claude', 'opencode', 'omp', 'pi']),
    );
    expect(AGENTS.pi.bin).toBe('pi');
  });

  it('keeps the prompt out of the flag parser', () => {
    for (const agent of Object.values(AGENTS)) {
      const args = agent.args('--not-a-flag');
      expect(args[args.length - 2]).toBe('--');
      expect(args[args.length - 1]).toBe('--not-a-flag');
    }
  });
});
