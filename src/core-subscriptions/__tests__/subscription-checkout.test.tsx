import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { SubscriptionCheckout } from '@/core-subscriptions/components/SubscriptionCheckout';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';

vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/core/lib/i18n/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
const plan: Omit<PlanDefinition, 'providerPrices'> = {
  id: 'membership',
  name: 'Membership',
  description: '',
  priceMonthly: 1299,
  priceYearly: 12000,
  features: {
    maxMembers: 1,
    maxStorageMb: 0,
    customDomain: false,
    apiAccess: false,
    prioritySupport: false,
  },
};
const providers = [
  {
    id: 'stripe',
    name: 'Card',
    description: '',
    enabled: true,
    supportsRecurring: true,
    allowedIntervals: ['monthly', 'yearly'] as ('monthly' | 'yearly')[],
  },
  {
    id: 'crypto',
    name: 'Crypto',
    description: '',
    enabled: true,
    supportsRecurring: false,
    allowedIntervals: ['yearly'] as 'yearly'[],
  },
];
afterEach(cleanup);
it('preselects the requested membership and period without submitting', () => {
  const onCheckout = vi.fn();
  render(
    <SubscriptionCheckout
      plans={[plan, { ...plan, id: 'euro', name: 'Euro', currency: 'EUR' }]}
      providers={providers}
      initialSelection={{ planId: 'euro', interval: 'yearly' }}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  expect(
    screen.getByRole<HTMLSelectElement>('combobox', { name: 'Membership' })
      .value
  ).toBe('euro');
  expect(
    screen.getByRole<HTMLSelectElement>('combobox', { name: 'Billing period' })
      .value
  ).toBe('yearly');
  expect(onCheckout).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Continue to checkout' }));
  expect(onCheckout).toHaveBeenCalledExactlyOnceWith({
    quote: { priceCents: 12000, currency: 'eur', recurring: true },
    planId: 'euro',
    providerId: 'stripe',
    interval: 'yearly',
  });
});
it('requires an explicit alternative when the requested period or membership is unavailable', () => {
  const onCheckout = vi.fn();
  const initialSelection = { planId: plan.id, interval: 'monthly' as const };
  const props = { providers: [providers[1]], pending: false, onCheckout };
  const view = render(
    <SubscriptionCheckout
      {...props}
      plans={[plan]}
      initialSelection={initialSelection}
    />
  );
  const form = screen.getByRole('form', { name: 'Subscription checkout' });
  expect(
    screen.getByRole<HTMLSelectElement>('combobox', { name: 'Billing period' })
      .value
  ).toBe('');
  fireEvent.submit(form);
  view.rerender(
    <SubscriptionCheckout
      {...props}
      plans={[{ ...plan, id: 'other' }]}
      initialSelection={initialSelection}
    />
  );
  expect(
    screen.getByRole<HTMLSelectElement>('combobox', { name: 'Membership' })
      .value
  ).toBe('');
  fireEvent.submit(form);
  expect(onCheckout).not.toHaveBeenCalled();
});
it('submits the displayed price and renewal mode for server comparison with the selected identifiers', () => {
  const onCheckout = vi.fn();
  render(
    <SubscriptionCheckout
      plans={[plan]}
      providers={providers}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  expect(screen.getByRole('option', { name: 'Monthly - $12.99' })).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'Billing period' }), {
    target: { value: 'yearly' },
  });
  expect(onCheckout).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Continue to checkout' }));
  expect(onCheckout).toHaveBeenCalledExactlyOnceWith({
    planId: 'membership',
    quote: { priceCents: 12000, currency: 'usd', recurring: true },
    providerId: 'stripe',
    interval: 'yearly',
  });
});
it('derives a valid interval after switching to a yearly-only provider without an effect or submission', () => {
  const onCheckout = vi.fn();
  render(
    <SubscriptionCheckout
      plans={[plan]}
      providers={providers}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  expect(
    screen.getByText(
      'This membership renews automatically on the selected billing schedule.'
    )
  ).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'Payment method' }), {
    target: { value: 'crypto' },
  });
  expect(screen.queryByRole('option', { name: 'Monthly - $12.99' })).toBeNull();
  expect(
    screen.getByText('This is a one-time payment with no automatic renewal.')
  ).toBeTruthy();
  expect(onCheckout).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Continue to checkout' }));
  expect(onCheckout).toHaveBeenCalledWith({
    planId: 'membership',
    quote: { priceCents: 12000, currency: 'usd', recurring: false },
    providerId: 'crypto',
    interval: 'yearly',
  });
});
it('announces a failed checkout and permits an explicit retry, while pending controls cannot submit', () => {
  const onCheckout = vi.fn(),
    props = {
      plans: [plan],
      providers,
      onCheckout,
      pending: true,
      error: 'Payment processor unavailable',
    };
  const view = render(<SubscriptionCheckout {...props} />);
  expect(screen.getByRole('alert').textContent).toBe(props.error);
  fireEvent.submit(screen.getByRole('form', { name: 'Subscription checkout' }));
  expect(onCheckout).not.toHaveBeenCalled();
  view.rerender(<SubscriptionCheckout {...props} pending={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'Continue to checkout' }));
  expect(onCheckout).toHaveBeenCalledTimes(1);
});
it('does not offer disabled processors, free plans or unsupported billing periods', () => {
  const onCheckout = vi.fn();
  render(
    <SubscriptionCheckout
      plans={[{ ...plan, priceMonthly: 0, priceYearly: 0 }]}
      providers={[
        {
          ...providers[0],
          id: 'disabled',
          name: 'Disabled',
          description: '',
          enabled: false,
          supportsRecurring: true,
        },
      ]}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  expect(screen.getByRole('status').textContent).toBe(
    'Payments are currently unavailable.'
  );
  fireEvent.submit(screen.getByRole('form', { name: 'Subscription checkout' }));
  expect(onCheckout).not.toHaveBeenCalled();
});

it('does not silently exchange an unavailable one-time method for a recurring one after a refresh', () => {
  const onCheckout = vi.fn();
  const view = render(
    <SubscriptionCheckout
      plans={[plan]}
      providers={providers}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  fireEvent.change(screen.getByRole('combobox', { name: 'Payment method' }), {
    target: { value: 'crypto' },
  });
  view.rerender(
    <SubscriptionCheckout
      plans={[plan]}
      providers={providers.slice(0, 1)}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  expect(
    screen.getByRole<HTMLSelectElement>('combobox', { name: 'Payment method' })
      .value
  ).toBe('');
  fireEvent.submit(screen.getByRole('form'));
  expect(onCheckout).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('combobox', { name: 'Payment method' }), {
    target: { value: 'stripe' },
  });
  fireEvent.submit(screen.getByRole('form'));
  expect(onCheckout).toHaveBeenCalledWith(
    expect.objectContaining({
      providerId: 'stripe',
      quote: expect.objectContaining({ recurring: true }),
    })
  );
});
it('keeps the original selection across reordering and blocks missing plans and periods', () => {
  const onCheckout = vi.fn(),
    other = { ...plan, id: 'other', priceMonthly: 8800 };
  const show = (plans: (typeof plan)[], methods = providers) => (
    <SubscriptionCheckout
      plans={plans}
      providers={methods}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  const view = render(show([plan, other]));
  view.rerender(show([other, plan], [...providers].reverse()));
  const selected = (name: string) =>
    screen.getByRole<HTMLSelectElement>('combobox', { name }).value;
  expect(selected('Membership')).toBe(plan.id);
  expect(selected('Payment method')).toBe('stripe');
  fireEvent.change(screen.getByRole('combobox', { name: 'Billing period' }), {
    target: { value: 'yearly' },
  });
  view.rerender(show([{ ...plan, priceYearly: 0 }, other]));
  expect(selected('Billing period')).toBe('');
  fireEvent.submit(screen.getByRole('form'));
  view.rerender(show([other]));
  expect(selected('Membership')).toBe('');
  fireEvent.submit(screen.getByRole('form'));
  expect(onCheckout).not.toHaveBeenCalled();
});
it('requires a new choice after a price or renewal mode changes under the same identifiers', () => {
  const onCheckout = vi.fn();
  const view = render(
    <SubscriptionCheckout
      plans={[plan]}
      providers={providers}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  for (const [priceMonthly, recurring] of [
    [2500, true],
    [2500, false],
  ] as const) {
    view.rerender(
      <SubscriptionCheckout
        plans={[{ ...plan, priceMonthly }]}
        providers={providers.map((p) => ({
          ...p,
          supportsRecurring: recurring,
        }))}
        pending={false}
        onCheckout={onCheckout}
      />
    );
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', {
        name: 'Billing period',
      }).value
    ).toBe('');
    fireEvent.submit(screen.getByRole('form'));
    expect(onCheckout).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox', { name: 'Billing period' }), {
      target: { value: 'monthly' },
    });
  }
  fireEvent.submit(screen.getByRole('form'));
  expect(onCheckout).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      quote: { priceCents: 2500, currency: 'usd', recurring: false },
    })
  );
});
it('excludes malformed currencies and fractional or out-of-range cents without crashing', () => {
  const onCheckout = vi.fn();
  render(
    <SubscriptionCheckout
      plans={[
        { ...plan, currency: 'bad!', id: 'currency' },
        { ...plan, currency: 'JPY', id: 'yen' },
        { ...plan, currency: 'KWD', id: 'dinar' },
        { ...plan, priceMonthly: 1.5, priceYearly: 2147483648 },
      ]}
      providers={providers}
      pending={false}
      onCheckout={onCheckout}
    />
  );
  fireEvent.submit(screen.getByRole('form'));
  expect(onCheckout).not.toHaveBeenCalled();
});
