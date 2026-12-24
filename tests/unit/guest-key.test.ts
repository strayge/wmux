import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const owners = vi.hoisted(() => new Map<any, any>());
vi.mock('../../src/main/browser-profiles', () => ({
  browserProfiles: {
    hostForGuest: (guest: any) => {
      const host = owners.get(guest);
      return !guest.isDestroyed() && host && !host.isDestroyed() ? host : undefined;
    },
  },
}));
beforeEach(() => owners.clear());
import { guestKeyFromInput, type GuestInputLike } from '../../src/shared/guest-key';
import { forwardGuestKeys } from '../../src/main/webview-guest-keys';
import { IPC_CHANNELS } from '../../src/shared/types';

function input(over: Partial<GuestInputLike>): GuestInputLike {
  return { type: 'keyDown', key: 'w', code: 'KeyW', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false, ...over };
}

describe('guestKeyFromInput', () => {
  it('forwards a Ctrl chord as a KeyboardEvent-shaped key', () => {
    expect(guestKeyFromInput(input({ control: true, shift: true, key: 'W' }))).toEqual({
      key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: false,
    });
  });

  it('forwards Alt and Meta chords and bare function keys', () => {
    expect(guestKeyFromInput(input({ alt: true }))).not.toBeNull();
    expect(guestKeyFromInput(input({ meta: true }))).not.toBeNull();
    expect(guestKeyFromInput(input({ key: 'F5', code: 'F5' }))).not.toBeNull();
    expect(guestKeyFromInput(input({ key: 'F12', code: 'F12' }))).not.toBeNull();
  });

  it('keeps plain typing in the page', () => {
    expect(guestKeyFromInput(input({}))).toBeNull();
    expect(guestKeyFromInput(input({ shift: true, key: 'W' }))).toBeNull();
    expect(guestKeyFromInput(input({ key: 'Enter', code: 'Enter' }))).toBeNull();
    expect(guestKeyFromInput(input({ key: 'Tab', code: 'Tab' }))).toBeNull();
  });

  it('ignores key-ups and IME composition', () => {
    expect(guestKeyFromInput(input({ type: 'keyUp', control: true }))).toBeNull();
    expect(guestKeyFromInput(input({ control: true, isComposing: true }))).toBeNull();
  });

  it('carries auto-repeat so the desktop can drop it', () => {
    expect(guestKeyFromInput(input({ control: true, isAutoRepeat: true }))?.repeat).toBe(true);
  });
});

describe('forwardGuestKeys', () => {
  function guest(type = 'window') {
    return Object.assign(new EventEmitter(), { id: 7, getType: () => type, isDestroyed: () => false });
  }

  it('sends a guest chord to its attached host window without preventing it', () => {
    const g = guest();
    const host = { isDestroyed: () => false, send: vi.fn() };
    forwardGuestKeys(g as any);
    g.emit('before-input-event', {}, input({ control: true }));
    expect(host.send).not.toHaveBeenCalled();
    owners.set(g, host);
    const event = { preventDefault: vi.fn() };
    g.emit('before-input-event', event, input({ control: true }));
    expect(host.send).toHaveBeenCalledWith(
      IPC_CHANNELS.BROWSER_GUEST_KEY, 7, expect.objectContaining({ key: 'w', ctrlKey: true }),
    );
    // The page keeps every key; main has no bindings to judge it by.
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('sends nothing for plain typing', () => {
    const g = guest();
    const host = { isDestroyed: () => false, send: vi.fn() };
    owners.set(g, host);
    forwardGuestKeys(g as any);
    g.emit('before-input-event', { preventDefault: vi.fn() }, input({}));
    expect(host.send).not.toHaveBeenCalled();
  });

  it('stops forwarding when ownership is retired or either contents is destroyed', () => {
    const g = guest();
    const host = { isDestroyed: vi.fn(() => false), send: vi.fn() };
    forwardGuestKeys(g as any);
    owners.set(g, host);
    owners.delete(g);
    g.emit('before-input-event', {}, input({ control: true }));
    owners.set(g, host);
    host.isDestroyed.mockReturnValue(true);
    g.emit('before-input-event', {}, input({ control: true }));
    host.isDestroyed.mockReturnValue(false);
    g.isDestroyed = () => true;
    expect(() => g.emit('before-input-event', {}, input({ control: true }))).not.toThrow();
    expect(host.send).not.toHaveBeenCalled();
  });

  it.each(['window', 'webview', 'browserView'])('does not trust unregistered %s contents or hostWebContents', (type) => {
    const host = { isDestroyed: () => false, send: vi.fn() };
    const other = Object.assign(guest(type), { hostWebContents: host });
    forwardGuestKeys(other as any);
    other.emit('before-input-event', {}, input({ control: true }));
    expect(host.send).not.toHaveBeenCalled();
  });

  it('uses the current exact owner rather than a stale hostWebContents', () => {
    const oldHost = { isDestroyed: () => false, send: vi.fn() };
    const host = { isDestroyed: () => false, send: vi.fn() };
    const g = Object.assign(guest(), { hostWebContents: oldHost });
    forwardGuestKeys(g as any);
    owners.set(g, host);
    g.emit('before-input-event', {}, input({ control: true }));
    expect(oldHost.send).not.toHaveBeenCalled();
    expect(host.send).toHaveBeenCalledOnce();
  });
});
