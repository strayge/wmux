/** Ephemeral display descriptors, never workspace/session metadata. */
export const BROWSER_PREVIEW_SCHEME = 'wmux-preview';
export const BROWSER_PREVIEW_PARTITION = 'wmux-local-preview';
export interface BrowserPreviewSource { file?: string; dir?: string; entry?: string; js?: boolean }
export interface BrowserPreviewIdentity { id: string; revision: number }
export interface BrowserPreviewDescriptor extends BrowserPreviewIdentity { url: string }
