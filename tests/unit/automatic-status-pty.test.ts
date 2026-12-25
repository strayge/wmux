import { afterEach, describe, expect, it, vi } from 'vitest';
import * as nodePty from 'node-pty';
import { EventEmitter } from 'events';
import { PtyManager } from '../../src/main/pty-manager';
import type { SurfaceId } from '../../src/shared/types';
import { AUTOMATIC_STATUS_REPLY } from '../../src/main/automatic-status';

const preference = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../src/main/agent-preferences', () => ({
  automaticStatusEnabled: () => preference.enabled,
  agentPreferences: () => ({ automaticStatus: preference.enabled, claudeStatus: false }),
}));
const osc = (body: string) => `\x1b]7501;${body}\x1b\\`;
function fakePty() {
  const emitter = new EventEmitter();
  const write = vi.fn();
  return Object.assign(emitter, {
    pid: 0, write, kill: vi.fn(), resume: vi.fn(),
    onData: (callback: (data: string) => void) => emitter.on('data', callback),
    onExit: (callback: (data: { exitCode: number }) => void) => emitter.on('exit', callback),
  });
}
const options = { shell: '/bin/sh', cwd: '/private/tmp', env: { HOME: process.env.HOME!, PATH: '/usr/bin:/bin' } };
afterEach(() => { vi.restoreAllMocks(); preference.enabled = true; });

describe('live PTY automatic status integration', () => {
  it('negotiates before DA1 with no output subscribers, and never negotiates by write/replay', () => {
    const pty = fakePty();
    vi.spyOn(nodePty, 'spawn').mockReturnValue(pty as unknown as nodePty.IPty);
    const manager = new PtyManager();
    const update = vi.fn();
    manager.onAutomaticStatus(update);
    const { id } = manager.create(options);
    pty.emit('data', osc('?') + '\x1b[c' + osc('state=blocked:kind=permission:msg=c2VjcmV0'));
    expect(pty.write.mock.calls).toEqual([[AUTOMATIC_STATUS_REPLY], ['\x1b[?62;4;9;22c']]);
    expect(update.mock.calls).toEqual([[id, 'blocked']]);
    expect(manager.getAutomaticStatuses()).toEqual([{ surfaceId: id, state: 'blocked' }]);
    manager.write(id, osc('state=error'));
    expect(update).toHaveBeenCalledTimes(1);
    pty.emit('data', '\x1b]133;A\x07');
    expect(update.mock.calls.at(-1)).toEqual([id, null]);
    manager.killAll();
  });

  it('never inserts a status reply into a long paste or replays it afterwards', async () => {
    const pty = fakePty();
    vi.spyOn(nodePty, 'spawn').mockReturnValue(pty as unknown as nodePty.IPty);
    const manager = new PtyManager();
    const { id } = manager.create(options);
    const paste = '\x1b[200~' + 'x'.repeat(64000) + '\x1b[201~';
    pty.write.mockImplementationOnce(() => pty.emit('data', osc('?')));
    manager.write(id, paste);
    manager.write(id, '!');
    await vi.waitFor(() => expect(pty.write.mock.calls.at(-1)?.[0]).toBe('!'));
    expect(pty.write.mock.calls.flat().join('')).toBe(paste + '!');
    manager.killAll();
  });

  it('clears on disable, exit and replacement; old callbacks cannot alter the replacement', () => {
    const first = fakePty();
    const second = fakePty();
    vi.spyOn(nodePty, 'spawn').mockReturnValueOnce(first as unknown as nodePty.IPty).mockReturnValueOnce(second as unknown as nodePty.IPty);
    const manager = new PtyManager();
    const id = 'surf-auto' as SurfaceId;
    manager.create({ ...options, surfaceId: id });
    first.emit('data', osc('state=working'));
    preference.enabled = false;
    manager.refreshAutomaticStatus();
    expect(manager.getAutomaticStatuses()).toEqual([]);
    first.emit('data', osc('?') + osc('state=blocked'));
    expect(first.write).not.toHaveBeenCalled();
    preference.enabled = true;
    manager.refreshAutomaticStatus();
    first.emit('data', osc('state=done'));
    manager.kill(id);
    expect(manager.getAutomaticStatuses()).toEqual([]);
    manager.create({ ...options, surfaceId: id });
    second.emit('data', osc('state=idle'));
    first.emit('data', osc('state=error'));
    first.emit('exit', { exitCode: 0 });
    expect(manager.getAutomaticStatuses()).toEqual([{ surfaceId: id, state: 'idle' }]);
    second.emit('exit', { exitCode: 0 });
    expect(manager.getAutomaticStatuses()).toEqual([]);
  });
});
