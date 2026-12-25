import { PricingToggle } from '../PricingToggle';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/translations', () => ({
  useTranslations: () => (text: string) => text,
}));
afterEach(cleanup);
const plans = [
  {
    id: 'free',
    name: 'Free',
    description: 'Try it',
    priceMonthly: 'USD 0.00',
    priceYearly: 'USD 0.00',
    features: [],
    cta: 'Start',
  },
  {
    id: 'eur',
    name: 'EUR membership',
    description: 'Companion membership',
    priceMonthly: 'EUR 19.99',
    priceQuarterly: 'EUR 39.99',
    priceYearly: 'EUR 69.99',
    features: [],
    cta: 'Choose',
  },
];
it('shows the configured quarter and passes its interval to registration', () => {
  render(
    <PricingToggle
      plans={plans}
      registerHref="/register"
      intervalLabels={{
        monthly: '30 days',
        quarterly: '90 days',
        yearly: '365 days',
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '90 days' }));
  expect(screen.getByText('EUR 39.99')).toBeTruthy();
  expect(
    screen.getByRole('link', { name: 'Choose' }).getAttribute('href')
  ).toBe('/register?plan=eur&interval=quarterly');
  expect(screen.getByText('USD 0.00')).toBeTruthy();
  expect(screen.queryByText(/Save ~17%/)).toBeNull();
});
it('does not offer an absent quarterly price', () => {
  render(
    <PricingToggle
      plans={plans.map((plan) => ({ ...plan, priceQuarterly: undefined }))}
      registerHref="/register"
    />
  );
  expect(screen.queryByRole('button', { name: 'Quarterly' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Yearly' }));
  expect(screen.getByText('EUR 69.99')).toBeTruthy();
});
