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
  it('rejects a late successful identity after cancellation', async () => {
    const d = deps(); const controller = new AbortController(); let finish!: (value: string) => void;
    d.probe = vi.fn(async () => new Promise(resolve => { finish = resolve; }));
    const pending = resolveNativeTarget({ host: 'context', shell: 'wsl', cwd: '/work' }, controller.signal, d);
    controller.abort(); finish('Ubuntu\n/work\n');
    await expect(pending).rejects.toThrow();
  });
});
