import { v4 as uuid } from 'uuid';
import { BROWSER_SURFACE_ID_RE, type SplitNode, type SurfaceId, type WorkspaceInfo } from '../../shared/types';

export const newBrowserSurfaceId = (): SurfaceId => `surf-${uuid()}` as SurfaceId;
const validId = (id: unknown): id is SurfaceId => typeof id === 'string' && BROWSER_SURFACE_ID_RE.test(id);

/** Saved identities survive restore unless malformed or already claimed in this layout. */
export function uniqueBrowserTree(tree: SplitNode, used: Set<string>): SplitNode {
  if (tree.type === 'branch') return { ...tree, children: tree.children.map((child) => uniqueBrowserTree(child, used)) as [SplitNode, SplitNode] };
  return { ...tree, surfaces: tree.surfaces.map((surface) => {
    if (surface.type !== 'browser') return surface;
    const id = validId(surface.id) && !used.has(surface.id) ? surface.id : newBrowserSurfaceId();
    used.add(id);
    return id === surface.id ? surface : { ...surface, id };
  }) };
}

export function uniquePanelId(id: unknown, used: Set<string>): SurfaceId {
  const next = validId(id) && !used.has(id) ? id : newBrowserSurfaceId();
  used.add(next);
  return next;
}

export function surfaceIds(workspaces: readonly Partial<WorkspaceInfo>[], kind: 'browser' | 'other' | 'all'): Set<string> {
  const ids = new Set<string>();
  const visit = (tree: SplitNode) => {
    if (tree.type !== 'leaf') tree.children.forEach(visit);
    else for (const surface of tree.surfaces) {
      if (kind === 'all' || (surface.type === 'browser' ? 'browser' : 'other') === kind) ids.add(surface.id);
    }
  };
  for (const ws of workspaces) {
    if (ws.splitTree) visit(ws.splitTree);
    if (kind !== 'other' && ws.browserSurfaceId && !ws.browserPanelDocked) ids.add(ws.browserSurfaceId);
  }
  return ids;
}

export function remapBrowserId(tree: SplitNode, previous: string, next: SurfaceId): SplitNode {
  if (tree.type === 'branch') return { ...tree, children: tree.children.map((child) => remapBrowserId(child, previous, next)) as [SplitNode, SplitNode] };
  return { ...tree, surfaces: tree.surfaces.map((surface) => surface.type === 'browser' && surface.id === previous ? { ...surface, id: next } : surface) };
}
