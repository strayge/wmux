import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { defaultWslBoundary, wslSettingsWriteArgs, WSL_SETTINGS_WRITE_SCRIPT } from '../../src/main/wsl-claude-hooks';
import { system32 } from '../../src/main/system32';

const distro = process.env.WMUX_TEST_WSL_DISTRO;
const hasLinux = process.platform === 'linux' || (process.platform === 'win32' && !!distro);

function command(args: string[], root = false): { exe: string; args: string[] } {
  return process.platform === 'win32'
    ? { exe: system32('wsl.exe'), args: ['-d', distro!, '--cd', '/', ...(root ? ['--user', 'root'] : []), '--exec', ...args] }
    : { exe: args[0], args: args.slice(1) };
}
function start(args: string[], input?: string, root = false): { child: ChildProcess; done: Promise<string> } {
  const cmd = command(args, root);
  let child!: ChildProcess;
  const done = new Promise<string>((resolve, reject) => {
    child = execFile(cmd.exe, cmd.args, { timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout.trim());
    });
    child.stdin!.on('error', () => {});
    if (input !== undefined) child.stdin!.end(input);
  });
  return { child, done };
}
function run(args: string[], input = '', root = false): Promise<string> { return start(args, input, root).done; }
const shell = (source: string, ...args: string[]) => run(['/bin/sh', '-c', source, 'fixture', ...args]);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

