import { randomUUID } from 'node:crypto';
import { BROWSER_SURFACE_ID_RE } from '../shared/types';
import { session, type Session, type WebContents } from 'electron';

/** Logical browsers own memory-only profiles; React guests merely borrow them. */
export class BrowserProfiles {
  private profiles = new Map<string, { partition: string; session: Session; host: WebContents }>();
  private hosts = new WeakSet<WebContents>();
  private guests = new Map<string, { guest: WebContents; ready: boolean }>();

  constructor(private fromPartition: (partition: string) => Session = (partition) => session.fromPartition(partition, { cache: false })) {}

  prepare(host: WebContents, surfaceId: string): string {
    if (!BROWSER_SURFACE_ID_RE.test(surfaceId)) {
      throw new Error('Invalid browser surface identity');
    }
    const existing = this.profiles.get(surfaceId);
    if (existing) {
      if (existing.host !== host) throw new Error('browser_surface_conflict');
      return existing.partition;
    }
    if (!this.hosts.has(host)) {
      this.hosts.add(host);
      host.once('destroyed', () => {
        for (const [id, profile] of this.profiles) {
          if (profile.host === host) void this.retire(host, id).catch(() => {});
        }
      });
    }
    // Never use persist: or the default session, including history restores.
    const partition = `wmux-browser-${surfaceId}-${randomUUID()}`;
    const profile = this.fromPartition(partition);
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.profiles.set(surfaceId, { partition, session: profile, host });
    return partition;
  }

  surfaceForGuest(guest: WebContents): string | undefined {
    for (const [surfaceId, profile] of this.profiles) {
      if (profile.session === guest.session) return surfaceId;
    }
    return undefined;
  }

  partitionForGuest(guest: WebContents): string | undefined {
    for (const [surfaceId, record] of this.guests) {
      const profile = this.profiles.get(surfaceId);
      if (record.guest === guest && !guest.isDestroyed() && profile?.session === guest.session && !profile.host.isDestroyed()) return profile.partition;
    }
    return undefined;
  }

  allows(host: WebContents, partition: unknown): boolean {
    return typeof partition === 'string' && [...this.profiles.values()].some((profile) => profile.host === host && profile.partition === partition);
  }

  attach(host: WebContents, guest: WebContents): boolean {
    const entry = [...this.profiles].find(([, profile]) => profile.host === host && profile.session === guest.session);
    if (!entry) return false;
    const [surfaceId] = entry;
    const record = { guest, ready: false };
    this.guests.set(surfaceId, record);
    guest.on('dom-ready', () => { if (this.guests.get(surfaceId) === record) record.ready = true; });
    const forget = () => { if (this.guests.get(surfaceId) === record) this.guests.delete(surfaceId); };
    guest.once('destroyed', forget);
    guest.on('render-process-gone', () => { record.ready = false; });
    return true;
  }

  guestFor(host: WebContents, surfaceId: string): WebContents | undefined {
    const profile = this.profiles.get(surfaceId);
    const record = this.guests.get(surfaceId);
    return profile?.host === host && record?.ready && !record.guest.isDestroyed() ? record.guest : undefined;
  }

  /** Only a logical close retires credentials; remounts retain the same profile. */
  async retire(host: WebContents, surfaceId: string): Promise<void> {
    const profile = this.profiles.get(surfaceId);
    if (!profile || profile.host !== host) return;
    this.profiles.delete(surfaceId);
    this.guests.delete(surfaceId);
    await Promise.all([profile.session.clearStorageData(), profile.session.clearCache()]);
  }
}

export const browserProfiles = new BrowserProfiles();
