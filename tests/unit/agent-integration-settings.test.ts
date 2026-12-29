// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AgentIntegrationSettings from '../../src/renderer/components/Settings/AgentIntegrationSettings';
import { useStore } from '../../src/renderer/store';
import { normalizeAgentPreferences } from '../../src/shared/agent-integrations';

let host: HTMLDivElement;
let root: Root;
const integration = { inspect: vi.fn(), configure: vi.fn(), change: vi.fn() };
const workspacePrefs = useStore.getState().workspacePrefs;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('wmux', { integration });
  useStore.setState({ language: 'en', agentPreferences: normalizeAgentPreferences(undefined), workspacePrefs });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('persists shared native display choices independently of agent installations', async () => {
  integration.inspect.mockResolvedValueOnce([]);
  const settings = { set: vi.fn() };
  vi.stubGlobal('wmux', { integration, settings });
  const initial = useStore.getState().nativeDisplayPrefs;
  try {
    await act(async () => root.render(createElement(AgentIntegrationSettings)));
    const [tools, thinking] = host.querySelectorAll('select');
    expect([tools.value, thinking.value]).toEqual(['standard', 'collapsed']);
    for (const [select, value] of [[tools, 'compact'], [thinking, 'hidden']] as const) {
      select.value = value;
      act(() => { select.dispatchEvent(new Event('change', { bubbles: true })); });
    }
    const expected = { toolDisplay: 'compact', thinkingVisibility: 'hidden' };
    expect(useStore.getState().nativeDisplayPrefs).toEqual(expected);
    expect(settings.set).toHaveBeenLastCalledWith('wmux-native-display-prefs', expected);
    expect(integration.configure).not.toHaveBeenCalled();
    expect(integration.change).not.toHaveBeenCalled();
  } finally {
    act(() => useStore.setState({ nativeDisplayPrefs: initial }));
    localStorage.removeItem('wmux-native-display-prefs');
  }
});

it('shows wmux-only defaults and file actions together without listing ordinary paths', async () => {
  integration.inspect.mockResolvedValueOnce([
    { id: 'pi', name: 'Pi', available: true, status: { state: 'absent', paths: ['/pi/extension.js'] }, instructions: { state: 'absent', paths: ['/pi/AGENTS.md'] } },
    { id: 'claude', name: 'Claude Code', available: true, status: { state: 'absent', paths: ['/claude/settings.json'] }, instructions: { state: 'absent', paths: ['/claude/CLAUDE.md'] } },
    { id: 'opencode', name: 'OpenCode', available: true, status: { state: 'conflict', paths: ['/plugin/wmux.js'] } },
  ]);
  await act(async () => root.render(createElement(AgentIntegrationSettings)));
  expect(host.querySelectorAll('.agent-config > label input')).toHaveLength(1);
  const pi = host.querySelector('input[aria-label="Native Pi wmux instructions · Pi"]')!.closest('details')!;
  expect(pi.querySelectorAll('input')).toHaveLength(2);
  expect(host.textContent).not.toContain('Enhanced terminal status');
  expect(host.querySelector('details details')).toBeNull();
  expect(pi.querySelector('summary')?.textContent).toContain('wmux only');
  expect(pi.querySelectorAll('input:checked')).toHaveLength(1);
  expect(pi.querySelectorAll('button:enabled')).toHaveLength(2);
  expect(pi.querySelector('button:disabled')).toBeNull();
  const claude = host.querySelector('input[aria-label="Enhanced status · Claude Code"]:checked')!.closest('details')!;
  expect(claude.querySelector('button:disabled')?.getAttribute('aria-label')).toContain('Status hooks');
  expect(claude.querySelector('button:enabled')?.getAttribute('aria-label')).toContain('Agent instructions');
  expect(host.textContent).not.toMatch(/\/pi\/|\/claude\//);
  expect(host.textContent).toContain('/plugin/wmux.js');
  const resume = pi.querySelector<HTMLInputElement>('input[aria-label="Resume terminal sessions on workspace restore · Pi"]')!;
  act(() => resume.click());
  expect(useStore.getState().workspacePrefs.restorePiSessions).toBe(true);
  expect(integration.configure).not.toHaveBeenCalled();
  expect(integration.change).not.toHaveBeenCalled();
  await act(async () => pi.querySelector<HTMLButtonElement>('button[aria-label="Install… Pi · Agent instructions"]')!.click());
  expect(integration.change).toHaveBeenCalledExactlyOnceWith('pi', 'instructions', true);
});

it('explains how to replace an older note without triggering a migration', async () => {
  integration.inspect.mockResolvedValueOnce([{
    id: 'pi', name: 'Pi', available: true,
    instructions: { state: 'installed', updateAvailable: true, paths: ['/pi/extension.js'] },
  }]);
  await act(async () => root.render(createElement(AgentIntegrationSettings)));
  const pi = host.querySelector('input[aria-label^="Native Pi wmux instructions"]')!.closest('details')!;
  expect(pi.querySelector('summary')?.textContent).toContain('Update available');
  expect(pi.textContent).toContain('Remove… → Install…');
  expect(integration.change).not.toHaveBeenCalled();
});

it('drops retired terminal status without resetting the saved Native Pi preference', () => {
  expect(normalizeAgentPreferences(undefined)).toEqual({ automaticStatus: true, piInstructions: true, claudeStatus: true });
  expect(normalizeAgentPreferences({ piStatus: true, piInstructions: false })).toEqual({ automaticStatus: true, piInstructions: false, claudeStatus: true });
});

it.each([undefined, 'installed', 'conflict'] as const)('keeps Native Pi instructions usable with inventory state %s', async state => {
  useStore.setState({ agentPreferences: { ...useStore.getState().agentPreferences, piInstructions: false } });
  integration.inspect.mockResolvedValueOnce(state ? [{
    id: 'pi', name: 'Pi', available: true, localIssue: 'Old terminal overlap warning',
    instructions: { state, paths: ['/pi/AGENTS.md'] }, status: { state, paths: ['/pi/extension.js'] },
  }] : []);
  await act(async () => root.render(createElement(AgentIntegrationSettings)));
  const toggle = host.querySelector<HTMLInputElement>('input[aria-label^="Native Pi wmux instructions"]')!;
  expect(toggle.disabled).toBe(false);
  expect(host.textContent).not.toContain('Old terminal overlap warning');
  await act(async () => toggle.click());
  expect(integration.configure).toHaveBeenCalledExactlyOnceWith('piInstructions', true);
  expect(integration.change).not.toHaveBeenCalled();
  const pi = toggle.closest('details')!;
  expect(pi.querySelectorAll('button:enabled')).toHaveLength(state === 'installed' ? 2 : 0);
  if (state === 'conflict') expect(pi.textContent).toContain('Review the file manually');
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
  expect(host.querySelectorAll('input[aria-label^="Resume on workspace restore · "]:enabled')).toHaveLength(6);
  expect(host.querySelector('input[aria-label="Resume terminal sessions on workspace restore · Pi"]:enabled')).not.toBeNull();
  expect(host.querySelector('input[aria-label="Native Pi wmux instructions"]:enabled')).not.toBeNull();
  const codex = host.querySelector<HTMLInputElement>('input[aria-label$="· Codex"]')!;
  act(() => codex.click());
  expect(useStore.getState().workspacePrefs.restoreCodexSessions).toBe(true);
});
