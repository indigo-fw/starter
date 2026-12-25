import { MobileMenu } from '../MobileMenu';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('@/core/lib/i18n/translations', () => ({
  useBlankTranslations: () => (value: string) => value,
}));

afterEach(() => {
  cleanup();
  state.pathname = '/';
});
const items = [
  { label: 'Chat', url: '/characters' },
  { label: 'Videos', url: '/video-generator' },
];

it('server-renders a closed trigger without a document portal or modal effects', () => {
  const overflow = document.body.style.overflow;
  const html = renderToString(<MobileMenu items={items} />);
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain('role="dialog"');
  expect(document.body.style.overflow).toBe(overflow);
});

it('keeps the closed drawer inert and out of the accessibility tree', () => {
  render(<MobileMenu items={items} />);
  const trigger = screen.getByRole('button', { name: 'Open menu' });
  const drawer = document.getElementById(
    trigger.getAttribute('aria-controls') ?? ''
  );
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
  expect(drawer?.hasAttribute('inert')).toBe(true);
  expect(drawer?.getAttribute('aria-hidden')).toBe('true');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Chat' })).toBeNull();
});

it('opens a named modal, traps keyboard focus and restores the trigger on Escape', async () => {
  render(<MobileMenu items={items} triggerClassName="lg:hidden" />);
  const trigger = screen.getByRole('button', { name: 'Open menu' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: 'Menu' });
  const close = screen.getByRole('button', { name: 'Close menu' });
  await waitFor(() => expect(document.activeElement).toBe(close));
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(trigger.classList.contains('lg:hidden')).toBe(true);
  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(
    screen.getByRole('link', { name: 'Videos' })
  );
  fireEvent.keyDown(document, { key: 'Tab' });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.body.style.overflow).toBe('');
});

it('closes on a same-document link activation and on a pathname change', async () => {
  const { rerender } = render(
    <MobileMenu items={[{ label: 'Section', url: '#section' }]} />
  );
  const trigger = screen.getByRole('button', { name: 'Open menu' });
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('link', { name: 'Section' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  trigger.focus();
  fireEvent.click(trigger);
  expect(screen.getByRole('dialog', { name: 'Menu' })).toBeDefined();
  state.pathname = '/next';
  rerender(<MobileMenu items={items} />);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('supports an empty menu and restores focus after backdrop closure', async () => {
  render(<MobileMenu items={[]} />);
  const trigger = screen.getByRole('button', { name: 'Open menu' });
  trigger.focus();
  fireEvent.click(trigger);
  const close = screen.getByRole('button', { name: 'Close menu' });
  await waitFor(() => expect(document.activeElement).toBe(close));
  fireEvent.keyDown(document, { key: 'Tab' });
  expect(document.activeElement).toBe(close);
  const backdrop = document.querySelector('.app-mobile-overlay');
  if (!backdrop) throw new Error('Menu backdrop missing');
  fireEvent.click(backdrop);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});
