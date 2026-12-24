import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ win: null as any, guests: new Map<number, any>(), owners: new Map<any, any>() }));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => state.win },
  webContents: { fromId: (id: number) => state.guests.get(id) },
}));
vi.mock('../../src/main/browser-profiles', () => ({
  browserProfiles: {
    hostForGuest: (guest: any) => {
      const host = state.owners.get(guest);
      return !guest.isDestroyed() && host && !host.isDestroyed() ? host : undefined;
    },
  },
}));
import { copyGuestImage, focusBrowserDevTools, hostedGuest, trackGuestContextMenu } from '../../src/main/browser-tools';

beforeEach(() => { state.win = null; state.guests.clear(); state.owners.clear(); });

const host = { id: 1, isDestroyed: () => false };
const guest = (extra: Record<string, unknown> = {}, owner: unknown = host) => {
  const g = { isDestroyed: () => false, getType: () => 'window', ...extra };
  if (owner) state.owners.set(g, owner);
  return g;
};

it('finds the exact native browser guest owned by the asking window', () => {
  const g = guest();
  state.guests.set(7, g);
  expect(hostedGuest(host as any, 7)).toBe(g);
});

it('refuses foreign, unregistered, destroyed and retired contents and bad ids', () => {
  state.guests.set(7, guest({}, { id: 2, isDestroyed: () => false }));
  state.guests.set(8, guest({ getType: () => 'webview', hostWebContents: host }, null));
  state.guests.set(9, guest({ isDestroyed: () => true }));
  const retired = guest();
  state.guests.set(10, retired);
  state.owners.delete(retired);
  for (const id of [7, 8, 9, 10, 11, 0, -1, 1.5, '7', null]) expect(hostedGuest(host as any, id)).toBeNull();
});

it('does not equate different host objects with the same id', () => {
  state.guests.set(7, guest({}, { ...host }));
  expect(hostedGuest(host as any, 7)).toBeNull();
});

it('refuses a guest whose owner has been destroyed', () => {
  state.guests.set(7, guest({}, { ...host, isDestroyed: () => true }));
  expect(hostedGuest(host as any, 7)).toBeNull();
});

/**
 * A guest whose own `context-menu` and `destroyed` events the test can fire.
 * The remembered points are module state, so each test uses its own ids, as
 * real guests do.
 */
function trackedGuest(id: number, owner: unknown = host) {
  const handlers: Record<string, (...args: any[]) => void> = {};
  const g = guest({
    id,
    copyImageAt: vi.fn(),
    on: (event: string, fn: (...args: any[]) => void) => { handlers[event] = fn; },
    once: (event: string, fn: (...args: any[]) => void) => { handlers[event] = fn; },
  }, owner);
  state.guests.set(id, g);
  trackGuestContextMenu(g as any);
  return { g, fire: (event: string, ...args: any[]) => handlers[event]?.(...args) };
}

it("copies at the point of the guest's own last right-click", () => {
  const { g, fire } = trackedGuest(7);
  fire('context-menu', {}, { x: 140, y: 141 });
  expect(copyGuestImage(host as any, 7)).toBe(true);
  expect(g.copyImageAt).toHaveBeenCalledWith(140, 141);
});

it('uses the latest right-click when there were several', () => {
  const { g, fire } = trackedGuest(11);
  fire('context-menu', {}, { x: 1, y: 2 });
  fire('context-menu', {}, { x: 30, y: 40 });
  copyGuestImage(host as any, 11);
  expect(g.copyImageAt).toHaveBeenCalledWith(30, 40);
});

it('copies nothing before any right-click, after the guest is destroyed, or for a foreign guest', () => {
  const fresh = trackedGuest(21);
  expect(copyGuestImage(host as any, 21)).toBe(false);

  const gone = trackedGuest(22);
  gone.fire('context-menu', {}, { x: 5, y: 5 });
  gone.fire('destroyed');
  expect(copyGuestImage(host as any, 22)).toBe(false);

  const theirs = trackedGuest(23, { id: 2, isDestroyed: () => false });
  theirs.fire('context-menu', {}, { x: 5, y: 5 });
  expect(copyGuestImage(host as any, 23)).toBe(false);

  for (const { g } of [fresh, gone, theirs]) expect(g.copyImageAt).not.toHaveBeenCalled();
});

it('installs before attachment but only records events from a registered guest', () => {
  const { g, fire } = trackedGuest(31, null);
  fire('context-menu', {}, { x: 1, y: 2 });
  state.owners.set(g, host);
  expect(copyGuestImage(host as any, 31)).toBe(false);
  fire('context-menu', {}, { x: 3, y: 4 });
  expect(copyGuestImage(host as any, 31)).toBe(true);
  expect(g.copyImageAt).toHaveBeenCalledExactlyOnceWith(3, 4);
  state.owners.delete(g);
  expect(copyGuestImage(host as any, 31)).toBe(false);
});

it('does not reuse a remembered point for different contents with the same id', () => {
  const old = trackedGuest(41);
  old.fire('context-menu', {}, { x: 1, y: 2 });
  state.owners.delete(old.g);
  const replacement = trackedGuest(41);
  expect(copyGuestImage(host as any, 41)).toBe(false);
  old.fire('destroyed');
  replacement.fire('context-menu', {}, { x: 3, y: 4 });
  expect(copyGuestImage(host as any, 41)).toBe(true);
  expect(replacement.g.copyImageAt).toHaveBeenCalledExactlyOnceWith(3, 4);
});

it('raises and restores an existing detached DevTools window without creating another', () => {
  state.win = { isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() };
  const tools = { isDestroyed: () => false, focus: vi.fn() };
  const g = guest({ isDevToolsOpened: () => true, openDevTools: vi.fn(), devToolsWebContents: tools });
  focusBrowserDevTools(g as any);
  expect(g.openDevTools).not.toHaveBeenCalled();
  expect(state.win.restore).toHaveBeenCalledOnce();
  expect(state.win.show).toHaveBeenCalledOnce();
  expect(state.win.focus).toHaveBeenCalledOnce();
  expect(tools.focus).toHaveBeenCalledOnce();
});

it('opens DevTools with activation when the window does not exist yet', () => {
  const g = guest({ isDevToolsOpened: () => false, openDevTools: vi.fn(), devToolsWebContents: null });
  focusBrowserDevTools(g as any);
  expect(g.openDevTools).toHaveBeenCalledWith({ mode: 'detach', activate: true });
});

it('does not open DevTools for retired or unrelated contents', () => {
  const g = guest({ isDevToolsOpened: vi.fn(), openDevTools: vi.fn() }, null);
  focusBrowserDevTools(g as any);
  expect(g.isDevToolsOpened).not.toHaveBeenCalled();
  expect(g.openDevTools).not.toHaveBeenCalled();
});
