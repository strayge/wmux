import { create } from 'zustand';
import type { BrowserPreviewDescriptor } from '../../../shared/browser-preview';

/** Deliberately separate from the persisted workspace store. */
export const useBrowserPreviews = create<{ previews: Record<string, BrowserPreviewDescriptor> }>(() => ({ previews: {} }));
export function setBrowserPreview(workspaceId: string, descriptor?: BrowserPreviewDescriptor): void {
  useBrowserPreviews.setState(({ previews }) => {
    const next = { ...previews };
    if (descriptor) next[workspaceId] = descriptor;
    else delete next[workspaceId];
    return { previews: next };
  });
}
