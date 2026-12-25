import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChurnedSubscriptionsTable } from '@/app/dashboard/(panel)/settings/billing/components/ChurnedSubscriptionsTable';
import { SubscriptionsTable } from '@/app/dashboard/(panel)/settings/billing/components/SubscriptionsTable';

const fixture = vi.hoisted(() => ({ denied: false, filter: false }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (s: string) => s,
}));
vi.mock('@/lib/trpc/client', () => {
  const query = {
    useQuery: (input: { erasureReview?: boolean }) => {
      fixture.filter = Boolean(input.erasureReview);
      return {
        data: {
          results: [
            {
              id: 'one',
              orgName: 'Private account',
              erasureReview: fixture.filter,
              erasureRequestedAt: fixture.filter
                ? '2026-12-20T14:00:00.000000Z'
                : null,
              organizationId: 'org',
              planId: 'pro',
              status: 'unpaid',
              providerId: 'synthetic',
            },
          ],
          total: 1,
          totalPages: 1,
          typeCounts: { unpaid: 1 },
        },
        isLoading: false,
        isError: fixture.denied,
        error: fixture.denied ? { message: 'raw private lookup' } : null,
      };
    },
  };
  return {
    trpc: { billing: { listSubscriptions: query, listChurned: query } },
  };
});
beforeEach(() => {
  fixture.denied = false;
});
afterEach(cleanup);
it.each([SubscriptionsTable, ChurnedSubscriptionsTable])(
  'hides the last account and filter after losing access in %s',
  (Table) => {
    const view = render(<Table />);
    expect(screen.getByText('Private account')).toBeTruthy();
    expect(screen.getByText('org')).toBeTruthy();
    expect(screen.getByRole('region').tabIndex).toBe(0);
    expect(
      screen.queryByText(
        /Churn Date|Churned Subscriptions|Active Subscriptions/
      )
    ).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/Search/), {
      target: { value: 'private search' },
    });
    fixture.denied = true;
    view.rerender(<Table />);
    expect(screen.queryByText('Private account')).toBeNull();
    expect(screen.queryByDisplayValue('private search')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(
      'Payment review is unavailable.'
    );
    expect(screen.queryByText('raw private lookup')).toBeNull();
  }
);

it.each([SubscriptionsTable, ChurnedSubscriptionsTable])(
  'shows processor follow-up with the local subscription id and clears it on denial in %s',
  (Table) => {
    const view = render(<Table />);
    const toggle = screen.getByRole('checkbox', {
      name: /Review billing after account deletion/,
    });
    expect(fixture.filter).toBe(false);
    expect(
      screen.queryByText(
        'Check recurring payments with the provider. Local status alone cannot confirm cancellation.'
      )
    ).toBeNull();
    fireEvent.click(toggle);
    expect(fixture.filter).toBe(true);
    expect(screen.getByText('one')).toBeTruthy();
    expect(screen.getByText('2026-12-20 UTC')).toBeTruthy();
    expect(
      screen.getByText(
        'Check recurring payments with the provider. Local status alone cannot confirm cancellation.'
      )
    ).toBeTruthy();
    fixture.denied = true;
    view.rerender(<Table />);
    expect(screen.queryByText('one')).toBeNull();
    expect(
      screen.queryByText(
        'Check recurring payments with the provider. Local status alone cannot confirm cancellation.'
      )
    ).toBeNull();
  }
);
