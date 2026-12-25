import { SavedCards } from '../components/SavedCards';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const cards = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (key: string) => key,
}));
vi.mock('@/lib/trpc/client', () => {
  const useMutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    trpc: {
      billing: {
        card: {
          saved: { useQuery: () => ({ ...cards, isFetching: false }) },
          setDefault: { useMutation },
          remove: { useMutation },
        },
      },
    },
  };
});
const card = { id: 'one', brand: 'Visa', last4: '1111', isDefault: false };
const notice = /still uses the card you saved earlier/;
afterEach(cleanup);

it('says that renewals use an earlier card and offers the listed one', () => {
  cards.data = [card];
  render(<SavedCards renews />);
  expect(screen.getByRole('status').textContent).toMatch(notice);
  expect(screen.getByText('Set as default')).toBeTruthy();
  expect(screen.queryByText('Default')).toBeNull();
  fireEvent.click(screen.getByLabelText('Remove card {card}'));
  expect(screen.queryByText(/renewals are charged to it/)).toBeNull();
});

it('stays quiet when a listed card is charged or nothing renews', () => {
  cards.data = [{ ...card, isDefault: true }];
  const page = render(<SavedCards renews />);
  expect(screen.queryByText(notice)).toBeNull();
  fireEvent.click(screen.getByLabelText('Remove card {card}'));
  expect(screen.getByText(/renewals are charged to it/)).toBeTruthy();
  cards.data = [card];
  page.rerender(<SavedCards renews={false} />);
  expect(screen.queryByText(notice)).toBeNull();
});
