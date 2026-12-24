import type { BrowserContextParams } from './browser-context-menu';
import type { BrowserHistory } from './browser-history';

/** A React slot can change without replacing the live page it displays. */
export interface BrowserViewState {
  guestId: number;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  history: BrowserHistory | null;
}

export type BrowserViewEvent =
  | { type: 'state'; state: BrowserViewState }
  | { type: 'focus' }
  | { type: 'hover'; url: string }
  | { type: 'context'; params: BrowserContextParams & { x: number; y: number } };

export type BrowserViewLayout =
  | { mode: 'hidden' | 'freeze' }
  | { mode: 'visible'; x: number; y: number; width: number; height: number; paneZoom?: number };

export type BrowserViewCommand =
  | { type: 'navigate'; url: string }
  | { type: 'inspect'; x: number; y: number }
  | { type: 'back' | 'forward' | 'reload' | 'stop' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'focus' | 'blur' | 'release' };

export interface BrowserViewApi {
  mountView(surfaceId: string, slot: string, url: string, history?: BrowserHistory): Promise<BrowserViewState>;
  layoutView(surfaceId: string, slot: string, layout: BrowserViewLayout): Promise<string | null>;
  commandView(surfaceId: string, slot: string, command: BrowserViewCommand): Promise<void>;
  hibernateView(surfaceId: string): Promise<void>;
  onViewEvent(callback: (surfaceId: string, slot: string, event: BrowserViewEvent) => void): () => void;
}
