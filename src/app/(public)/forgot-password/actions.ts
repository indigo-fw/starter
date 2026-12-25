'use client';

import { publicAuthRoutes } from '@/config/routes';
import { authClient } from '@/lib/auth-client';

// Use the same HTTP limit and origin checks as direct reset requests.
export async function requestPasswordReset(
  email: string
): Promise<{ success: boolean; error?: string }> {
  const { error } = await authClient.requestPasswordReset({
    email,
    redirectTo: publicAuthRoutes.resetPassword,
  });
  // Never expose provider details or account existence to the form.
  return { success: error?.status !== 429 };
}
