import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const INDEX = readFileSync(join(__dirname, '../../src/main/index.ts'), 'utf8');
function willQuit(): string {
  const start = INDEX.indexOf("app.on('will-quit'");
  expect(start).toBeGreaterThan(-1);
  return INDEX.slice(start, INDEX.indexOf("app.on('window-all-closed'", start));
}

describe('app quit wiring', () => {
  it('defers quit for owned browser drivers rather than firing cleanup into process exit', () => {
    const body = willQuit();
    expect(body).toContain('event.preventDefault()');
    expect(body).toContain('const agentBrowserPending = browserDriversPending();');
    expect(body).toContain('...(agentBrowserPending ? [stopBrowserDrivers()] : [])');
  });

  it('does not restart or shorten an already-deferred shutdown', () => {
    const body = willQuit();
    expect(body).toContain('alreadyDeferred: quitDeferred');
    expect(body).toContain('if (!plan.hardExit) return;');
    expect(INDEX).toContain('let quitDeferred = false;');
  });

  it('kills PTYs before deferring so native exit callbacks can drain', () => {
    const body = willQuit();
    const kill = body.indexOf('ptyManager.killAll()');
    expect(kill).toBeGreaterThan(-1);
    expect(kill).toBeLessThan(body.indexOf('event.preventDefault()'));
  });

  it('finishes all native agents and conditional browser cleanup on either outcome', () => {
    const body = willQuit();
    expect(body).toContain('const nativeShutdown = nativeHosts.map(host => host.stopAll().then(() => host.forceAll()))');
    expect(body).toMatch(/Promise\.allSettled\(\[\s*\.\.\.nativeShutdown,\s*\.\.\.\(agentBrowserPending \? \[stopBrowserDrivers\(\)\] : \[\]\),?\s*\]\)\.then\(finish, finish\)/);
  });

  it('bounds native and overall teardown even when a cleanup promise never returns', () => {
    const body = willQuit();
    expect(body).toMatch(/const forceNative = setTimeout\(\(\) => \{ for \(const host of nativeHosts\) void host\.forceAll\(\); \}, [^;\n]+\);/);
    expect(body).toMatch(/const forceQuit = setTimeout\(leave, [^;\n]+\);/);
    expect(body).toContain('clearTimeout(forceNative)');
    expect(body).toContain('clearTimeout(forceQuit)');
  });

  it('does not defer an idle process when neither PTYs nor native agents need draining', () => {
    const body = willQuit();
    expect(body).toContain('const nativePending = nativeHosts.some(host => host.pendingCount > 0)');
    expect(body).toContain('planQuit({ ptysAtQuit, agentBrowserPending, nativePending, alreadyDeferred: quitDeferred })');
    expect(body).toContain('if (!plan.defer) return;');
  });

  it('drains callbacks before hard exit rather than unwinding into native teardown', () => {
    const body = willQuit();
    expect(body).toMatch(/setTimeout\(leave, plan\.drainMs\)/);
    expect(body).toContain('app.exit(0)');
    const code = body.split('\n').filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*')).join('\n');
    expect(code).not.toContain('app.quit()');
  });

  it('does not scan or close unrelated native CLI sessions during startup or quit', () => {
    expect(INDEX).not.toContain('reconcileOrphanSessions');
    expect(INDEX).not.toContain('agentBrowserTeardownDeps');
    expect(INDEX).not.toContain('agentBrowserNeedsTeardown');
  });
});
