import type { ReactNode } from 'react';

import { IntlClientProvider } from '../i18n/IntlClientProvider';
import { type TranslationFn, useBlankTranslations } from '../i18n/translations';
import { act, cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider, useTimeZone } from 'next-intl';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

// Keys as the PO to JSON pipeline writes them (dots become @@@).
const GERMAN = {
  General: {
    'Sign In': 'Anmelden',
    'Page {page} of {totalPages}': 'Seite {page} von {totalPages}',
    '1 item': '{count, plural, one {# Artikel} other {# Artikel}}',
    'Thanks@@@ See you soon@@@': 'Danke. Bis bald.',
    'Broken {name}': 'Kaputt {name',
    'Hello{::}greeting': 'unused',
  },
};

function Labels({ count = 3 }: { count?: number }) {
  const __ = useBlankTranslations();
  return (
    <ul>
      <li>{__('Sign In')}</li>
      <li>{__('Page {page} of {totalPages}', { page: 2, totalPages: 5 })}</li>
      <li>{__._n('1 item', '%d items', count)}</li>
      <li>{__('Thanks. See you soon.')}</li>
      <li>{__('Not in the catalogue {name}', { name: 'Ada' })}</li>
    </ul>
  );
}
const text = () => screen.getAllByRole('listitem').map((li) => li.textContent);
const german = (children: ReactNode) => (
  <IntlClientProvider locale="de" messages={GERMAN}>
    {children}
  </IntlClientProvider>
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('reads the public catalogue inside IntlClientProvider, quietly falling back to English', () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(german(<Labels />));
  expect(text()).toEqual([
    'Anmelden',
    'Seite 2 von 5',
    '3 Artikel',
    'Danke. Bis bald.',
    'Not in the catalogue Ada',
  ]);
  // A missing key is expected (English keys are the source strings).
  expect(errors).not.toHaveBeenCalled();
});

it('renders English for a broken message and reports it', () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  function Broken() {
    const __ = useBlankTranslations();
    return <p>{__('Broken {name}', { name: 'Bo' })}</p>;
  }
  render(german(<Broken />));
  expect(screen.getByText('Broken Bo')).toBeTruthy();
  expect(errors.mock.calls.some(([first]) => first === '[next-intl]')).toBe(
    true
  );
});

it('renders filled English outside IntlClientProvider, including under a bare next-intl provider', () => {
  render(<Labels count={1} />);
  expect(text()).toEqual([
    'Sign In',
    'Page 2 of 5',
    '1 item',
    'Thanks. See you soon.',
    'Not in the catalogue Ada',
  ]);
  cleanup();
  render(
    <NextIntlClientProvider locale="de" messages={GERMAN}>
      <Labels />
    </NextIntlClientProvider>
  );
  expect(text()[0]).toBe('Sign In');
});

it('keeps one translator instance across re-renders', () => {
  const seen: TranslationFn[] = [];
  function Probe({ tick }: { tick: number }) {
    seen.push(useBlankTranslations());
    return <span>{tick}</span>;
  }
  const { rerender } = render(german(<Probe tick={1} />));
  rerender(german(<Probe tick={2} />));
  expect(seen).toHaveLength(2);
  expect(seen[1]).toBe(seen[0]);
});

it('hydrates server-rendered German without a mismatch', async () => {
  const tree = german(<Labels />);
  const html = renderToString(tree);
  expect(html).toContain('Anmelden');
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const recoverable = vi.fn();
  await act(async () => {
    hydrateRoot(container, tree, { onRecoverableError: recoverable });
  });
  expect(recoverable).not.toHaveBeenCalled();
  expect(errors).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Seite 2 von 5');
  container.remove();
});

it('keeps the default display timezone stable and honors an explicit zone', () => {
  function Zone() {
    return <output>{useTimeZone()}</output>;
  }
  const { rerender } = render(german(<Zone />));
  expect(screen.getByRole('status').textContent).toBe('UTC');
  rerender(
    <IntlClientProvider
      locale="de"
      messages={GERMAN}
      timeZone="Europe/Bratislava"
    >
      <Zone />
    </IntlClientProvider>
  );
  expect(screen.getByRole('status').textContent).toBe('Europe/Bratislava');
});