// Opt in on Windows; the fixture never starts a stopped distro or uses an agent home.
describe.skipIf(!hasLinux)('distro-local settings writer on a disposable Linux filesystem', () => {
  let dir: string;
  let file: string;
  let localDir: string;
  let localFile: string;
  let uid: string;
  let group: string;
  const contents = '{"model":"mine","note":"$HOME; `touch bad`; café"}\n';
  const next = '{"model":"next","private":"a secret, not an argv"}\n';

  beforeAll(async () => {
    if (process.platform === 'win32') {
      const output = execFileSync(system32('wsl.exe'), ['--list', '--running', '--quiet']);
      const names = output.toString(output.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim());
      if (!names.includes(distro!)) throw new Error('Fixture distro must already be running');
    }
    uid = await run(['/usr/bin/id', '-u']);
    const groups = (await run(['/usr/bin/id', '-G'])).split(' ');
    group = groups[1] ?? groups[0];
  });
  beforeEach(async () => {
    dir = await run(['/usr/bin/mktemp', '-d', '/tmp/wmux-settings-writer.XXXXXXXXXX']);
    file = `${dir}/.claude/settings.json`;
    localDir = process.platform === 'win32' ? `\\\\wsl.localhost\\${distro}${dir.replaceAll('/', '\\')}` : dir;
    localFile = `${localDir}/.claude/settings.json`;
    await run(['/bin/mkdir', `${dir}/.claude`]);
    await run(['/bin/sh', '-c', 'cat > "$1"; chgrp "$2" "$1"; chmod 2640 "$1"', 'fixture', file, group], contents);
  });
  afterEach(async () => {
    if (dir?.startsWith('/tmp/wmux-settings-writer.')) await run(['/bin/rm', '-rf', '--', dir]);
  });

  function write(before: string | null, text = next): Promise<void | string> {
    return process.platform === 'win32'
      ? defaultWslBoundary.writeSettings(distro!, localFile.replaceAll('/', '\\'), before, text)
      : run(['/bin/sh', '-c', WSL_SETTINGS_WRITE_SCRIPT, 'wmux-settings', file, before === null ? 'absent' : hash(before), hash(text)], text);
  }
  function staged(before: string | null) {
    const writer = start(['/bin/sh', '-c', WSL_SETTINGS_WRITE_SCRIPT, 'wmux-settings', file, before === null ? 'absent' : hash(before), hash(next)]);
    // Attach the rejection handler before deliberately causing a failed write.
    const result = writer.done.then(() => null, (error: Error) => error);
    return { ...writer, result };
  }
  const metadata = () => run(['/usr/bin/stat', '-c', '%u:%g:%a', '--', file]);
  const temps = () => fs.readdirSync(`${localDir}/.claude`).filter(name => name.startsWith('.wmux-settings.'));

  it('preserves numeric owner, group and all mode bits while replacing contents', async () => {
    const before = await metadata();
    await write(contents);
    expect(await metadata()).toBe(before);
    expect(before).toBe(`${uid}:${group}:2640`);
    expect(fs.readFileSync(localFile, 'utf8')).toBe(next);
    expect(temps()).toEqual([]);
    await write(next, contents);
    expect(await metadata()).toBe(before);
    expect(fs.readFileSync(localFile, 'utf8')).toBe(contents);
  });
  it('creates new settings privately in an existing directory and leaves no temporary file', async () => {
    await run(['/bin/rm', '--', file]);
    await write(null);
    expect((await metadata()).split(':')[2]).toBe('600');
    expect(fs.readFileSync(localFile, 'utf8')).toBe(next);
    expect(temps()).toEqual([]);
  });
  it('refuses contents changed since review and does not create missing homes', async () => {
    await expect(write('older contents')).rejects.toThrow('changed since review');
    expect(fs.readFileSync(localFile, 'utf8')).toBe(contents);
    await run(['/bin/rm', '-rf', '--', `${dir}/.claude`]);
    await expect(write(null)).rejects.toThrow('missing settings directory');
    expect(fs.existsSync(`${localDir}/.claude`)).toBe(false);
  });
  it.each(['symlink', 'hardlink', 'fifo', 'directory', 'parent symlink'])('refuses %s paths without replacing them', async kind => {
    if (kind === 'parent symlink') {
      await shell('mv "$1/.claude" "$1/real"; ln -s "$1/real" "$1/.claude"', dir);
    } else {
      await run(['/bin/rm', '--', file]);
      await run(['/bin/sh', '-c', 'cat > "$1/other"', 'fixture', dir], contents);
      if (kind === 'symlink') await run(['/bin/ln', '-s', `${dir}/other`, file]);
      if (kind === 'hardlink') await run(['/bin/ln', `${dir}/other`, file]);
      if (kind === 'fifo') await run(['/usr/bin/mkfifo', file]);
      if (kind === 'directory') await run(['/bin/mkdir', file]);
    }
    await expect(write(contents)).rejects.toThrow(/Linked|linked|regular/);
    const directory = kind === 'parent symlink' ? `${localDir}/real` : `${localDir}/.claude`;
    expect(fs.readdirSync(directory).filter(name => name.startsWith('.wmux-settings.'))).toEqual([]);
  });
  it('does not overwrite an edit made while the replacement is being staged', async () => {
    const writer = staged(contents);
    try {
      await vi.waitFor(() => expect(temps()).toHaveLength(1));
      fs.writeFileSync(localFile, 'concurrent edit');
      writer.child.stdin!.end(next);
      expect((await writer.result)?.message).toContain('changed during write');
      expect(fs.readFileSync(localFile, 'utf8')).toBe('concurrent edit');
      expect(temps()).toEqual([]);
    } finally { writer.child.kill(); }
  });
  it('does not overwrite a concurrent permissions change even when contents still match', async () => {
    const writer = staged(contents);
    try {
      await vi.waitFor(() => expect(temps()).toHaveLength(1));
      await run(['/bin/chmod', '600', '--', file]);
      writer.child.stdin!.end(next);
      expect((await writer.result)?.message).toContain('changed during write');
      expect(fs.readFileSync(localFile, 'utf8')).toBe(contents);
      expect((await metadata()).split(':')[2]).toBe('600');
      expect(temps()).toEqual([]);
    } finally { writer.child.kill(); }
  });
  it('does not overwrite a concurrent create when settings were absent', async () => {
    await run(['/bin/rm', '--', file]);
    const writer = staged(null);
    try {
      await vi.waitFor(() => expect(temps()).toHaveLength(1));
      fs.writeFileSync(localFile, 'concurrent create');
      writer.child.stdin!.end(next);
      expect(await writer.result).toBeInstanceOf(Error);
      expect(fs.readFileSync(localFile, 'utf8')).toBe('concurrent create');
      expect(temps()).toEqual([]);
    } finally { writer.child.kill(); }
  });
  it('refuses a truncated stdin payload without replacing settings', async () => {
    await expect(run(['/bin/sh', '-c', WSL_SETTINGS_WRITE_SCRIPT, 'wmux-settings', file, hash(contents), hash(next)], 'partial')).rejects.toThrow('Incomplete');
    expect(fs.readFileSync(localFile, 'utf8')).toBe(contents);
    expect(temps()).toEqual([]);
  });
  it.skipIf(process.platform !== 'win32')('refuses replacement when the current user cannot preserve the owner', async () => {
    if (uid === '0') return;
    // Root changes ownership of this disposable fixture only; production never elevates.
    await run(['/bin/chown', '0:0', '--', file], '', true);
    await run(['/bin/chmod', '644', '--', file], '', true);
    await expect(write(contents)).rejects.toThrow(/Operation not permitted/);
    expect(await metadata()).toBe('0:0:644');
    expect(fs.readFileSync(localFile, 'utf8')).toBe(contents);
    expect(temps()).toEqual([]);
  });
});

describe('WSL settings writer transport', () => {
  it('passes the confirmed target and content hashes as data, never JSON as shell source or argv', () => {
    const before = '{"secret":"old"}';
    const text = '{"secret":"new"}';
    const args = wslSettingsWriteArgs('Ubuntu', '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\settings.json', before, text);
    expect(args).toEqual(['-d', 'Ubuntu', '--cd', '/', '--exec', '/bin/sh', '-c', WSL_SETTINGS_WRITE_SCRIPT, 'wmux-settings', '/home/me/.claude/settings.json', hash(before), hash(text)]);
    expect(args.join(' ')).not.toContain('secret');
    expect(wslSettingsWriteArgs('Ubuntu', '\\\\wsl$\\Ubuntu\\home\\me\\.claude\\settings.json', null, text).at(-2)).toBe('absent');
  });
  it('rejects another distro, Windows destinations and unexpected settings filenames', () => {
    for (const file of ['C:\\Users\\me\\.claude\\settings.json', '\\\\wsl$\\Debian\\home\\me\\.claude\\settings.json', '\\\\wsl$\\Ubuntu\\home\\me\\other.json']) {
      expect(() => wslSettingsWriteArgs('Ubuntu', file, null, '{}')).toThrow();
    }
  });
});
