import { describe, expect, it, vi } from 'vitest';
import { resolvePiNativeTarget, type PiNativeTargetDeps } from '../../src/main/pi-native-target';

function fixture() {
  const deps: PiNativeTargetDeps = {
    platform: 'win32', env: { USERPROFILE: 'C:\\Users\\Test', PROJECT: 'D:\\Space é' },
    home: () => 'C:\\Users\\Test', defaultShell: () => 'pwsh.exe',
    directory: vi.fn(async () => true), probe: vi.fn(async () => 'Ubuntu\n/home/test\n'),
  };
  const resolve = (shell?: string, cwd?: string, signal = new AbortController().signal) => resolvePiNativeTarget({ host: 'context', shell, cwd }, signal, deps);
  const probeCall = () => {
    const args = vi.mocked(deps.probe).mock.lastCall![0];
    const command = args[args.indexOf('-c') + 1];
    const script = Buffer.from(/echo ([A-Za-z0-9+/=]+)\|base64 -d/.exec(command)![1], 'base64').toString('utf8');
    return { args, command, script, cwd: Buffer.from(args.at(-2)!, 'base64').toString('utf8'), kind: args.at(-1) };
  };
  const settings = (shell: string, cwd: string) => resolvePiNativeTarget({ host: 'context', shell, cwd, cwdSource: 'settings' }, new AbortController().signal, deps);
  return { deps, resolve, settings, probeCall };
}

