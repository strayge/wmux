// ─── Per-instance identity (WMUX_INSTANCE) ───────────────────────────────────
// The pipe and the APPDATA dir were already suffixed so a dev build can run
// beside an installed one. The AppUserModelId was not, and that gap was not
// cosmetic: Windows maps an AUMID to exactly one executable, so a dev build
// sharing `com.wmux.app` repoints it at its own electron.exe and the INSTALLED
// app's taskbar button starts reading "Electron" with the dev binary's icon —
// and the user's pinned button, which is keyed on that id, is orphaned. These
// pin all three identities together so they cannot drift apart again.

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getPipePath, getAppDataDir, getLocalAppDataDir, getAppUserModelId, getPipeTokenPath, ensurePipeToken } from '../../src/shared/instance';

const original = process.env.WMUX_INSTANCE;
const originalHome = process.env.HOME;
const originalPipeToken = process.env.WMUX_PIPE_TOKEN;
const tempHomes: string[] = [];
afterEach(() => {
  if (original === undefined) delete process.env.WMUX_INSTANCE;
  else process.env.WMUX_INSTANCE = original;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalPipeToken === undefined) delete process.env.WMUX_PIPE_TOKEN;
  else process.env.WMUX_PIPE_TOKEN = originalPipeToken;
  while (tempHomes.length > 0) fs.rmSync(tempHomes.pop()!, { recursive: true, force: true });
});

describe('getAppUserModelId', () => {
  it('is the bare production id when no instance is set', () => {
    delete process.env.WMUX_INSTANCE;
    expect(getAppUserModelId()).toBe('com.wmux.app');
  });

  it('must equal electron-builder appId in the default case', () => {
    // The installer registers shortcuts under electron-builder's `appId`. If
    // these ever diverge, every pinned button breaks for ordinary users — the
    // exact failure this module is meant to prevent, aimed at the wrong people.
    delete process.env.WMUX_INSTANCE;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const builder = require('../../electron-builder.json');
    expect(getAppUserModelId()).toBe(builder.appId);
  });

  it('suffixes for a named instance, so a dev build cannot seize the install', () => {
    process.env.WMUX_INSTANCE = 'dev';
    expect(getAppUserModelId()).toBe('com.wmux.app-dev');
    expect(getAppUserModelId()).not.toBe('com.wmux.app');
  });

  it('suffixes in lockstep with the pipe and the APPDATA dir', () => {
    process.env.WMUX_INSTANCE = 'dev';
    expect(getPipePath(process.env, 'win32')).toContain('-dev');
    expect(getAppDataDir(process.env, 'win32')).toContain('-dev');
    expect(getAppUserModelId()).toContain('-dev');
  });

  it('ignores whitespace-only values like the other identities do', () => {
    process.env.WMUX_INSTANCE = '   ';
    expect(getAppUserModelId()).toBe('com.wmux.app');
    expect(getPipePath(process.env, 'win32')).toBe('\\\\.\\pipe\\wmux');
  });
});

describe('macOS instance identity', () => {
  it('uses fork-specific Application Support directories', () => {
    expect(getAppDataDir({}, 'darwin', '/Users/test')).toBe('/Users/test/Library/Application Support/wmux-macos');
    expect(getLocalAppDataDir({}, 'darwin', '/Users/test')).toBe('/Users/test/Library/Application Support/wmux-macos-local');
  });

  it('bounds named instances with the same stable key for data and sockets', () => {
    const env = { WMUX_INSTANCE: 'a very long instance name / with unsafe path parts'.repeat(10) };
    const dataDir = getAppDataDir(env, 'darwin', '/Users/test');
    const socket = getPipePath(env, 'darwin', 501);
    expect(dataDir).toMatch(/wmux-macos-[a-f0-9]{16}$/);
    expect(socket).toMatch(/^\/tmp\/wmux-macos-501\/wmux-[a-f0-9]{16}\.sock$/);
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(103);
  });

  it('never lets an inherited client endpoint change the server bind path', () => {
    expect(getPipePath({ WMUX_PIPE: '/tmp/custom.sock' }, 'darwin', 501)).toBe('/tmp/wmux-macos-501/wmux.sock');
    expect(getPipePath({ WMUX_PIPE: '\\\\.\\pipe\\custom' }, 'win32')).toBe('\\\\.\\pipe\\wmux');
  });

  it.skipIf(process.platform !== 'darwin')('keeps the Application Support directory private and the token owner-only', () => {
    const home = fs.mkdtempSync('/tmp/wmux-instance-home-');
    tempHomes.push(home);
    process.env.HOME = home;
    process.env.WMUX_INSTANCE = `mode-test-${process.pid}`;
    process.env.WMUX_PIPE_TOKEN = 'inherited-token';

    const token = ensurePipeToken();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(token).not.toBe('inherited-token');
    expect(process.env.WMUX_PIPE_TOKEN).toBe(token);
    expect(fs.statSync(path.dirname(getPipeTokenPath())).mode & 0o777).toBe(0o700);
    expect(fs.statSync(getPipeTokenPath()).mode & 0o777).toBe(0o600);
  });
});
