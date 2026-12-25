import { TicketSearch } from '../../components/TicketSearch';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  isError: false,
  data: {
    items: [{ id: 'one', subject: 'Test ticket', createdAt: '2026-01-01' }],
    nextCursor: 'two',
  },
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: { support: { searchTickets: { useMutation: () => state } } },
}));
vi.mock('@/config/routes', () => ({
  adminPanel: { settingsSupportDetail: (id: string) => '/support/' + id },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.isError = false;
});
it('searches explicitly, keeps identities out of links, resets on edit and hides stale results', () => {
  const view = render(<TicketSearch />);
  fireEvent.click(screen.getByText('Search tickets'));
  const field = screen.getByRole('searchbox');
  fireEvent.change(field, { target: { value: ' staff@example.test ' } });
  expect(state.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect(state.mutate).toHaveBeenCalledWith({
    query: 'staff@example.test',
    cursor: undefined,
  });
  expect(screen.getByRole('link').getAttribute('href')).toBe('/support/one');
  fireEvent.click(screen.getByText('Next'));
  expect(state.mutate).toHaveBeenLastCalledWith({
    query: 'staff@example.test',
    cursor: 'two',
  });
  fireEvent.click(screen.getByText('Previous'));
  expect(state.mutate).toHaveBeenLastCalledWith({
    query: 'staff@example.test',
    cursor: undefined,
  });
  fireEvent.change(field, { target: { value: 'xy' } });
  expect(state.reset).toHaveBeenCalledTimes(2);
  expect(
    screen.getByRole('button', { name: 'Search' }).hasAttribute('disabled')
  ).toBe(true);
  state.isError = true;
  view.rerender(<TicketSearch />);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByText('Close ticket search'));
  expect(screen.queryByRole('searchbox')).toBeNull();
});
