import React from 'react';
import type { WorkspaceInfo } from '../../../shared/types';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import SplitDivider from '../SplitPane/SplitDivider';
import GitPane from './GitPane';

type Panel = NonNullable<WorkspaceInfo['gitPanel']>;
const DEFAULT_HEIGHT = 0.35;

interface Props {
  workspace: WorkspaceInfo;
  active: boolean;
  querySurfaceId: string;
  onClose: () => void;
}

/** A sibling of the entire split tree, so resizing never rewrites pane ratios. */
export default function GitPanel({ workspace, active, querySurfaceId, onClose }: Readonly<Props>) {
  const t = useT();
  const panel = workspace.gitPanel;
  if (!panel) return null;
  const { open, maximized } = panel;
  const height = panel.height ?? DEFAULT_HEIGHT;
  const patch = (change: Partial<Panel>) => {
    useStore.getState().updateWorkspaceMetadata(workspace.id, { gitPanel: { ...panel, ...change } });
  };
  const sizeLabel = maximized ? t('titlebar.restore', 'Restore') : t('titlebar.maximize', 'Maximize');
  const closeLabel = t('titlebar.close', 'Close');

  return <>
    {open && !maximized && <SplitDivider
      direction="vertical"
      onRatioChange={delta => patch({ height: Math.max(0.15, Math.min(0.85, height - delta)) })}
      onDoubleClick={() => patch({ height: DEFAULT_HEIGHT })}
    />}
    <section className="git-panel" aria-label="Git" hidden={!open}
      style={{ height: maximized ? '100%' : `${height * 100}%` }}>
      <div className="git-panel__actions">
        <button type="button" title={sizeLabel} aria-label={sizeLabel} onClick={() => patch({ maximized: !maximized })}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
            <path d={maximized ? 'M5 5V2h9v9h-3 M2 5h9v9H2z' : 'M2 2h12v12H2z'} />
          </svg>
        </button>
        <button type="button" title={closeLabel} aria-label={closeLabel} onClick={onClose}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d="M3 3l10 10M13 3L3 13" />
          </svg>
        </button>
      </div>
      <GitPane surfaceId={`git-panel-${workspace.id}`} querySurfaceId={querySurfaceId}
        paused={!open || !active} cwd={panel.cwd ?? workspace.cwd} surface={panel} onPatch={patch} />
    </section>
  </>;
}
