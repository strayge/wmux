/// <reference types="vitest/jsdom" />
import { vi } from 'vitest';

// Node's Web Storage global can shadow jsdom's per-suite storage even when
// Node has no backing file. Renderer tests should always use the DOM's store.
vi.stubGlobal('localStorage', typeof jsdom === 'undefined' ? undefined : jsdom.window.localStorage);
