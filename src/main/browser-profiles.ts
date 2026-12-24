import { randomUUID } from 'node:crypto';
import { BROWSER_SURFACE_ID_RE } from '../shared/types';
import { session, type Session, type WebContents } from 'electron';

/** Logical browsers own memory-only profiles, independent of their display slots. */
export class BrowserProfiles {
  private profiles = new Map<string, {
    partition: string;
    session: Session;
    host: WebContents;
    dispose?: () => void;
    guest?: { contents: WebContents; ready: boolean };
  }>();
  private hosts = new WeakSet<WebContents>();

  constructor(private fromPartition: (partition: string) => Session = (partition) => session.fromPartition(partition, { cache: false })) {}

  prepare(host: WebContents, surfaceId: string): string {
    if (typeof surfaceId !== 'string' || !BROWSER_SURFACE_ID_RE.test(surfaceId)) throw new Error('Invalid browser surface identity');
    if (host.isDestroyed()) throw new Error('browser_host_destroyed');
    const existing = this.profiles.get(surfaceId);
    if (existing) {
      if (existing.host !== host) throw new Error('browser_surface_conflict');
      return existing.partition;
    }
    if (!this.hosts.has(host)) {
      this.hosts.add(host);
      const retireAll = () => {
        for (const [id, profile] of this.profiles) {
          if (profile.host === host) void this.retire(host, id).catch(() => {});
        }
      };
      host.once('destroyed', retireAll);
      host.on('render-process-gone', retireAll);
      host.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) retireAll();
      });
    }
    const partition = `wmux-browser-${surfaceId}-${randomUUID()}`;
    const profile = this.fromPartition(partition);
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.profiles.set(surfaceId, { partition, session: profile, host });
    return partition;
  }

  sessionFor(host: WebContents, surfaceId: string): Session | undefined {
    const profile = this.profiles.get(surfaceId);
    return profile?.host === host && !host.isDestroyed() ? profile.session : undefined;
  }

  onRetire(host: WebContents, surfaceId: string, dispose: () => void): void {
    const profile = this.profiles.get(surfaceId);
    if (!profile || profile.host !== host) throw new Error('browser_surface_conflict');
    profile.dispose = dispose;
  }

  private profileForGuest(guest: WebContents) {
    if (guest.isDestroyed()) return undefined;
    for (const entry of this.profiles) {
      const [, profile] = entry;
      if (profile.guest?.contents === guest && profile.session === guest.session && !profile.host.isDestroyed()) return entry;
    }
    return undefined;
  }

  hostForGuest(guest: WebContents): WebContents | undefined {
    return this.profileForGuest(guest)?.[1].host;
  }

  surfaceForGuest(guest: WebContents): string | undefined {
    return this.profileForGuest(guest)?.[0];
  }

  partitionForGuest(guest: WebContents): string | undefined {
    return this.profileForGuest(guest)?.[1].partition;
  }

  attach(host: WebContents, guest: WebContents): boolean {
    if (host.isDestroyed() || guest.isDestroyed()) return false;
    const profile = [...this.profiles.values()].find((profile) => profile.host === host && profile.session === guest.session);
    if (!profile) return false;
    const previous = profile.guest?.contents;
    if (previous === guest) return true;
    if (previous && !previous.isDestroyed()) previous.close({ waitForBeforeUnload: false });
    const record = { contents: guest, ready: false };
    profile.guest = record;
    guest.on('dom-ready', () => { if (profile.guest === record) record.ready = true; });
    guest.once('destroyed', () => { if (profile.guest === record) profile.guest = undefined; });
    guest.on('render-process-gone', () => { record.ready = false; });
    return true;
  }

  guestFor(host: WebContents, surfaceId: string): WebContents | undefined {
    const profile = this.profiles.get(surfaceId);
    const guest = profile?.guest;
    return profile?.host === host && !host.isDestroyed() && guest?.ready && !guest.contents.isDestroyed() ? guest.contents : undefined;
  }

  /** A logical close must dispose the native view as well as its credentials. */
  async retire(host: WebContents, surfaceId: string): Promise<void> {
    const profile = this.profiles.get(surfaceId);
    if (!profile || profile.host !== host) return;
    this.profiles.delete(surfaceId);
    try {
      if (profile.dispose) profile.dispose();
      else if (profile.guest && !profile.guest.contents.isDestroyed()) profile.guest.contents.close({ waitForBeforeUnload: false });
    } finally {
      await Promise.all([profile.session.clearStorageData(), profile.session.clearCache()]);
    }
  }
}

export const browserProfiles = new BrowserProfiles();
