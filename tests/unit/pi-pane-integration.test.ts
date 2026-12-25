import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyPiPaneEnv } from '../../src/main/pi-pane-integration';
import { normalizeAgentPreferences } from '../../src/shared/agent-integrations';
import { mergeResume, scopedPiCommand } from '../../src/shared/agent-launcher';

const preferences = vi.hoisted(() => ({ piStatus: false, piInstructions: false }));
vi.mock('../../src/main/agent-preferences', () => ({ agentPreferences: () => preferences }));
afterEach(() => { preferences.piStatus = false; preferences.piInstructions = false; });

describe('launch-local Pi consent', () => {
  it('defaults only missing wmux-only settings to on and preserves saved opt-outs', () => {
    expect(normalizeAgentPreferences(undefined)).toEqual({ automaticStatus: true, piStatus: true, piInstructions: true, claudeStatus: true });
    const off = { automaticStatus: false, piStatus: false, piInstructions: false, claudeStatus: false };
    expect(normalizeAgentPreferences(off)).toEqual(off);
    expect(normalizeAgentPreferences({ piStatus: false })).toMatchObject({ piStatus: false, piInstructions: true, claudeStatus: true });
  });

  it('drops inherited integration flags when disabled without changing PATH', () => {
    const env = { PATH: '/user/bin', WMUX_PI_EXTENSION: '/old', WMUX_PI_STATUS: '1', WMUX_PI_IMAGE_PROTOCOL: 'kitty' };
    applyPiPaneEnv(env, 'zsh');
    expect(env).toEqual({ PATH: '/user/bin' });
  });

  it.each([[true, false], [false, true], [true, true]])('snapshots status=%s and instructions=%s independently', (status, instructions) => {
    preferences.piStatus = status; preferences.piInstructions = instructions;
    const env: Record<string, string> = { PATH: '/user/bin', WSLENV: 'LANG/u:WMUX_PI_EXTENSION/u' };
    applyPiPaneEnv(env, 'wsl');
    expect(env.WMUX_PI_STATUS).toBe(status ? '1' : '0');
    expect(env.WMUX_PI_IMAGE_PROTOCOL).toBe('kitty');
    expect(env.WSLENV.split(':')).toContain('WMUX_PI_IMAGE_PROTOCOL/u');
    expect(env.WMUX_PI_INSTRUCTIONS).toBe(instructions ? '1' : '0');
    expect(env.WMUX_PI_EXTENSION).toMatch(/pi-extension[/\\]wmux\.js$/);
    expect(env.WMUX_PI_REFERENCE).toMatch(/claude-instructions\.md$/);
    expect(env.WSLENV.split(':').filter(entry => entry.startsWith('WMUX_PI_EXTENSION'))).toEqual(['WMUX_PI_EXTENSION/up']);
    expect(env.PATH).toBe('/user/bin');
  });
});

describe('explicit Terminal Pi and exact generated resume', () => {
  const file = '/home/user/session with space.jsonl';
  it('loads the extension only on generated resumes, preserving user launchers and opt-outs', () => {
    const generated = mergeResume(undefined, 'pi', file, 'zsh', 'darwin', true)!;
    expect(generated).toEqual([scopedPiCommand(`--session '${file}'`, 'zsh')]);
    expect(mergeResume(['pi --no-extensions'], 'pi', file, 'zsh', 'darwin', true)).toEqual([`pi --no-extensions --session '${file}'`]);
    expect(mergeResume(['pi --no-session'], 'pi', file, 'zsh', 'darwin', true)).toBeNull();
    expect(mergeResume(['pi --extension /personal/ext.js'], 'pi', file, 'zsh', 'darwin', true)).toEqual([`pi --extension /personal/ext.js --session '${file}'`]);
  });

  it.each([['pwsh', 'win32', 'C:\\sessions\\saved.jsonl'], ['cmd', 'win32', 'C:\\sessions\\saved.jsonl'], ['wsl', 'win32', file], ['zsh', 'darwin', file], ['fish', 'linux', file]])('recognizes %s scoped launches and refuses another agent resume', (shell, platform, session) => {
    const base = [scopedPiCommand('', shell)];
    expect(mergeResume(base, 'claude', 'abcdef1234', shell, platform, true)).toBeNull();
    for (const supplied of [shell, undefined, '']) {
      const restored = mergeResume(base, 'pi', session, supplied, platform, true)!;
      expect(restored).toHaveLength(1);
      expect(restored[0]).toContain('--session');
      expect(mergeResume(restored, 'claude', 'abcdef1234', supplied, platform, true)).toBeNull();
      expect(mergeResume(restored, 'pi', session, supplied, platform, true)).toEqual(restored);
    }
  });

  it('replaces its own explicit launch on restore rather than typing a second Pi into the TUI', () => {
    const base = [scopedPiCommand('', 'wsl -d Ubuntu')];
    expect(mergeResume(base, 'pi', file, 'wsl -d Ubuntu', 'win32', true)).toEqual([scopedPiCommand(`--session '${file}'`, 'wsl -d Ubuntu')]);
    expect(base).toEqual([scopedPiCommand('', 'wsl -d Ubuntu')]);
  });

  it.skipIf(process.platform === 'win32')('passes literal extension and session paths through the POSIX launcher and fallback', () => {
    const home = mkdtempSync(join(tmpdir(), 'wmux-pi-shell-'));
    try {
      writeFileSync(join(home, 'pi'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
      const extension = "/wmux path/'$(touch never)/extension.js";
      const command = scopedPiCommand(`--session '${file}'`, 'wsl');
      const env = { ...process.env, HOME: home, PATH: `${home}:/usr/bin:/bin`, WMUX_PI_EXTENSION: extension };
      expect(execFileSync('/bin/sh', ['-c', command], { env, encoding: 'utf8' }).trim().split('\n')).toEqual(['--extension', extension, '--session', file]);
      env.WMUX_PI_EXTENSION = '';
      expect(execFileSync('/bin/sh', ['-c', command], { env, encoding: 'utf8' }).trim().split('\n')).toEqual(['--session', file]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('quotes environment paths in each shell and retains a basic Pi fallback', () => {
    expect(scopedPiCommand('', 'pwsh')).toContain('"$env:WMUX_PI_EXTENSION"');
    expect(scopedPiCommand('', 'cmd')).toContain('"%WMUX_PI_EXTENSION%"');
    expect(scopedPiCommand('', 'fish')).toContain('exec pi --extension "$WMUX_PI_EXTENSION" "$@"');
    expect(scopedPiCommand('', 'wsl')).toContain('else exec pi "$@"');
  });
});
