import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import { getInstructionsPath, readRenderedInstructions } from '../../src/main/agent-instructions';

describe('shared wmux guidance', () => {
  const native = fs.readFileSync(getInstructionsPath(), 'utf8').replaceAll('\r\n', '\n').trim();
  const installed = readRenderedInstructions()!;

  it('only asserts membership for a launch-bound session', () => {
    expect(native).toContain('This session is running inside wmux.');
    expect(native).not.toMatch(/whoami|WMUX_SURFACE_ID|<!-- wmux:/);
    expect(installed).not.toContain('This session is running inside wmux.');
    expect(installed).toMatch(/only inside wmux.*first relevant action.*WMUX=1.*WMUX_SURFACE_ID.*wmux whoami.*once without flags.*ignore this section/);
    expect(installed).toMatch(/^<!-- wmux:start .*-->[\s\S]*<!-- wmux:end -->\n$/);
  });

  it('shares one compact body, without status chores or installation paths', () => {
    const body = native.slice(native.indexOf('- Respect explicit'));
    expect(body).toContain('wmux browser open <url>');
    expect(body).toContain('wmux help browser');
    expect(body).toContain('wmux browser list');
    expect(body).toContain('wmux markdown <file>');
    expect(body).toContain('pane locks');
    expect(body).toContain('Delegated workers');
    expect(installed).toContain(body);
    for (const note of [native, installed]) {
      expect(note.split(/\s+/).length).toBeLessThan(180);
      expect(note).not.toMatch(/wmux ping|WMUX_CLI_BIN|report-(sub)?agent|reference\.md|SKILL\.md|Claude Code/);
    }
  });
});
