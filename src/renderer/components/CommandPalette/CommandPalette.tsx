import { useState, useEffect, useRef, useMemo } from 'react';
import { useStore } from '../../store';
import { PaneId, SurfaceId } from '../../../shared/types';
import type { ShortcutHandlers } from '../../hooks/useKeyboardShortcuts';
import { findLeaf } from '../../store/split-utils';
import { actionLabel, formatBinding } from '../Settings/KeyboardSettings';
import { useT } from '../../i18n';
import type { Translator } from '../../i18n/core';
import { RESET_TERMINAL_LEAVE_ALT_ACTION } from '../../utils/alt-screen-owner';
import { useWorkspaceLabels } from '../SplitPane/use-osc-title';
import { unlockedPaneIds } from '../../store/pane-lock';
import '../../styles/command-palette.css';

interface CommandPaletteProps {
  focusedPaneId?: PaneId | null;
  onClose: () => void;
  handlers: ShortcutHandlers;
}

interface PaletteItem {
  id: string;
  label: string;
  shortcut?: string;
  category: string;
  action: () => void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fuzzyMatch(needle: string, haystack: string): boolean {
  if (!needle) return true;
  const n = needle.toLowerCase();
  const h = haystack.toLowerCase();
  let ni = 0;
  for (let hi = 0; hi < h.length && ni < n.length; hi++) {
    if (h[hi] === n[ni]) ni++;
  }
  return ni === n.length;
}

// Returns the message to show when nothing was opened because no pane can take
// the file, null otherwise. The lock check runs before the dialog so the user
// is not asked to pick a file that has nowhere to go.
export async function openMarkdownFromPalette(t: Translator): Promise<string | null> {
  const state = useStore.getState();
  const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
  const allLocked = t('palette.allPanesLocked', 'All panes are locked. Unlock one to open a file.');
  if (ws && unlockedPaneIds(ws.splitTree).length === 0) return allLocked;
  try {
    const res = await (window as any).wmux?.markdown?.openFile?.();
    if (!res || res.canceled || res.error || !res.content) return null;
    const created = (window as any).__wmux_createSurface?.({ type: 'markdown' });
    if (created?.error) return allLocked;
    const surfaceId = created?.surfaceId as string | undefined;
    if (surfaceId) {
      // Derive the basename for the tab label (renderer has no `path`),
      // and keep the full path so the surface is path-aware (issue #116).
      // A file picked from a native dialog is exactly the case where the
      // user may not know where it lives.
      const filePath = String(res.filePath || '') || undefined;
      const fileName = (filePath || '').replace(/\\/g, '/').split('/').pop() || undefined;
      useStore.getState().setMarkdownContent(surfaceId as SurfaceId, res.content, { fileName, filePath, mtimeMs: res.mtimeMs });
    }
  } catch {
    // Dialog/read failures are surfaced via the returned { error }; ignore here.
  }
  return null;
}

// ─── Component ───────────────────────────────────────────────────────────────

export default function CommandPalette({ onClose, handlers, focusedPaneId }: CommandPaletteProps) {
  const {
    shortcuts, workspaces, activeWorkspaceId, selectWorkspace, appearancePrefs, notifications,
    savedLayouts, createWorkspaceFromLayout, requestLayoutSave,
  } = useStore();
  const t = useT();
  const workspaceLabels = useWorkspaceLabels(workspaces);

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const markdownPending = useRef(false);
  const mounted = useRef(false);

  // Auto-focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Build palette items from all categories
  const allItems = useMemo((): PaletteItem[] => {
    const items: PaletteItem[] = [];
    const ws = workspaces.find(w => w.id === activeWorkspaceId);
    const leaf = ws && focusedPaneId ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
    const type = leaf?.surfaces[leaf.activeSurfaceIndex]?.type;
    const available = (action: keyof ShortcutHandlers): boolean => {
      switch (action) {
        case 'copy': return false; // The palette input has already taken the selection.
        case 'openHub': return appearancePrefs.hubEnabled;
        case 'newNativePi': case 'newNativeCodex': return !!ws && unlockedPaneIds(ws.splitTree).length > 0;
        case 'jumpToUnread': return notifications.some(n => !n.read);
        case 'nextWorkspace': case 'prevWorkspace': return workspaces.length > 1;
        case 'nextSurface': case 'prevSurface': return !!leaf && leaf.surfaces.length > 1;
        case 'splitRight': case 'splitDown': case 'splitBrowserRight': case 'splitBrowserDown':
          return !!leaf && !leaf.sizeLocked;
        case 'toggleMarkdownSource': return type === 'markdown';
        case 'refreshSurface': return !!type && !['pi', 'codex', 'explorer', 'prompts'].includes(type);
        case 'paste': case 'findNext': case 'findPrevious': case 'resetTerminal':
        case RESET_TERMINAL_LEAVE_ALT_ACTION: case 'clearTerminalBuffer':
        case 'togglePromptOutline': case 'togglePinnedPrompt': case 'followOutput':
          return type === 'terminal';
        case 'focusLeft': case 'focusRight': case 'focusUp': case 'focusDown': case 'toggleZoom':
          return !!leaf && ws?.splitTree.type === 'branch';
        case 'resizePaneLeft': case 'resizePaneRight': case 'resizePaneUp': case 'resizePaneDown':
          return !!leaf && !leaf.sizeLocked && ws?.splitTree.type === 'branch';
        case 'newSurface': case 'renameSurface': case 'closeSurfaceOrPane': case 'reopenClosedSurface':
        case 'flashFocused': case 'openMarkdownPanel': case 'openDiffPanel':
        case 'fontSizeIncrease': case 'fontSizeDecrease': case 'fontSizeReset': return !!leaf;
        case 'closeWorkspace': case 'renameWorkspace': case 'togglePinWorkspace':
        case 'markWorkspaceRead': case 'openGitPanel': return !!ws;
        default: return true;
      }
    };

    // Enumerate implementations, not saved bindings: unbound commands work,
    // stale settings and keyboard-only listeners never become dead entries.
    for (const action of Object.keys(handlers) as (keyof ShortcutHandlers)[]) {
      const run = handlers[action];
      if (!run || !available(action)) continue;
      const forceReset = action === RESET_TERMINAL_LEAVE_ALT_ACTION;
      items.push({
        id: `action:${action}`,
        label: forceReset ? t('palette.resetTerminalLeaveAlt', 'Reset terminal state (leave alternate screen)') : actionLabel(action, t),
        shortcut: forceReset ? undefined : formatBinding(shortcuts[action]),
        category: t('palette.category.actions'),
        action: () => { onClose(); run(); },
      });
    }

    {
      const nextMode = appearancePrefs.uiMode === 'trace' ? 'classic' : 'trace';
      items.push({
        id: 'command:toggle-ui-mode',
        label: nextMode === 'trace'
          ? t('palette.modeTrace', 'Mode: TRACE — live circuit sidebar')
          : t('palette.modeClassic', 'Mode: Classic sidebar'),
        category: t('palette.category.commands'),
        action: () => {
          useStore.getState().setAppearancePrefs({ uiMode: nextMode });
          onClose();
        },
      });
    }

    // Category: Commands — one-off actions not bound to a shortcut.
    // "Open Markdown File…" picks a file via a native dialog and renders it in a
    // new markdown view (issue #54) — the manual counterpart to `wmux markdown <file>`.
    items.push({
      id: 'command:open-markdown-file',
      label: t('palette.openMarkdown'),
      category: t('palette.category.commands'),
      action: () => {
        // The palette stays mounted while the native dialog is pending, so a
        // double click or held Enter would otherwise open a second dialog.
        if (markdownPending.current) return;
        markdownPending.current = true;
        void openMarkdownFromPalette(t)
          .then((message) => {
            if (!mounted.current) return;
            if (message) setNotice(message);
            else onClose();
          })
          .finally(() => { markdownPending.current = false; });
      },
    });

    // A project's committed workspace file (#284): main picks the file, shows
    // the trust prompt and brings the panes up — the renderer only asks.
    items.push({
      id: 'command:open-workspace-file',
      label: t('palette.openWorkspaceFile', 'Open workspace file… (wmux.workspace.json)'),
      category: t('palette.category.commands'),
      action: () => {
        onClose();
        (window as any).wmux?.workspaceFile?.open?.()?.catch?.(() => {});
      },
    });

    // Category: Layouts — saved pane arrangements
    items.push({
      id: 'command:save-current-layout',
      label: t('palette.saveCurrentLayout', 'Save current layout as new preset'),
      category: t('palette.category.layouts', 'Layouts'),
      action: () => {
        onClose();
        const opened = requestLayoutSave(
          t('settings.workspacePanel.newLayoutName', 'Layout {n}').replace('{n}', String(savedLayouts.length + 1)),
        );
        // false means no active workspace to capture — an edge case, but a
        // silent no-op here would look identical to "worked" from the palette.
        if (!opened) {
          (window as any).wmux?.notification?.fire({
            surfaceId: '',
            text: t('palette.saveCurrentLayoutFailed', 'No active workspace to save as a layout.'),
            title: 'wmux',
          });
        }
      },
    });
    for (const layout of savedLayouts) {
      items.push({
        id: `layout:${layout.id}`,
        label: t('palette.newWorkspaceWithLayout', 'New Workspace: {name}').replace('{name}', layout.name),
        category: t('palette.category.layouts', 'Layouts'),
        action: () => {
          const newId = createWorkspaceFromLayout(layout.id, t);
          if (newId) selectWorkspace(newId);
          onClose();
        },
      });
    }

    // Category: Workspaces — switch to each workspace by name
    for (const ws of workspaces) {
      const isCurrent = ws.id === activeWorkspaceId;
      const currentSuffix = isCurrent ? ` (${t('palette.current')})` : '';
      items.push({
        id: `workspace:${ws.id}`,
        label: `${workspaceLabels.get(ws.id) ?? ws.title}${currentSuffix}`,
        category: t('palette.category.workspaces'),
        action: () => {
          selectWorkspace(ws.id);
          onClose();
        },
      });
    }

    return items;
  }, [
    shortcuts, workspaces, workspaceLabels, activeWorkspaceId, selectWorkspace, handlers, onClose, focusedPaneId, t,
    appearancePrefs, notifications,
    savedLayouts, createWorkspaceFromLayout, requestLayoutSave,
  ]);

  // Filter based on query
  const filteredItems = useMemo(() => {
    return allItems.filter((item) => fuzzyMatch(query, item.label) || fuzzyMatch(query, item.category));
  }, [allItems, query]);

  // Reset selection when filter changes
  useEffect(() => {
    setSelectedIndex(0);
    setNotice(null);
  }, [query]);

  // Scroll selected item into view
  useEffect(() => {
    if (!listRef.current) return;
    const selected = listRef.current.querySelector('.command-palette__item--selected');
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(0, Math.min(i + 1, filteredItems.length - 1)));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const item = filteredItems[selectedIndex];
      if (item) item.action();
    }
  };

  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  return (
    <div className="command-palette-overlay" data-browser-cover onMouseDown={handleOverlayClick}>
      <div className="command-palette">
        <input
          ref={inputRef}
          className="command-palette__input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('palette.placeholder')}
        />
        <div className={notice ? 'command-palette__empty' : undefined} role="status">{notice}</div>
        <div className="command-palette__results" ref={listRef}>
          {filteredItems.length === 0 ? (
            <div className="command-palette__empty">{t('palette.empty')}</div>
          ) : (
            filteredItems.map((item, index) => (
              <div
                key={item.id}
                className={`command-palette__item${index === selectedIndex ? ' command-palette__item--selected' : ''}`}
                onMouseDown={() => item.action()}
                onMouseEnter={() => setSelectedIndex(index)}
              >
                <span className="command-palette__item-label">{item.label}</span>
                <span className="command-palette__item-category">{item.category}</span>
                {item.shortcut && (
                  <span className="command-palette__item-shortcut">{item.shortcut}</span>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
