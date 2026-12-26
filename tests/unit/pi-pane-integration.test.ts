import { describe, expect, it } from 'vitest';
import { applyPiPaneEnv, piPaneExtensionPath } from '../../src/main/pi-pane-integration';
import { launchedAgent, mergeResume, quoteOmpArg, resolvePiLaunchers } from '../../src/shared/agent-launcher';
import { legacyPiCommand } from './helpers/legacy-pi-command';

describe('terminal Pi environment', () => {
  it.each(['zsh', 'wsl', 'powershell', 'cmd'])('keeps only the image capability for %s without changing PATH', shell => {
    const env: Record<string, string> = {
      PATH: '/user/bin', WMUX_PI_EXTENSION: '/old', WMUX_PI_STATUS: '1',
      WMUX_PI_INSTRUCTIONS: '1', WMUX_PI_REFERENCE: '/old-reference',
      wmux_pi_owner: 'old-owner', wmux_native_pi: 'native-owner', wmux_pi_image_protocol: 'sixel',
      WSLENV: 'LANG/u:WMUX_PI_EXTENSION/up:wmux_pi_status/u:WMUX_PI_INSTRUCTIONS/u:WMUX_PI_REFERENCE/up:WMUX_PI_OWNER/u:WMUX_NATIVE_PI/u:WMUX_PI_IMAGE_PROTOCOL/u',
    };
    applyPiPaneEnv(env, shell);
    expect(env).toEqual({ PATH: '/user/bin', WMUX_PI_IMAGE_PROTOCOL: 'kitty',
      WSLENV: shell === 'wsl' ? 'LANG/u:WMUX_PI_IMAGE_PROTOCOL/u' : 'LANG/u' });
    applyPiPaneEnv(env, shell);
    expect(env.WSLENV).toBe(shell === 'wsl' ? 'LANG/u:WMUX_PI_IMAGE_PROTOCOL/u' : 'LANG/u');
  });

  it('handles a differently cased WSLENV and preserves unrelated entries', () => {
    const env = { wslenv: 'CUSTOM/up:wmux_native_pi/u:wmux_pi_owner/up' };
    applyPiPaneEnv(env, 'wsl');
    expect(env.wslenv).toBe('CUSTOM/up:WMUX_PI_IMAGE_PROTOCOL/u');
  });

  it('retains the extension resource path for native launches', () => {
    expect(piPaneExtensionPath()).toMatch(/pi-extension[/\\]wmux\.js$/);
  });
});

describe('retired generated Terminal Pi launches', () => {
  const windowsFile = "C:\\sessions\\it's ‘mine’ $HOME`&()!.jsonl";
  const posixFile = "/home/me/it's ‘mine’ $HOME`&()!.jsonl";

  it.each(['pwsh', 'cmd', 'sh'])('migrates the exact bare %s template across shell families', source => {
    const base = ['echo setup', legacyPiCommand('', source)];
    for (const target of ['pwsh', 'cmd', 'wsl', 'zsh', 'fish']) {
      expect(resolvePiLaunchers(base, target)).toEqual(['echo setup', 'pi']);
    }
    expect(launchedAgent(base[1])).toBe('pi');
    expect(base[1]).toBe(legacyPiCommand('', source));
  });

  it.each([
    ['pwsh', 'cmd', 'win32', 'C:\\sessions\\safe file.jsonl'],
    ['cmd', 'pwsh', 'win32', 'C:\\sessions\\safe file.jsonl'],
    ['pwsh', 'bash.exe', 'win32', windowsFile],
    ['sh', 'pwsh', 'win32', windowsFile],
    ['pwsh', 'wsl.exe', 'win32', posixFile],
    ['cmd', 'fish', 'darwin', '/home/me/safe file.jsonl'],
    ['sh', 'zsh', 'darwin', posixFile],
    ['pwsh', 'fish', 'linux', posixFile],
  ])('decodes %s session quoting and requotes for %s on %s', (source, target, platform, file) => {
    const sourceArg = quoteOmpArg(file, source)!;
    const command = legacyPiCommand(`--session ${sourceArg}`, source);
    expect(launchedAgent(command)).toBe('pi');
    expect(resolvePiLaunchers([command], target, platform)).toEqual([`pi --session ${quoteOmpArg(file, target)}`]);
    expect(mergeResume([command], 'pi', file, target, platform)).toEqual([`pi --session ${quoteOmpArg(file, target)}`]);
    expect(mergeResume([command], 'claude', 'abcdef1234', target, platform)).toBeNull();
  });

  it.each(['C:\\sessions\\%USERPROFILE%.jsonl', 'C:\\sessions\\!USERPROFILE!.jsonl'])('suppresses an unsafe cmd session rather than changing the file: %s', file => {
    expect(resolvePiLaunchers(['echo setup', legacyPiCommand(`--session ${quoteOmpArg(file, 'pwsh')}`, 'pwsh')], 'cmd')).toBeNull();
    expect(mergeResume(undefined, 'pi', file, 'cmd')).toBeNull();
  });

  it('also recognizes an old cmd-generated delayed-expansion path before refusing it', () => {
    const command = legacyPiCommand('--session "C:\\sessions\\!VAR!.jsonl"', 'cmd');
    expect(resolvePiLaunchers([command], 'cmd')).toBeNull();
    expect(resolvePiLaunchers([command], 'pwsh')).toEqual(["pi --session 'C:\\sessions\\!VAR!.jsonl'"]);
  });

  it.each([
    [legacyPiCommand("--session '/home/me/session.jsonl'", 'sh'), 'cmd', 'win32'],
    [legacyPiCommand('--session "C:\\sessions\\file.jsonl"', 'cmd'), 'wsl', 'win32'],
    [legacyPiCommand('--session "C:\\sessions\\file.jsonl"', 'cmd'), 'zsh', 'darwin'],
  ])('does not silently reinterpret a saved file on another host', (command, shell, platform) => {
    expect(resolvePiLaunchers([command], shell, platform)).toBeNull();
  });

  it('leaves custom or edited scripts byte-for-byte unchanged', () => {
    const bare = legacyPiCommand('', 'pwsh');
    const commands = [
      ` ${bare}`, `${bare}; echo custom`, bare.replace('pi --extension', 'pi --model custom --extension'),
      legacyPiCommand("--session '/tmp/saved.jsonl'; echo custom", 'sh'),
      legacyPiCommand("--session '/tmp/saved.jsonl' --model custom", 'sh'),
      legacyPiCommand('--session $HOME/saved.jsonl', 'pwsh'),
      legacyPiCommand("--session 'C:\\saved.jsonl'", 'pwsh').replace("else { pi --session 'C:\\saved.jsonl'", "else { pi --session 'C:\\different.jsonl'"),
      'pi --extension /personal/ext.js', 'sh -c "pi --model custom"',
    ];
    expect(resolvePiLaunchers(commands, 'cmd')).toEqual(commands);
  });

  it('resumes with ordinary pi and preserves personal extension flags and opt-outs', () => {
    const file = '/home/me/session.jsonl';
    expect(mergeResume(undefined, 'pi', file, 'zsh', 'darwin')).toEqual([`pi --session '${file}'`]);
    expect(mergeResume(['pi --extension /personal/ext.js'], 'pi', file, 'zsh', 'darwin')).toEqual([`pi --extension /personal/ext.js --session '${file}'`]);
    expect(mergeResume(['pi --no-extensions'], 'pi', file, 'zsh', 'darwin')).toEqual([`pi --no-extensions --session '${file}'`]);
    expect(mergeResume(['pi --no-session'], 'pi', file, 'zsh', 'darwin')).toBeNull();
  });
});
