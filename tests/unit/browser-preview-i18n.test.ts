import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('../../src/renderer/store', () => ({
  useStore: (selector: (state: unknown) => unknown) => selector({ language: 'fr', localeRevision: 0 }),
}));
vi.mock('../../src/renderer/components/Browser/browser-preview-state', () => ({
  useBrowserPreviews: (selector: (state: unknown) => unknown) => selector({
    previews: { 'ws-test': { id: 'preview-test', revision: 1, url: 'wmux-preview://test/index.html' } },
  }),
}));
import BrowserPanelDisplay from '../../src/renderer/components/Browser/BrowserPanelDisplay';
import { makeT } from '../../src/renderer/i18n/core';

it('uses the active language for preview chrome with English fallback for new keys', () => {
  const html = renderToStaticMarkup(React.createElement(BrowserPanelDisplay, {
    workspaceId: 'ws-test', visible: true, children: 'Normal browser',
  }));
  expect(html).not.toContain('Normal browser');
  expect(html).toContain('>Actualiser</button>');
  expect(html).toContain('Local preview');
  expect(renderToStaticMarkup(React.createElement(BrowserPanelDisplay, {
    workspaceId: 'ws-other', visible: true, children: 'Normal browser',
  }))).toBe('Normal browser');
  expect(makeT('fr')('browser.preview.loadFailed')).toBe('Preview could not be loaded. Use Reload to retry.');
});
