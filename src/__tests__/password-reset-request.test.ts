import { expect, it, vi } from 'vitest';

import { requestPasswordReset } from '@/app/(public)/forgot-password/actions';
import { requestReset } from '@/app/dashboard/(auth)/forgot-password/actions';
import { adminRoutes, publicAuthRoutes } from '@/config/routes';

const send = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-client', () => ({
  authClient: { requestPasswordReset: send },
}));

it.each([
  ['public', requestPasswordReset, publicAuthRoutes.resetPassword],
  ['dashboard', requestReset, adminRoutes.resetPassword],
] as const)(
  'uses the limited HTTP client for the %s form without leaking account details',
  async (_, request, redirectTo) => {
    const email = 'person@example.invalid';
    for (const status of [200, 404, 429]) {
      send.mockResolvedValueOnce({
        error: status === 200 ? null : { status, message: 'private' },
      });
      await expect(request(email)).resolves.toEqual({
        success: status !== 429,
      });
      expect(send).toHaveBeenLastCalledWith({ email, redirectTo });
    }
  }
);
