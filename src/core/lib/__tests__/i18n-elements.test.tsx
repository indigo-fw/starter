import type { ReactNode } from 'react';

import {
  IntlClientProvider,
  usePublicLocale,
} from '../i18n/IntlClientProvider';
import { slots, withElements } from '../i18n/elements';
import { useBlankTranslations } from '../i18n/translations';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

const GERMAN = {
  General: {
    'I agree to the {terms} and {privacy}':
      'Ich akzeptiere die {terms} und die {privacy}',
    'A confirmation email has been sent to {email}@@@':
      'Eine Bestätigung wurde an {email} gesendet.',
    'Terms of Service': 'Nutzungsbedingungen',
    'Privacy Policy': 'Datenschutzerklärung',
  },
};
const german = (children: ReactNode) => (
  <IntlClientProvider locale="de" messages={GERMAN}>
    {children}
  </IntlClientProvider>
);

function Consent() {
  const __ = useBlankTranslations();
  return (
    <p data-testid="consent">
      {withElements(
        __('I agree to the {terms} and {privacy}', slots('terms', 'privacy')),
        {
          terms: (
            <a href="https://example.test/terms">{__('Terms of Service')}</a>
          ),
          privacy: (
            <a href="https://example.test/privacy">{__('Privacy Policy')}</a>
          ),
        }
      )}
    </p>
  );
}

function Sent({ email }: { email: string }) {
  const __ = useBlankTranslations();
  return (
    <p data-testid="sent">
      {withElements(
        __('A confirmation email has been sent to {email}.', slots('email')),
        { email: <strong>{email}</strong> }
      )}
    </p>
  );
}

function Locale() {
  return <span data-testid="locale">{usePublicLocale() ?? 'none'}</span>;
}

afterEach(cleanup);

it('renders a translated sentence with its links in place', () => {
  render(german(<Consent />));
  const p = screen.getByTestId('consent');
  expect(p.textContent).toBe(
    'Ich akzeptiere die Nutzungsbedingungen und die Datenschutzerklärung'
  );
  expect(
    screen
      .getByRole('link', { name: 'Nutzungsbedingungen' })
      .getAttribute('href')
  ).toBe('https://example.test/terms');
});

it('renders English with the elements outside the provider', () => {
  render(<Consent />);
  expect(screen.getByTestId('consent').textContent).toBe(
    'I agree to the Terms of Service and Privacy Policy'
  );
  expect(screen.getAllByRole('link')).toHaveLength(2);
});

it('escapes user text and keys with dots', () => {
  render(german(<Sent email="<b>x</b>@example.com" />));
  const strong = screen.getByTestId('sent').querySelector('strong');
  expect(strong?.textContent).toBe('<b>x</b>@example.com');
  expect(screen.getByTestId('sent').textContent).toBe(
    'Eine Bestätigung wurde an <b>x</b>@example.com gesendet.'
  );
});

it('keeps an unknown slot visible', () => {
  const { container } = render(
    <p>{withElements('Hello {name} and {other}', { name: <b>Ada</b> })}</p>
  );
  expect(container.textContent).toBe('Hello Ada and {other}');
});

it('exposes the provider locale and nothing outside it', () => {
  render(german(<Locale />));
  expect(screen.getByTestId('locale').textContent).toBe('de');
  cleanup();
  render(<Locale />);
  expect(screen.getByTestId('locale').textContent).toBe('none');
});
