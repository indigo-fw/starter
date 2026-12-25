import { PaymentHelp } from '../components/PaymentHelp';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const installed = vi.hoisted(() => [] as string[]);
vi.mock('@/generated/module-nav', () => ({ INSTALLED_MODULE_IDS: installed }));
vi.mock('next-intl', () => ({ useLocale: () => 'de' }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (s: string) => s,
}));
afterEach(() => {
  installed.length = 0;
  cleanup();
});
it('only links to an installed support form and carries the payment topic alone', () => {
  const view = render(<PaymentHelp />);
  expect(screen.queryByRole('link')).toBeNull();
  installed.push('core-support');
  view.rerender(<PaymentHelp />);
  expect(
    screen
      .getByRole('link', { name: 'Get help with a payment' })
      .getAttribute('href')
  ).toBe('/de/account/support/new?topic=payment');
});
