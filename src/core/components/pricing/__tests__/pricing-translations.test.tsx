import type { ReactNode } from 'react';

import { FaqAccordion } from '../FaqAccordion';
import { PricingToggle } from '../PricingToggle';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { IntlClientProvider } from '@/core/lib/i18n/IntlClientProvider';
import { dataTranslations } from '@/core/lib/i18n/translations';

// Keys as the PO to JSON pipeline writes them (dots become @@@).
const GERMAN = {
  General: {
    Monthly: 'Monatlich',
    Yearly: 'Jährlich',
    year: 'Jahr',
    'Billing period': 'Abrechnungszeitraum',
    'Most Popular': 'Am beliebtesten',
    Free: 'Kostenlos',
    'For small teams': 'Für kleine Teams',
    'Unlimited projects': 'Unbegrenzte Projekte',
    'Start Free Trial': 'Kostenlos testen',
    'Can I cancel?': 'Kann ich kündigen?',
    'Yes, at any time@@@': 'Ja, jederzeit.',
  },
};
const german = (children: ReactNode) => (
  <IntlClientProvider locale="de" messages={GERMAN}>
    {children}
  </IntlClientProvider>
);

const _d = dataTranslations('General');
const plans = [
  {
    id: 'pro',
    name: 'Pro',
    description: _d('For small teams'),
    priceMonthly: '$19',
    priceYearly: '$190',
    features: [_d('Unlimited projects'), 'Not in the catalogue'],
    cta: _d('Start Free Trial'),
    popular: true,
  },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders its own labels and marked plan text from the public catalogue', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(german(<PricingToggle plans={plans} registerHref="/register" />));
  expect(
    screen.getByRole('group', { name: 'Abrechnungszeitraum' })
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Monatlich' })).toBeTruthy();
  expect(screen.getByText('Am beliebtesten')).toBeTruthy();
  expect(screen.getByText('Für kleine Teams')).toBeTruthy();
  expect(screen.getByText('Unbegrenzte Projekte')).toBeTruthy();
  // Unmarked or missing text keeps the configured English.
  expect(screen.getByText('Pro')).toBeTruthy();
  expect(screen.getByText('Not in the catalogue')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Jährlich' }));
  expect(screen.getByText('/Jahr')).toBeTruthy();
  expect(
    screen.getByRole('link', { name: 'Kostenlos testen' }).getAttribute('href')
  ).toBe('/register?plan=pro&interval=yearly');
});

it('keeps brand interval labels over the catalogue ones', () => {
  render(
    german(
      <PricingToggle
        plans={plans}
        registerHref="/register"
        intervalLabels={{ monthly: '30 Tage' }}
      />
    )
  );
  expect(screen.getByRole('button', { name: '30 Tage' })).toBeTruthy();
  expect(screen.getByText('/30 Tage')).toBeTruthy();
});

it('renders English outside the provider', () => {
  render(<PricingToggle plans={plans} registerHref="/register" />);
  expect(screen.getByRole('group', { name: 'Billing period' })).toBeTruthy();
  expect(screen.getByText('Most Popular')).toBeTruthy();
  expect(screen.getByText('For small teams')).toBeTruthy();
});

it('translates FAQ questions and answers, including keys with dots', () => {
  render(
    german(
      <FaqAccordion
        faqs={[{ question: 'Can I cancel?', answer: 'Yes, at any time.' }]}
      />
    )
  );
  expect(screen.getByText('Kann ich kündigen?')).toBeTruthy();
  expect(screen.getByText('Ja, jederzeit.')).toBeTruthy();
});

it('fills plan text placeholders with locale-formatted values', () => {
  const messages = {
    General: {
      '{brand} membership ({currency})': '{brand}-Mitgliedschaft ({currency})',
      '{tokens} tokens per month': '{tokens} Token pro Monat',
    },
  };
  const valued = [
    {
      ...plans[0]!,
      name: _d('{brand} membership ({currency})'),
      features: [_d('{tokens} tokens per month')],
      values: { brand: 'Acme', currency: 'EUR', tokens: 12500 },
    },
  ];
  render(
    <IntlClientProvider locale="de" messages={messages}>
      <PricingToggle plans={valued} registerHref="/register" />
    </IntlClientProvider>
  );
  expect(screen.getByText('Acme-Mitgliedschaft (EUR)')).toBeTruthy();
  expect(screen.getByText('12.500 Token pro Monat')).toBeTruthy();
  cleanup();
  render(<PricingToggle plans={valued} registerHref="/register" />);
  expect(screen.getByText('Acme membership (EUR)')).toBeTruthy();
});
