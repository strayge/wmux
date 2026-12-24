import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
vi.mock('electron', () => ({ session: {} }));
import { BrowserProfiles } from '../../src/main/browser-profiles';

const id = 'surf-12345678-1234-4234-8234-123456789abc';
const host = () => Object.assign(new EventEmitter(), { isDestroyed: () => false }) as any;
const profile = () => ({
  setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
  clearStorageData: vi.fn().mockResolvedValue(undefined), clearCache: vi.fn().mockResolvedValue(undefined),
});
const guest = (session: unknown) => {
  const g = Object.assign(new EventEmitter(), { session, isDestroyed: vi.fn(() => false), close: vi.fn() }) as any;
  g.close.mockImplementation(() => { g.isDestroyed.mockReturnValue(true); g.emit('destroyed'); });
  return g;
};

describe('memory-only logical browser profiles', () => {
  it('isolates surfaces, preserves remounts, denies permissions and retires credentials', async () => {
    const sessions: ReturnType<typeof profile>[] = [];
    const profiles = new BrowserProfiles(() => { const p = profile(); sessions.push(p); return p as any; });
    const owner = host();
    const first = profiles.prepare(owner, id);
    expect(first).not.toContain('persist:');
    expect(profiles.prepare(owner, id)).toBe(first);
    expect(profiles.prepare(owner, 'surf-12345678-1234-4234-8234-123456789abd')).not.toBe(first);
    expect(sessions[0].setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    const callback = vi.fn();
    sessions[0].setPermissionRequestHandler.mock.calls[0][0](null, 'camera', callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(() => profiles.prepare(host(), id)).toThrow('browser_surface_conflict');
    const g = guest(sessions[0]);
    profiles.attach(owner, g);
    await profiles.retire(host(), id);
    expect(g.close).not.toHaveBeenCalled();
    await profiles.retire(owner, id);
    expect(g.close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
    expect(sessions[0].clearStorageData).toHaveBeenCalledOnce();
    expect(profiles.prepare(owner, id)).not.toBe(first);
  });

  it('authorizes exact live guest identity before readiness and after a guest crash', () => {
    const p = profile();
    const profiles = new BrowserProfiles(() => p as any);
    const owner = host();
    const partition = profiles.prepare(owner, id);
    const old = guest(p);
    expect(profiles.attach(host(), old)).toBe(false);
    expect(profiles.attach(owner, old)).toBe(true);
    expect(profiles.guestFor(owner, id)).toBeUndefined();
    expect(profiles.hostForGuest(old)).toBe(owner);
    expect(profiles.surfaceForGuest(old)).toBe(id);
    expect(profiles.partitionForGuest(old)).toBe(partition);
    expect(profiles.hostForGuest(guest(p))).toBeUndefined();
    expect(profiles.surfaceForGuest(guest(p))).toBeUndefined();
    old.emit('dom-ready');
    expect(profiles.guestFor(owner, id)).toBe(old);
    old.emit('render-process-gone');
    expect(profiles.guestFor(owner, id)).toBeUndefined();
    expect(profiles.hostForGuest(old)).toBe(owner);
    const next = guest(p);
    profiles.attach(owner, next);
    expect(old.close).toHaveBeenCalledOnce();
    next.emit('dom-ready');
    old.emit('destroyed');
    expect(profiles.guestFor(owner, id)).toBe(next);
    expect(profiles.partitionForGuest(old)).toBeUndefined();
    expect(profiles.guestFor(host(), id)).toBeUndefined();
    expect(() => profiles.prepare(owner, 'browser-ws-old')).toThrow('Invalid');
  });

  it.each(['destroyed', 'render-process-gone', 'reload'])('closes owned views and credentials on host %s', (event) => {
    const p = profile();
    const profiles = new BrowserProfiles(() => p as any);
    const owner = host();
    profiles.prepare(owner, id);
    const g = guest(p);
    profiles.attach(owner, g);
    const dispose = vi.fn(() => g.close());
    profiles.onRetire(owner, id, dispose);
    owner.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(dispose).not.toHaveBeenCalled();
    if (event === 'reload') owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    else owner.emit(event);
    expect(dispose).toHaveBeenCalledOnce();
    expect(g.close).toHaveBeenCalledOnce();
    expect(profiles.hostForGuest(g)).toBeUndefined();
    expect(p.clearStorageData).toHaveBeenCalledOnce();
  });
});
