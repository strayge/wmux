import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { trustedLocalCwd } from '../../src/main/ssh-detect';
import { rawV1Parse } from '../../src/cli/wmux';
import { reportExplorerCwd, getExplorerRoot, resetExplorerRoots } from '../../src/main/explorer-roots';

const integration = path.resolve('src/shell-integration');
const fish = '/opt/homebrew/bin/fish';

describe.runIf(process.platform !== 'win32')('combined shell prompt reporting', () => {
  it.each(['/bin/bash', ...['/bin/zsh', fish].filter(shell => fs.existsSync(shell))])('uses one literal cwd/state report in %s, including interruption and unsafe names', (shell) => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'wmux-prompt-')));
    try {
      for (const name of ['project with spaces  ', 'project\nnotify surf-test injected', 'project\runsafe']) {
        const cwd = path.join(home, name);
        fs.mkdirSync(cwd);
        const isFish = shell === fish;
        const script = isFish
          ? 'source "$INTEGRATION/wmux-fish-integration.fish"; function __wmux_report; printf "%s\\n" "$argv[1]"; end; __wmux_report_prompt 0; __wmux_report_prompt 130'
          : 'source "$INTEGRATION/wmux-bash-integration.sh"; _wmux_report() { printf "%s\\n" "$1"; }; _wmux_report_git() { :; }; _wmux_precmd; (exit 130); _wmux_precmd';
        const output = execFileSync(shell, ['-c', script], {
          cwd, encoding: 'utf8', timeout: 3000,
          env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, WMUX_SURFACE_ID: 'surf-test', INTEGRATION: integration },
        });
        const reports = output.split('\n').filter((line) => line.startsWith('report_'));
        const suffix = /[\r\n]/.test(cwd) ? '' : ` ${cwd}`;
        expect(reports).toEqual([
          `report_shell_state surf-test seq=1 idle${suffix}`,
          `report_shell_state surf-test seq=2 interrupted${suffix}`,
        ]);
        expect(output).not.toContain('report_pwd');
        expect(output).not.toContain('\nnotify');
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('retains the cached Git Bash Windows cwd spelling', () => {
    const script = String.raw`
      source "$INTEGRATION/wmux-bash-integration.sh"
      _wmux_windows=1
      pwd() { printf 'C:/my project  \n'; }
      _wmux_report() { printf '%s\n' "$1"; }
      _wmux_next_ssh_event_seq; _wmux_report_prompt_state idle
      _wmux_next_ssh_event_seq; _wmux_report_prompt_state interrupted
    `;
    const output = execFileSync('/bin/bash', ['-c', script], {
      encoding: 'utf8', env: { PATH: '/usr/bin:/bin', WMUX_SURFACE_ID: 'surf-test', INTEGRATION: integration },
    });
    expect(output).toBe('report_shell_state surf-test seq=1 idle C:\\my project  \nreport_shell_state surf-test seq=2 interrupted C:\\my project  \n');
  });

  it('keeps literal trailing spaces through the explorer root', () => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'wmux-root-')));
    const cwd = path.join(home, 'project  ');
    fs.mkdirSync(cwd);
    try {
      reportExplorerCwd('surf-test', cwd);
      expect(getExplorerRoot('surf-test')).toEqual({ cwd, realRoot: cwd });
    } finally { resetExplorerRoots(); fs.rmSync(home, { recursive: true, force: true }); }
  });
});

it('keeps literal trailing spaces through raw-v1 and trusted local cwd consumers', () => {
  const line = 'report_shell_state surf-test seq=2 idle /tmp/my project  ';
  expect(rawV1Parse(['raw-v1', line])).toEqual({ line, verb: 'report_shell_state' });
  expect(trustedLocalCwd('/tmp/my project  ', 'darwin')).toBe('/tmp/my project  ');
  expect(trustedLocalCwd('C:\\my project  ', 'win32')).toBe('C:\\my project  ');
});
