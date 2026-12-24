// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Tutorial from '../../src/renderer/components/Tutorial/Tutorial';
import Titlebar from '../../src/renderer/components/Titlebar/Titlebar';
import WorkspaceSettings from '../../src/renderer/components/Settings/WorkspaceSettings';
import { formatBinding } from '../../src/renderer/components/Settings/KeyboardSettings';
import { DICTIONARIES, SUPPORTED_LANGUAGES } from '../../src/renderer/i18n';
import { useStore } from '../../src/renderer/store';
import { defaultShortcutsForPlatform } from '../../src/renderer/store/settings-slice';

vi.mock('../../src/renderer/components/Titlebar/NotificationBell', () => ({ default: () => null }));
vi.mock('../../src/renderer/components/Titlebar/UpdateBadge', () => ({ default: () => null }));
vi.mock('../../src/renderer/components/Titlebar/KeepAwakeMenu', () => ({ default: () => null }));
vi.mock('../../src/renderer/components/Titlebar/DictationButton', () => ({ default: () => null }));
vi.mock('../../src/renderer/components/Titlebar/WindowControls', () => ({
  default: () => null,
  useIsFramelessWindow: () => false,
}));
vi.mock('../../src/renderer/hooks/useKeepAwake', () => ({
  useKeepAwake: () => ({ state: { mode: 'off', preventDisplaySleep: false } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.defineProperty(window, 'wmux', {
    configurable: true,
    value: { system: { platform: 'win32', getShells: vi.fn().mockResolvedValue([]) } },
  });
  useStore.setState({ language: 'en', shortcuts: defaultShortcutsForPlatform('win32') });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, 'wmux');
  localStorage.clear();
});

function nextStep(): void {
  act(() => host.querySelector<HTMLButtonElement>('.tutorial-btn--primary')!.click());
}

function chips(): string[] {
  return [...host.querySelectorAll('.tutorial-shortcut')].map((chip) => chip.textContent!);
}

describe('desktop tutorial guidance', () => {
  it.each(['win32', 'darwin'])('uses configured %s shortcuts throughout the tutorial', (platform) => {
    const shortcuts = defaultShortcutsForPlatform(platform);
    useStore.setState({ shortcuts });
    act(() => root.render(createElement(Tutorial, { onClose: vi.fn() })));
    const steps = [
      [shortcuts.newWorkspace, shortcuts.toggleSidebar],
      [shortcuts.splitRight, shortcuts.splitDown, shortcuts.toggleZoom],
      [shortcuts.newSurface, shortcuts.closeSurfaceOrPane],
      [shortcuts.openBrowser],
      [shortcuts.jumpToUnread],
      [shortcuts.openSettings, shortcuts.commandPalette],
    ];
    for (const bindings of steps) {
      nextStep();
      expect(chips()).toEqual(bindings.map(formatBinding));
      expect(host.querySelector('.tutorial-body')!.textContent).not.toMatch(/Ctrl|Cmd|Windows/);
    }
    expect(host.querySelector('.tutorial-body')!.textContent).toContain('Settings → Help');
    expect(formatBinding(shortcuts.nextSurface)).toBe('Ctrl+Tab');
  });

  it('updates remapped chips and omits disabled bindings', () => {
    act(() => root.render(createElement(Tutorial, { onClose: vi.fn() })));
    nextStep();
    act(() => useStore.setState({
      shortcuts: {
        ...useStore.getState().shortcuts,
        newWorkspace: { key: 'y', alt: true },
        toggleSidebar: { key: '' },
      },
    }));
    expect(chips()).toEqual(['Alt+Y']);
  });
});

describe('desktop settings guidance', () => {
  it.each(['win32', 'darwin'])('formats the %s settings tooltip and directory example', async (platform) => {
    window.wmux.system.platform = platform as 'win32' | 'darwin';
    useStore.setState({ language: 'fr', shortcuts: defaultShortcutsForPlatform(platform) });
    const onSettingsClick = vi.fn();
    act(() => root.render(createElement(Titlebar, {
      sidebarVisible: true,
      onToggleSidebar: vi.fn(),
      notifications: [],
      workspaceNames: new Map(),
      notificationPanelOpen: false,
      onToggleNotificationPanel: vi.fn(),
      onNotificationJump: vi.fn(),
      onMarkAllNotificationsRead: vi.fn(),
      onSettingsClick,
    })));
    const settings = () => [...host.querySelectorAll('button')].find((button) => button.title.startsWith('Paramètres'))!;
    expect(settings().title).toBe(`Paramètres (${platform === 'darwin' ? 'Cmd' : 'Ctrl'}+,)`);
    act(() => useStore.setState({ shortcuts: { ...useStore.getState().shortcuts, openSettings: { key: 's', alt: true } } }));
    expect(settings().title).toBe('Paramètres (Alt+S)');
    act(() => useStore.setState({ shortcuts: { ...useStore.getState().shortcuts, openSettings: { key: '' } } }));
    expect(settings().title).toBe('Paramètres');
    await act(async () => root.render(createElement(WorkspaceSettings)));
    const cwd = host.querySelector<HTMLInputElement>('input[placeholder*="projects"]')!;
    expect(cwd.placeholder).toContain(platform === 'darwin' ? '~/projects' : '~\\projects');
    expect(cwd.placeholder).not.toContain('{example}');
    expect(host.textContent).toContain('agent-detection');
    expect(host.textContent).not.toContain('%APPDATA%');
  });
});

describe('localized desktop guidance', () => {
  it.each(SUPPORTED_LANGUAGES)('%s supplies platform-neutral guidance and the cwd placeholder', (language) => {
    const strings = DICTIONARIES[language];
    const keys = [
      'titlebar.settings',
      'tutorial.step.workspaces.body',
      'tutorial.step.splitPanes.body',
      'tutorial.step.surfaceTabs.body',
      'tutorial.step.browserPanel.body',
      'tutorial.step.notifications.body',
      'tutorial.step.allSet.body',
      'settings.workspacePanel.newWorkspaceHint',
      'settings.workspacePanel.detectAgentScreensHint',
      'settings.workspacePanel.defaultCwdPlaceholder',
    ] as const;
    for (const key of keys) {
      expect(strings[key], `${language}: ${key}`).toBeTruthy();
      expect(strings[key], `${language}: ${key}`).not.toMatch(/Ctrl|Strg|Windows|%APPDATA%|\(\?\)|（\?）/);
    }
    expect(strings['settings.workspacePanel.defaultCwdPlaceholder']).toContain('{example}');
    expect(strings['settings.workspacePanel.detectAgentScreensHint']).toContain('agent-detection');
    expect(strings['settings.workspacePanel.detectAgentScreensHint']).toContain('wmux detect explain');
    expect(strings['tutorial.step.allSet.body']).toContain(`→ ${strings['settings.tab.help']}`);
  });
});