describe('native Pi captured target', () => {
  it('pins local macOS zsh/fish cwd literally without probing or expansion', async () => {
    const f = fixture(); f.deps.platform = 'darwin';
    const cwd = '/Users/test/Space é/%PROJECT%/$HOME/$(nope)\\literal ';
    for (const shell of ['/bin/zsh -l', '/opt/homebrew/bin/fish --login --interactive']) {
      expect(await f.resolve(shell, cwd)).toEqual({ host: 'darwin', cwd });
    }
    expect(f.deps.directory).toHaveBeenCalledWith(cwd);
    expect(f.deps.probe).not.toHaveBeenCalled();
  });
  it('refuses remote, WSL, executable shell commands and absent macOS cwd', async () => {
    const f = fixture(); f.deps.platform = 'darwin';
    for (const shell of ['ssh host', 'wsl -d Ubuntu', 'pwsh', 'zsh -c pwd', 'fish --command pwd']) {
      await expect(f.resolve(shell, '/tmp')).rejects.toThrow('Unsupported');
    }
    for (const cwd of [undefined, '', '~', 'relative', 'C:\\work', '//wsl$/Ubuntu/tmp']) {
      await expect(f.resolve('zsh', cwd)).rejects.toThrow('cwd');
    }
    f.deps.directory = vi.fn(async () => false);
    await expect(f.resolve('fish', '/missing')).rejects.toThrow('does not exist');
    expect(f.deps.probe).not.toHaveBeenCalled();
  });
  it('uses the Windows home only for an absent cwd and expands human paths', async () => {
    const f = fixture();
    expect(await f.resolve()).toEqual({ host: 'windows', cwd: 'C:\\Users\\Test' });
    expect(await f.settings('powershell -NoLogo -NoProfile', '%PROJECT%\\child\\..')).toEqual({ host: 'windows', cwd: 'D:\\Space é' });
    expect(await f.settings('cmd.exe /d', '~\\dev')).toEqual({ host: 'windows', cwd: 'C:\\Users\\Test\\dev' });
    f.deps.directory = vi.fn(async () => false);
    await expect(f.resolve('pwsh', 'C:\\missing')).rejects.toThrow('does not exist');
    expect(f.deps.directory).toHaveBeenCalledOnce();
    expect(f.deps.probe).not.toHaveBeenCalled();
  });
  it.each(['/home/test', '\\\\wsl$\\Ubuntu\\home\\test', 'relative', '%UNKNOWN%\\x'])(
    'does not redirect a Windows directory %s', async cwd => {
      await expect(fixture().resolve('pwsh', cwd)).rejects.toThrow();
    });
  it.each(['ssh host', 'cmd /c wsl', 'pwsh -Command wsl', 'wrapper.exe', 'wsl --exec ssh host', 'wsl -d Ubuntu -d Debian', 'wsl -u -root'])(
    'rejects unsupported or contradictory shell %s', async shell => {
      const f = fixture(); await expect(f.resolve(shell)).rejects.toThrow(); expect(f.deps.probe).not.toHaveBeenCalled();
    });
  it('pins the default WSL identity without inventing a user', async () => {
    const f = fixture();
    expect(await f.resolve('C:\\Windows\\System32\\wsl.exe')).toEqual({ host: 'wsl', distro: 'Ubuntu', cwd: '/home/test' });
    expect(f.probeCall().args.slice(0, 2)).toEqual(['--exec', '/bin/sh']);
    expect(f.probeCall().cwd).toBe('~');
    expect(f.probeCall().kind).toBe('linux');
  });
  it('passes selected distro, explicit user and hostile Unicode Windows cwd as argv data', async () => {
    const f = fixture(); const cwd = 'D:\\Space é\\$(touch nope); "x"';
    expect(await f.resolve('wsl --distribution Ubuntu --user root', cwd)).toEqual({ host: 'wsl', distro: 'Ubuntu', cwd: '/home/test', user: 'root' });
    const call = f.probeCall();
    expect(call.args.slice(0, 4)).toEqual(['--distribution', 'Ubuntu', '--user', 'root']);
    expect(call.cwd).toBe(cwd); expect(call.kind).toBe('windows');
    expect(call.command).not.toContain(cwd); expect(call.script).not.toContain(cwd);
    expect(call.command).not.toContain('eval'); expect(call.script).not.toContain('eval');
    expect(call.args.at(-2)).toMatch(/^[A-Za-z0-9+/=]+$/);
  });
  it('leaves Linux home and host path translation to the probe', async () => {
    const f = fixture();
    for (const cwd of ['~', '~/Space é ', 'C:\\Space é', '/srv/project ', '/srv/%PROJECT%']) {
      await f.resolve('wsl -d Ubuntu', cwd);
      expect(f.probeCall().cwd).toBe(cwd);
      expect(f.probeCall().kind).toBe(cwd.startsWith('C:') ? 'windows' : 'linux');
    }
    const script = f.probeCall().script;
    expect(script).toContain('requested=$(wslpath -a -u "$requested")');
    expect(script).toContain("'~') requested=$HOME");
    expect(script).toContain("'~/'*) requested=$HOME/${requested#??}");
    expect(script).not.toContain('/mnt/');
  });
  it('uses UNC distro and path, but never overrides a conflicting selection', async () => {
    const f = fixture();
    expect(await f.resolve('wsl', '\\\\wsl.localhost\\Ubuntu\\home\\Space é')).toEqual({ host: 'wsl', distro: 'Ubuntu', cwd: '/home/test' });
    expect(f.probeCall().args.slice(0, 2)).toEqual(['--distribution', 'Ubuntu']);
    expect(f.probeCall().cwd).toBe('/home/Space é');
    expect(f.probeCall().kind).toBe('linux');
    await expect(f.resolve('wsl -d Debian', '//wsl$/Ubuntu/home')).rejects.toThrow('Conflicting');
  });
  it('rejects supplied empty or unusable WSL directories, including empty variable expansion, before probing', async () => {
    const f = fixture(); f.deps.env.PROJECT = '';
    for (const cwd of ['%PROJECT%', '', '   ', '%UNKNOWN%']) {
      await expect(f.resolve('wsl', cwd)).rejects.toThrow('Invalid WSL directory');
    }
    expect(f.deps.probe).not.toHaveBeenCalled();
    await expect(f.resolve('wsl', undefined)).resolves.toMatchObject({ host: 'wsl' });
    expect(f.probeCall().cwd).toBe('~');
    await f.resolve('wsl', '~'); expect(f.probeCall().cwd).toBe('~');
  });
  it.each(['\\\\wsl.localhost\\Ubuntu\\tmp\\project', '//wsl$/Ubuntu/tmp/project'])(
    'keeps the direct UNC directory %s distinct from its trailing-space sibling', async unc => {
      const f = fixture();
      f.deps.probe = vi.fn(async args => `Ubuntu\n${Buffer.from(args.at(-2)!, 'base64').toString('utf8')}\n`);
      expect(await f.resolve('wsl', unc)).toEqual({ host: 'wsl', distro: 'Ubuntu', cwd: '/tmp/project' });
      expect(await f.resolve('wsl', unc + ' ')).toEqual({ host: 'wsl', distro: 'Ubuntu', cwd: '/tmp/project ' });
      expect(f.probeCall().cwd).toBe('/tmp/project ');
    });
  it('classifies expanded Windows variables as UNC before choosing a distro', async () => {
    const f = fixture(); f.deps.env.PROJECT = '\\\\wsl$\\Ubuntu\\home\\Space é ';
    await f.settings('wsl', '%PROJECT%');
    expect(f.probeCall().args.slice(0, 2)).toEqual(['--distribution', 'Ubuntu']);
    expect(f.probeCall().cwd).toBe('/home/Space é ');
    await f.settings('wsl -d Ubuntu', '%PROJECT%');
    f.deps.env.DISTRO = 'Ubuntu';
    await f.settings('wsl', '//wsl$/%DISTRO%/home/Space é');
    expect(f.probeCall().args.slice(0, 2)).toEqual(['--distribution', 'Ubuntu']);
    expect(f.probeCall().cwd).toBe('/home/Space é');
    const calls = vi.mocked(f.deps.probe).mock.calls.length;
    await expect(f.settings('wsl -d Debian', '%PROJECT%')).rejects.toThrow('Conflicting');
    expect(f.deps.probe).toHaveBeenCalledTimes(calls);
  });
  it('requires a checked final directory change and propagates probe failure instead of fallback output', async () => {
    const f = fixture();
    f.deps.probe = vi.fn(async () => { throw Object.assign(new Error('cd: missing directory'), { stdout: 'Ubuntu\n/\n' }); });
    await expect(f.resolve('wsl -d Ubuntu', '/missing')).rejects.toThrow('missing directory');
    const call = f.probeCall();
    expect(call.args).not.toContain('--cd'); expect(call.cwd).toBe('/missing');
    expect(call.script).toMatch(/^set -eu\n/);
    expect(call.script).toContain('cd -- "$requested"\nprintf');
    expect(call.script).toContain('pwd -P');
  });
  it.each(['\n/home/test\n', 'Ubuntu\nrelative\n', 'Debian\n/home/test\n', 'Ubuntu\n/home/test\nnoise\n'])(
    'rejects invalid probe identity %j', async output => {
      const f = fixture(); f.deps.probe = vi.fn(async () => output);
      await expect(f.resolve('wsl -d Ubuntu')).rejects.toThrow('identity');
    });
  it('passes bounded cancellation to a probe and rejects even its late success', async () => {
    const f = fixture(); const controller = new AbortController(); let finish!: (value: string) => void;
    f.deps.probe = vi.fn((_args, signal) => {
      expect(signal.aborted).toBe(false);
      return new Promise<string>(resolve => { finish = resolve; });
    });
    const pending = f.resolve('wsl', undefined, controller.signal);
    controller.abort(); expect(vi.mocked(f.deps.probe).mock.lastCall![1].aborted).toBe(true);
    finish('Ubuntu\n/home/test\n'); await expect(pending).rejects.toThrow();
  });
});
