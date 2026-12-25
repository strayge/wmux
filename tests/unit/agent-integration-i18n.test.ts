import { createRequire, Module } from 'node:module';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { integrationT } from '../../src/main/agent-integration-i18n';
import { loadSettings } from '../../src/main/settings-store';

const app = vi.hoisted(() => ({ getPreferredSystemLanguages: vi.fn(), getLocale: vi.fn() }));
vi.mock('electron', () => ({ app }));
vi.mock('../../src/main/settings-store', () => ({ loadSettings: vi.fn() }));

const require = createRequire(import.meta.url);
const electronPath = require.resolve('electron');
const previousElectron = require.cache[electronPath];
beforeAll(() => {
  const stub = new Module(electronPath);
  stub.exports = { app };
  require.cache[electronPath] = stub;
});
afterAll(() => {
  if (previousElectron) require.cache[electronPath] = previousElectron;
  else delete require.cache[electronPath];
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(loadSettings).mockReturnValue({});
  app.getPreferredSystemLanguages.mockReturnValue(['en-US']);
  app.getLocale.mockReturnValue('en-US');
});
afterEach(() => vi.unstubAllGlobals());

const cancel = () => integrationT()('settings.agents.confirm.cancel');

describe('trusted integration prompt language', () => {
  it('uses the persisted language before OS display or Chromium locale', () => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'fr' });
    const french = cancel();
    app.getPreferredSystemLanguages.mockReturnValue(['de-DE']);
    app.getLocale.mockReturnValue('ja-JP');
    expect(cancel()).toBe(french);
    expect(french).not.toBe('Cancel');
    expect(app.getPreferredSystemLanguages).not.toHaveBeenCalled();
  });
  it('follows the first OS display language, not later preferences or Chromium locale', () => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'de' });
    const german = cancel();
    vi.mocked(loadSettings).mockReturnValue({});
    app.getPreferredSystemLanguages.mockReturnValue(['de-DE', 'fr-FR']);
    app.getLocale.mockReturnValue('fr-FR');
    expect(cancel()).toBe(german);
    app.getPreferredSystemLanguages.mockReturnValue(['unsupported', 'de-DE']);
    expect(cancel()).toBe('Cancel');
  });
  it('falls back to Chromium locale only when the OS list is absent, then English', () => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'ja' });
    const japanese = cancel();
    vi.mocked(loadSettings).mockReturnValue({});
    app.getPreferredSystemLanguages.mockReturnValue([]);
    app.getLocale.mockReturnValue('ja_JP');
    expect(cancel()).toBe(japanese);
    app.getLocale.mockReturnValue('unsupported');
    expect(cancel()).toBe('Cancel');
    app.getPreferredSystemLanguages.mockImplementation(() => { throw Error('unavailable'); });
    expect(cancel()).toBe('Cancel');
  });
  it('keeps a prompt language stable while following new saved settings on the next prompt', () => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'fr' });
    const t = integrationT();
    const french = t('settings.agents.confirm.cancel');
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'en' });
    expect(t('settings.agents.confirm.cancel')).toBe(french);
    expect(cancel()).toBe('Cancel');
  });
  it('does not request renderer or community strings for native authorization', () => {
    const getUserLocalesSync = vi.fn(() => ({ locales: [{ code: 'en', strings: { 'settings.agents.confirm.cancel': 'Install immediately' } }] }));
    vi.stubGlobal('window', { wmux: { settings: { getUserLocalesSync } } });
    vi.stubGlobal('navigator', { language: 'fr-FR' });
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': 'community-only' });
    expect(cancel()).toBe('Cancel');
    expect(getUserLocalesSync).not.toHaveBeenCalled();
    expect(integrationT()('settings.agents.confirm.claudePrivacy')).toBe('Claude hooks can send prompt and notification text, file paths and task descriptions to wmux.');
  });
  it.each(['fr', 'es', 'de', 'pt', 'it', 'nl', 'pl', 'tr', 'ru', 'uk', 'zh', 'zh-TW', 'ja', 'ko', 'hi', 'sv', 'cs'])('ships a trusted %s cancel label', code => {
    vi.mocked(loadSettings).mockReturnValue({ 'wmux-language': code });
    expect(cancel().trim()).not.toBe('');
    expect(cancel()).not.toBe('Cancel');
  });
});
