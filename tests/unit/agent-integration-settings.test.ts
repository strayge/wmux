// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AgentIntegrationSettings from '../../src/renderer/components/Settings/AgentIntegrationSettings';
import { useStore } from '../../src/renderer/store';

let host: HTMLDivElement;
let root: Root;
const integration = { inspect: vi.fn(), configure: vi.fn(), change: vi.fn() };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('wmux', { integration });
  useStore.setState({ language: 'en' });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('shows wmux-only defaults and file actions together without listing ordinary paths', async () => {
  integration.inspect.mockResolvedValueOnce([
    { id: 'pi', name: 'Pi', available: true, status: { state: 'absent', paths: ['/pi/extension.js'] } },
    { id: 'claude', name: 'Claude Code', available: true, status: { state: 'absent', paths: ['/claude/settings.json'] }, instructions: { state: 'absent', paths: ['/claude/CLAUDE.md'] } },
    { id: 'opencode', name: 'OpenCode', available: true, status: { state: 'conflict', paths: ['/plugin/wmux.js'] } },
  ]);
  await act(async () => root.render(createElement(AgentIntegrationSettings)));
  expect(host.querySelectorAll('.agent-config > label input')).toHaveLength(1);
  const pi = host.querySelector('input[aria-label="Enhanced terminal status · Pi"]')!.closest('details')!;
  expect(pi.querySelectorAll('input')).toHaveLength(3);
  expect(host.querySelector('details details')).toBeNull();
  expect(pi.querySelector('summary')?.textContent).toContain('wmux only');
  expect(pi.querySelectorAll('input:checked')).toHaveLength(2);
  expect(pi.querySelector('button:disabled')).not.toBeNull();
  const claude = host.querySelector('input[aria-label="Enhanced status · Claude Code"]:checked')!.closest('details')!;
  expect(claude.querySelector('button:disabled')?.getAttribute('aria-label')).toContain('Status hooks');
  expect(claude.querySelector('button:enabled')?.getAttribute('aria-label')).toContain('Agent instructions');
  expect(host.textContent).not.toMatch(/\/pi\/|\/claude\//);
  expect(host.textContent).toContain('/plugin/wmux.js');
  const resume = pi.querySelector<HTMLInputElement>('input[aria-label="Resume on workspace restore · Pi"]')!;
  act(() => resume.click());
  expect(useStore.getState().workspacePrefs.restorePiSessions).toBe(true);
  expect(integration.configure).not.toHaveBeenCalled();
  expect(integration.change).not.toHaveBeenCalled();
});

it.each(['win32', 'darwin'])('keeps the WSL toggle available despite a local Claude conflict on %s', async platform => {
  vi.stubGlobal('wmux', { integration, system: { platform } });
  const agentPreferences = useStore.getState().agentPreferences;
  useStore.setState({ agentPreferences: { ...agentPreferences, claudeStatus: false } });
  integration.inspect.mockResolvedValueOnce([{ id: 'claude', name: 'Claude Code', available: true, localIssue: 'Existing hooks' }]);
  try {
    await act(async () => root.render(createElement(AgentIntegrationSettings)));
    const toggle = host.querySelector<HTMLInputElement>('input[aria-label="Enhanced status · Claude Code"]')!;
    expect(toggle.disabled).toBe(platform !== 'win32');
  } finally {
    act(() => useStore.setState({ agentPreferences }));
  }
});

it('keeps all resume switches usable even when the file inventory fails', async () => {
  integration.inspect.mockRejectedValueOnce(new Error('unavailable'));
  await act(async () => root.render(createElement(AgentIntegrationSettings)));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelectorAll('input[aria-label^="Resume on workspace restore · "]:enabled')).toHaveLength(7);
  const codex = host.querySelector<HTMLInputElement>('input[aria-label$="· Codex"]')!;
  act(() => codex.click());
  expect(useStore.getState().workspacePrefs.restoreCodexSessions).toBe(true);
});
