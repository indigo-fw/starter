import { AccountSidebar } from '../AccountSidebar';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ path: '/de/account/support/one' }));
vi.mock('next/navigation', () => ({ usePathname: () => state.path }));
vi.mock('@/lib/translations', () => ({
  useTranslations: () => (s: string) => s,
}));
const icon = () => null;
const links = [
  { href: '/de/account', label: 'Overview', exact: true, icon },
  { href: '/de/account/support', label: 'Support', icon },
  { href: '/de/account/support/new', label: 'Ticket', icon },
];
afterEach(() => {
  cleanup();
  state.path = '/de/account/support/one';
});
it('renders the compact layout before hydration and keeps links visible without scripting', () => {
  const html = renderToStaticMarkup(<AccountSidebar navItems={links} />);
  expect(html).toContain('href="/de/account/support/new"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain(
    '[@media(scripting:enabled)_and_(width&lt;48rem)]:hidden'
  );
  expect(html).toContain(
    '[@media(scripting:enabled)_and_(width&lt;48rem)]:flex'
  );
});
it('indicates the most specific route and collapses after navigation', () => {
  const view = render(<AccountSidebar navItems={links} />);
  const toggle = screen.getByRole('button', { name: 'Support' });
  const list = screen.getByRole('list');
  expect(toggle.getAttribute('aria-controls')).toBe(list.id);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(
    list.classList.contains(
      '[@media(scripting:enabled)_and_(width<48rem)]:hidden'
    )
  ).toBe(false);
  state.path = '/de/account/support/new';
  view.rerender(<AccountSidebar navItems={links} />);
  expect(
    screen.getByRole('button', { name: 'Ticket' }).getAttribute('aria-expanded')
  ).toBe('false');
  expect(list.isConnected).toBe(false);
  expect(
    screen.getByRole('link', { current: 'page' }).getAttribute('href')
  ).toBe('/de/account/support/new');
});
it('does not highlight a similar route or the exact home link', () => {
  state.path = '/de/account/supporter';
  render(<AccountSidebar navItems={links} />);
  expect(screen.queryByRole('link', { current: 'page' })).toBeNull();
  expect(screen.getByRole('button', { name: 'My Account' })).toBeTruthy();
});
