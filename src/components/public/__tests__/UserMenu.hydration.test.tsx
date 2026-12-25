import { act } from 'react';

import { UserMenu } from '../UserMenu';
import { type Root, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  data: null as { user: { name: string; email: string } } | null,
  pending: true,
  error: null as { status: number } | null,
  refetch: vi.fn(),
  login: vi.fn(),
  register: vi.fn(),
}));
vi.mock('@/components/Link', () => ({
  Link: ({
    children,
    href,
  }: {
    children: import('react').ReactNode;
    href: string;
  }) => <a href={href}>{children}</a>,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: state.data,
    isPending: state.pending,
    error: state.error,
    refetch: state.refetch,
  }),
  signOut: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core/hooks/useCloseOnClickOutside', () => ({
  useCloseOnClickOutside: () => {},
}));
vi.mock('@/store/auth-dialog-store', () => ({
  useAuthDialogStore: (
    select: (store: {
      openLoginDialog: () => void;
      openRegisterDialog: () => void;
    }) => unknown
  ) =>
    select({
      openLoginDialog: state.login,
      openRegisterDialog: state.register,
    }),
}));

let root: Root | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.data = null;
  state.error = null;
  state.refetch.mockClear();
  state.login.mockClear();
  state.register.mockClear();
  state.pending = true;
  container = document.createElement('div');
  document.body.append(container);
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([true, false])(
  'keeps late hydration stable when a cached session resolves before its menu hydrates: signed in %s',
  async (signedIn) => {
    container.innerHTML = renderToString(<UserMenu />);
    expect(container.innerHTML).toBe('');
    state.pending = false;
    state.data = signedIn
      ? { user: { name: 'Synthetic visitor', email: 'synthetic@example.test' } }
      : null;
    const errors: unknown[] = [];
    await act(async () => {
      root = hydrateRoot(container, <UserMenu />, {
        onRecoverableError: (error) => errors.push(error),
      });
    });
    expect(errors).toEqual([]);
    expect(container.textContent).toContain(signedIn ? 'S' : 'Sign In');
    expect(container.querySelector('button')).not.toBeNull();
  }
);

it.each([true, false])(
  'keeps rate limited headers neutral and recovers once after one minute, cached account %s',
  async (cached) => {
    vi.useFakeTimers();
    state.pending = false;
    state.error = { status: 429 };
    state.data = cached
      ? { user: { name: 'Synthetic', email: 'synthetic@example.test' } }
      : null;
    await act(async () => {
      root = hydrateRoot(container, <UserMenu />);
    });
    expect(container.textContent).not.toContain('Sign In');
    expect(container.textContent).not.toContain('Sign Up');
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('Too many requests.');
    await act(async () => vi.advanceTimersByTimeAsync(59999));
    expect(state.refetch).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(60001));
    expect(state.refetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Retry');
  }
);
it('offers a manual session refresh after a transient server error', async () => {
  state.pending = false;
  state.error = { status: 503 };
  await act(async () => {
    root = hydrateRoot(container, <UserMenu />);
  });
  expect(container.textContent).not.toContain('Sign In');
  await act(async () => container.querySelector('button')?.click());
  expect(state.refetch).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
  'keeps compact account controls named and honors registration enabled %s',
  async (enabled) => {
    vi.stubEnv('NEXT_PUBLIC_REGISTRATION_ENABLED', String(enabled));
    state.pending = false;
    await act(async () => {
      root = hydrateRoot(container, <UserMenu />);
    });
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBe(enabled ? 2 : 1);
    expect(buttons[0]?.textContent).toBe('Sign In');
    buttons[0]?.click();
    expect(state.login).toHaveBeenCalledTimes(1);
    if (enabled) {
      expect(buttons[1]?.textContent).toBe('Sign Up');
      buttons[1]?.click();
    }
    expect(state.register).toHaveBeenCalledTimes(enabled ? 1 : 0);
  }
);
it('gives the member trigger a localized name even with no visible text', async () => {
  state.pending = false;
  state.data = {
    user: { name: 'Synthetic', email: 'synthetic@example.invalid' },
  };
  await act(async () => {
    root = hydrateRoot(container, <UserMenu />);
  });
  const toggle = container.querySelector('button');
  expect(toggle?.getAttribute('aria-label')).toBe('Account');
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle?.click());
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  const link = container.querySelector('a');
  expect(link).not.toBeNull();
  link?.focus();
  await act(async () => {
    link?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
  });
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
});

it('renders project links in the signed-in menu only', async () => {
  state.pending = false;
  const menu = (
    <UserMenu
      links={[{ href: '/account/billing', label: 'More options', icon: null }]}
    />
  );
  await act(async () => {
    root = hydrateRoot(container, menu);
  });
  expect(container.textContent).not.toContain('More options');
  state.data = { user: { name: 'Member', email: 'member@example.invalid' } };
  await act(async () =>
    root?.render(
      <UserMenu
        links={[
          { href: '/account/billing', label: 'More options', icon: null },
        ]}
      />
    )
  );
  await act(async () => container.querySelector('button')?.click());
  expect(
    [...container.querySelectorAll('a')]
      .find((a) => a.textContent === 'More options')
      ?.getAttribute('href')
  ).toBe('/account/billing');
});

vi.mock('@/config/site', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/site')>();
  return {
    ...actual,
    siteConfig: { ...actual.siteConfig, guestEmailDomain: 'internal.test' },
  };
});

it('omits a synthetic address from the expanded account menu', async () => {
  state.pending = false;
  state.data = { user: { name: 'Guest', email: 'synthetic@internal.test' } };
  await act(async () => {
    root = hydrateRoot(container, <UserMenu />);
  });
  await act(async () => container.querySelector('button')?.click());
  expect(container.textContent).toContain('Guest');
  expect(container.textContent).not.toContain('synthetic@');
});
