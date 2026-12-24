import { expect, it, vi } from 'vitest';
import { paneOfGuest } from '../../src/renderer/utils/guest-pane';

function slot(id: string | null, paneId: string | null) {
  return {
    getAttribute: (name: string) => name === 'data-browser-guest-id' ? id : null,
    closest: (selector: string) => selector === '[data-pane-id]' && paneId ? { getAttribute: () => paneId } : null,
  };
}
const root = (slots: unknown[]) => ({ querySelectorAll: vi.fn(() => slots) });

it('finds the pane hosting the native guest by its slot data attribute', () => {
  const host = root([slot('4', 'pane-a'), slot('5', 'pane-b')]);
  expect(paneOfGuest(5, host)).toBe('pane-b');
  expect(host.querySelectorAll).toHaveBeenCalledWith('[data-browser-guest-id]');
});

it('ignores unattached slots and malformed or partial guest ids', () => {
  expect(paneOfGuest(5, root([slot(null, 'pane-a'), slot('5x', 'pane-a'), slot('50', 'pane-a'), slot('5', 'pane-b')]))).toBe('pane-b');
});

it('answers null for an absent guest or a slot outside a pane', () => {
  expect(paneOfGuest(9, root([slot('4', 'pane-a')]))).toBeNull();
  expect(paneOfGuest(4, root([slot('4', null)]))).toBeNull();
});
