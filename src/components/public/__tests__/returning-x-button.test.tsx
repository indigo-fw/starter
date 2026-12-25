import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { SocialLoginButtons } from '@/components/public/SocialLoginButtons';

const social = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-client', () => ({ signIn: { social } }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
afterEach(cleanup);

it('only shows X when the caller offers it and returns to the current chat', async () => {
  const { rerender } = render(
    <SocialLoginButtons callbackUrl="/de/chat/owned" />
  );
  expect(screen.queryByRole('button', { name: 'Sign in with X' })).toBeNull();
  rerender(<SocialLoginButtons callbackUrl="/de/chat/owned" providers={['twitter']} />);
  social.mockResolvedValueOnce({
    data: { url: 'https://example.invalid/', redirect: true },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with X' }));
  });
  expect(social).toHaveBeenCalledWith({
    provider: 'twitter',
    callbackURL: '/de/chat/owned',
  });
});
