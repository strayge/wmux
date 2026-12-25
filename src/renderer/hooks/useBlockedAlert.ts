/**
 * Flash the taskbar button when an agent starts waiting on the user.
 *
 * Lives in App rather than in the roster banner, which was the obvious home and
 * the wrong one: the banner is inside the sidebar, so collapsing the sidebar
 * (Ctrl+B) would unmount it and silently turn the alert off. The alert has to
 * outlive every piece of UI it reports on.
 *
 * Driven by store changes, not by a timer: blocked state only moves when a
 * report or a detection lands, and both re-render.
 */
import { useEffect, useRef } from 'react';
import { useStore } from '../store';
import { rollupAgents } from '../store/agent-rollup';
import { blockedAlertTransition } from '../store/blocked-alert';

export function useBlockedAlert(enabled: boolean): void {
  const workspaces = useStore((s) => s.workspaces);
  const agentStates = useStore((s) => s.agentStates);
  const agentDetections = useStore((s) => s.agentDetections);
  const previous = useRef(new Set<string>());
  const silenced = useRef(new Set<string>());

  useEffect(() => {
    const { blocked } = rollupAgents(workspaces, agentStates, Date.now(), {}, agentDetections);
    // Unmuting a still-blocked tab must not replay its old alert. Forget the
    // suppression as soon as the block clears, without hiding it in the roster.
    const next = new Set<string>();
    const quiet = new Set<string>();
    for (const { surfaceId, notificationsMuted } of blocked) {
      if (notificationsMuted === true || silenced.current.has(surfaceId)) quiet.add(surfaceId);
      else if (enabled) next.add(surfaceId);
    }
    silenced.current = quiet;
    const transition = blockedAlertTransition(previous.current, next);
    previous.current = next;

    if (transition === 'flash') window.wmux?.window?.flash?.(true);
    else if (transition === 'clear') window.wmux?.window?.flash?.(false);
  }, [enabled, workspaces, agentStates, agentDetections]);
}
