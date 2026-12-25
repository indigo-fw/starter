import { TokenPackCard, formatPackPrice } from '../TokenPackCard';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { IntlClientProvider } from '@/core/lib/i18n/IntlClientProvider';

// Plural entries compile to ICU with a count argument (see po-parse.mjs).
const GERMAN = {
  General: {
    '{tokens} tokens ({currency})': '{tokens} Token ({currency})',
    '%d token': '{count, plural, one {# Token} other {# Token}}',
    'A quick top-up': 'Schnell aufladen',
    'Most popular': 'Am beliebtesten',
  },
};
const pack = {
  id: 'tokens-1000-eur',
  name: '1,000 tokens (EUR)',
  displayName: '{tokens} tokens ({currency})',
  displayValues: { tokens: 1000, currency: 'EUR' },
  description: 'A quick top-up',
  tokens: 1000,
  priceCents: 990,
  currency: 'EUR',
  popular: true,
};

afterEach(cleanup);

it('translates the heading, count and description in the page locale', () => {
  render(
    <IntlClientProvider locale="de" messages={GERMAN}>
      <TokenPackCard pack={pack} action={<button>Buy</button>} />
    </IntlClientProvider>
  );
  expect(screen.getByRole('heading').textContent).toBe('1.000 Token (EUR)');
  expect(screen.getByText('1.000 Token')).toBeTruthy();
  expect(screen.getByText('Schnell aufladen')).toBeTruthy();
  expect(screen.getByText('Am beliebtesten')).toBeTruthy();
});

it('keeps the plain name when no display text is given', () => {
  render(
    <TokenPackCard
      pack={{
        ...pack,
        displayName: undefined,
        displayValues: undefined,
        tokens: 1,
      }}
      action={null}
    />
  );
  expect(screen.getByRole('heading').textContent).toBe('1,000 tokens (EUR)');
  expect(screen.getByText('1 token')).toBeTruthy();
});

it('shows exact cents and preserves the USD default', () => {
  expect(formatPackPrice(900)).toBe('$9');
  expect(formatPackPrice(950, 'usd')).toBe('$9.50');
  expect(formatPackPrice(990, 'eur').replace(/\s/g, ' ')).toBe('EUR 9.90');
});
it.each([
  { currency: 'bad!' },
  { currency: 'JPY' },
  { currency: 'BHD' },
  { currency: '' },
  { priceCents: 0 },
  { priceCents: 1.9 },
  { priceCents: 2147483648 },
  { tokens: 0 },
  { tokens: 1.1 },
  { tokens: 2147483648 },
])('offers no payment for unsupported terms %j', (change) => {
  const view = render(
    <TokenPackCard
      pack={{ ...pack, ...change }}
      action={<button>Buy</button>}
    />
  );
  expect(view.container.textContent).toBe('');
  expect(screen.queryByRole('button')).toBeNull();
});
