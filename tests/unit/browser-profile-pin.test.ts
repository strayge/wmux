// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pinBrowserProfile, useKeepRendering } from '../../src/renderer/utils/browser-keep-rendering';
import { hibernationDelayMs } from '../../src/renderer/utils/browser-hibernation';

it('pins an auth opener across remounts until its last popup closes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  let root = createRoot(element);
  let active = false;
  function Probe() {
    active = useKeepRendering('surf-popup-pin');
    return null;
  }
  await act(async () => { root.render(createElement(Probe)); });
  await act(async () => {
    pinBrowserProfile('surf-popup-pin', true);
    pinBrowserProfile('surf-popup-pin', true);
    pinBrowserProfile('surf-popup-pin', false);
  });
  expect(active).toBe(true);
  expect(hibernationDelayMs({ minutes: 1, visible: false, keepRendering: active })).toBeNull();
  await act(async () => { root.unmount(); });
  root = createRoot(element);
  await act(async () => { root.render(createElement(Probe)); });
  expect(active).toBe(true);
  await act(async () => { pinBrowserProfile('surf-popup-pin', false); });
  expect(active).toBe(false);
  await act(async () => { root.unmount(); });
  vi.unstubAllGlobals();
});
