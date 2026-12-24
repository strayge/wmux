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

describe('memory-only logical browser profiles', () => {
  it('isolates surfaces, preserves remounts, denies permissions and retires credentials', async () => {
    const sessions: ReturnType<typeof profile>[] = [];
    const factory = vi.fn(() => { const p = profile(); sessions.push(p); return p as any; });
    const profiles = new BrowserProfiles(factory);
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
    expect(profiles.allows(owner, first)).toBe(true);
    expect(profiles.allows(host(), first)).toBe(false);
    await profiles.retire(owner, id);
    expect(sessions[0].clearStorageData).toHaveBeenCalledOnce();
    expect(profiles.prepare(owner, id)).not.toBe(first);
  });

  it('routes only ready owned guests and ignores stale remount cleanup', () => {
    const p = profile();
    const profiles = new BrowserProfiles(() => p as any);
    const owner = host();
    profiles.prepare(owner, id);
    const guest = () => Object.assign(new EventEmitter(), { session: p, isDestroyed: () => false }) as any;
    const old = guest();
    expect(profiles.attach(owner, old)).toBe(true);
    expect(profiles.guestFor(owner, id)).toBeUndefined();
    old.emit('dom-ready');
    expect(profiles.guestFor(owner, id)).toBe(old);
    const next = guest();
    profiles.attach(owner, next);
    next.emit('dom-ready');
    old.emit('destroyed');
    expect(profiles.guestFor(owner, id)).toBe(next);
    expect(profiles.partitionForGuest(next)).toBeDefined();
    expect(profiles.partitionForGuest(old)).toBeUndefined();
    next.emit('render-process-gone');
    expect(profiles.guestFor(owner, id)).toBeUndefined();
    expect(profiles.guestFor(host(), id)).toBeUndefined();
    expect(() => profiles.prepare(owner, 'browser-ws-old')).toThrow('Invalid');
    owner.emit('destroyed');
    expect(profiles.allows(owner, profiles.partitionForGuest(next))).toBe(false);
    expect(p.clearStorageData).toHaveBeenCalledOnce();
  });
});
