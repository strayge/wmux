import { describe, expect, it, vi } from 'vitest';
import { resolveNativeTarget, type NativeTargetDeps } from '../../src/main/native-target';

function deps(platform: 'darwin' | 'win32' = 'win32'): NativeTargetDeps {
  return {
    platform, env: {}, home: () => 'C:\\Users\\Test', defaultShell: () => platform === 'darwin' ? 'zsh -l' : 'pwsh.exe',
    directory: vi.fn(async () => true), probe: vi.fn(async () => 'Ubuntu\n/home/chosen/project\n'),
  };
}
const signal = () => new AbortController().signal;

describe('provider-neutral captured target resolution', () => {
  it('reports provider-neutral errors and never executes unsupported shell commands', async () => {
    const d = deps();
    for (const shell of ['ssh host', 'cmd /c echo unsafe', 'pwsh -Command wsl', 'wrapper.exe']) {
      await expect(resolveNativeTarget({ host: 'context', shell, cwd: 'C:\\work' }, signal(), d)).rejects.toThrow('Unsupported native agent');
    }
    expect(d.probe).not.toHaveBeenCalled();
  });
  it('retains the Mac literal cwd and does not expand environment or run a login shell', async () => {
    const d = deps('darwin'); const cwd = '/Space é/$HOME/$(unsafe)\\literal ';
    await expect(resolveNativeTarget({ host: 'context', cwd }, signal(), d)).resolves.toEqual({ host: 'darwin', cwd });
    expect(d.directory).toHaveBeenCalledWith(cwd); expect(d.probe).not.toHaveBeenCalled();
  });
  it('pins WSL distro/user and checks the requested cwd inside that identity', async () => {
    const d = deps(); const cwd = '/home/chosen/Space é/$(unsafe) ';
    await expect(resolveNativeTarget({ host: 'context', shell: 'wsl -d Ubuntu -u chosen', cwd }, signal(), d)).resolves.toEqual({ host: 'wsl', distro: 'Ubuntu', user: 'chosen', cwd: '/home/chosen/project' });
    const [args] = vi.mocked(d.probe).mock.calls[0];
    expect(args.slice(0, 4)).toEqual(['--distribution', 'Ubuntu', '--user', 'chosen']);
    expect(args).not.toContain('--cd');
    expect(Buffer.from(args.at(-2)!, 'base64').toString()).toBe(cwd);
    expect(args.join(' ')).not.toContain(cwd);
    expect(args).toContain('wmux-native-target');
  });
  it('never falls back from an explicit conflicting distro, Windows cwd or failed WSL cd', async () => {
    const d = deps();
    await expect(resolveNativeTarget({ host: 'context', shell: 'wsl -d Debian', cwd: '\\\\wsl$\\Ubuntu\\work' }, signal(), d)).rejects.toThrow('Conflicting');
    await expect(resolveNativeTarget({ host: 'context', shell: 'pwsh', cwd: '/work' }, signal(), d)).rejects.toThrow('Windows directory');
    expect(d.probe).not.toHaveBeenCalled();
    d.probe = vi.fn(async () => { throw new Error('cd refused'); });
    await expect(resolveNativeTarget({ host: 'context', shell: 'wsl -d Ubuntu', cwd: '/missing' }, signal(), d)).rejects.toThrow('cd refused');
    expect(d.probe).toHaveBeenCalledOnce();
  });
  it('keeps captured Windows and WSL-mapped Windows paths literal, including variables and spaces', async () => {
    const d = deps(); d.env.PROJECT = 'different';
    const cwd = 'C:\\Space é\\%PROJECT% ';
    await expect(resolveNativeTarget({ host: 'context', shell: 'pwsh', cwd }, signal(), d)).resolves.toEqual({ host: 'windows', cwd });
    expect(d.directory).toHaveBeenLastCalledWith(cwd);
    await resolveNativeTarget({ host: 'context', shell: 'wsl -d Ubuntu', cwd }, signal(), d);
    const [args] = vi.mocked(d.probe).mock.calls[0];
    expect(Buffer.from(args.at(-2)!, 'base64').toString()).toBe(cwd);
    expect(args.at(-1)).toBe('windows');
    for (const empty of ['', '   ']) await expect(resolveNativeTarget({ host: 'context', shell: 'pwsh', cwd: empty }, signal(), d)).rejects.toThrow('Windows directory');
  });
  it('expands only settings-sourced Windows paths and preserves literal workspace paths', async () => {
    const d = deps(); d.env.PROJECT = 'D:\\Space é';
    await expect(resolveNativeTarget({ host: 'context', shell: 'cmd', cwd: ' %PROJECT%\\child ', cwdSource: 'settings' }, signal(), d))
      .resolves.toEqual({ host: 'windows', cwd: 'D:\\Space é\\child' });
    await expect(resolveNativeTarget({ host: 'context', cwd: '%PROJECT%\\child' }, signal(), d)).rejects.toThrow('Windows directory');
    expect(d.directory).toHaveBeenCalledOnce();
  });
  it.each(['bash', 'bash.exe --login -i', 'git-bash -il', 'git-bash.exe --interactive',
    '"C:\\Program Files\\Git\\bin\\bash.exe" --login -i', 'C:/tools/Git/usr/bin/bash.exe -l'])
  ('uses Windows cwd and no WSL or shell probe for benign Git Bash origin %s', async shell => {
    const d = deps(); const cwd = 'D:\\Space é\\%PROJECT% ';
    await expect(resolveNativeTarget({ host: 'context', shell, cwd }, signal(), d)).resolves.toEqual({ host: 'windows', cwd });
    expect(d.directory).toHaveBeenCalledExactlyOnceWith(cwd); expect(d.probe).not.toHaveBeenCalled();
  });
  it.each(['C:\\Windows\\System32\\bash.exe', 'C:\\Windows\\Sysnative\\bash.exe',
    'C:\\Users\\Test\\WindowsApps\\bash.exe', 'C:\\WindowsApps\\Package\\bash.exe',
    'bash -c ssh', 'git-bash --rcfile wrapper', 'bash --init-file wrapper', 'bash -ic wrapper',
    'C:\\tools\\bash.exe', '.\\bash.exe', 'C:\\tools\\bin\\bash.exe',
    '"C:\\Program Files\\Git\\bin\\bash.exe" -c ssh', 'ssh host bash', 'wrapper.exe bash',
    '\\\\server\\Git\\bin\\bash.exe'])
  ('refuses ambiguous, remote, wrapped or executable Git Bash origin %s', async shell => {
    const d = deps();
    await expect(resolveNativeTarget({ host: 'context', shell, cwd: 'C:\\work' }, signal(), d)).rejects.toThrow('Unsupported');
    expect(d.directory).not.toHaveBeenCalled(); expect(d.probe).not.toHaveBeenCalled();
  });
  it('keeps Git Bash aliases portable but refuses aliases resolved to a WSL launcher', async () => {
    const context = { host: 'context' as const, shell: 'bash.exe', cwd: 'C:\\work' };
    for (const resolvedShell of ['C:\\Git\\bin\\bash.exe', 'D:\\PortableGit\\bin\\bash.exe', 'C:\\scoop\\apps\\git\\current\\bin\\bash.exe']) {
      await expect(resolveNativeTarget({ ...context, resolvedShell }, signal(), deps())).resolves.toEqual({ host: 'windows', cwd: context.cwd });
    }
    for (const resolvedShell of ['C:\\Windows\\System32\\bash.exe', 'C:\\Users\\Test\\WindowsApps\\bash.exe']) {
      await expect(resolveNativeTarget({ ...context, resolvedShell }, signal(), deps())).rejects.toThrow('Unsupported');
    }
  });
  it('never translates a Git Bash POSIX cwd into an invented Windows or WSL target', async () => {
    const d = deps();
    for (const cwd of ['/c/work', '/home/test', '\\\\wsl$\\Ubuntu\\work']) {
      await expect(resolveNativeTarget({ host: 'context', shell: 'bash', cwd }, signal(), d)).rejects.toThrow('Windows directory');
    }
    expect(d.directory).not.toHaveBeenCalled(); expect(d.probe).not.toHaveBeenCalled();
  });
  it('rejects a late successful identity after cancellation', async () => {
    const d = deps(); const controller = new AbortController(); let finish!: (value: string) => void;
    d.probe = vi.fn(async () => new Promise(resolve => { finish = resolve; }));
    const pending = resolveNativeTarget({ host: 'context', shell: 'wsl', cwd: '/work' }, controller.signal, d);
    controller.abort(); finish('Ubuntu\n/work\n');
    await expect(pending).rejects.toThrow();
  });
});
