import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

const owners = vi.hoisted(() => new Map<any, any>());
vi.mock('../../src/main/browser-profiles', () => ({
  browserProfiles: {
    hostForGuest: (guest: any) => {
      const host = owners.get(guest);
      return !guest.isDestroyed() && host && !host.isDestroyed() ? host : undefined;
    },
  },
}));
import { installPageZoom } from '../../src/main/webcontents-zoom';

beforeEach(() => owners.clear());

function contents(type: string, factor = 1) {
  return Object.assign(new EventEmitter(), {
    getType: () => type, getURL: () => 'https://a.example/',
    isDestroyed: () => false,
    getZoomFactor: () => factor,
    setZoomFactor: vi.fn((next: number) => { factor = next; }),
  });
}

it('applies bounded native zoom after guest attachment, not before', () => {
  const guest = contents('window', 2);
  installPageZoom(guest as any);
  guest.emit('zoom-changed', {}, 'out');
  expect(guest.setZoomFactor).not.toHaveBeenCalled();
  owners.set(guest, { isDestroyed: () => false });
  guest.emit('zoom-changed', {}, 'in');
  expect(guest.setZoomFactor).toHaveBeenLastCalledWith(2);
  guest.emit('zoom-changed', {}, 'out');
  expect(guest.setZoomFactor).toHaveBeenLastCalledWith(1.9);
});

it('keeps wheel steps independent of pane scale across navigation and return', () => {
  const guest = contents('window');
  owners.set(guest, { isDestroyed: () => false });
  const setPaneZoom = installPageZoom(guest as any);
  setPaneZoom(1.5);
  guest.emit('zoom-changed', {}, 'in');
  expect(guest.getZoomFactor()).toBeCloseTo(1.65);
  guest.getURL = () => 'https://b.example/';
  guest.emit('dom-ready');
  expect(guest.getZoomFactor()).toBe(1.5);
  setPaneZoom(1);
  guest.getURL = () => 'https://a.example/back';
  guest.emit('dom-ready');
  expect(guest.getZoomFactor()).toBeCloseTo(1.1);
});

it.each(['window', 'webview', 'browserView'])('ignores native zoom from unregistered %s contents', (type) => {
  const other = contents(type);
  installPageZoom(other as any);
  other.emit('zoom-changed', {}, 'in');
  expect(other.setZoomFactor).not.toHaveBeenCalled();
});

it('stops zooming when the guest is retired or its owner is destroyed', () => {
  const guest = contents('window');
  const host = { isDestroyed: vi.fn(() => false) };
  installPageZoom(guest as any);
  owners.set(guest, host);
  owners.delete(guest);
  guest.emit('zoom-changed', {}, 'in');
  owners.set(guest, host);
  host.isDestroyed.mockReturnValue(true);
  guest.emit('zoom-changed', {}, 'in');
  host.isDestroyed.mockReturnValue(false);
  guest.isDestroyed = () => true;
  guest.emit('zoom-changed', {}, 'in');
  expect(guest.setZoomFactor).not.toHaveBeenCalled();
});
