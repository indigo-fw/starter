import { NextResponse } from 'next/server';

import { accountRoutes } from '@/config/routes';
import { accountExportHeaders } from '@/core/lib/analytics/account-export-response';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import {
  RecentSessionRequired,
  requireRecentSession,
} from '@/core/lib/auth/session-policy';
import { Policy } from '@/core/policy';
import { auth } from '@/lib/auth';

export async function exportAuthorization(
  request: Request,
  staff: boolean,
  expectedBrowser?: string
) {
  const read = async () => {
    const active = await auth.api.getSession({
      headers: request.headers,
      query: { disableCookieCache: true },
    });
    if (
      !active?.user ||
      active.user.banned ||
      !active.session?.id ||
      active.session.userId !== active.user.id ||
      isImpersonation(active.session)
    )
      return null;
    return active;
  };
  const initial = await read();
  if (
    !initial ||
    (expectedBrowser !== undefined && initial.session.id !== expectedBrowser)
  )
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: accountExportHeaders }
    );
  const capable = (role: string | undefined | null) =>
    // A whole account holds more than limited staff may read, such as payments.
    !staff || Policy.for(role ?? undefined).can('section.settings');
  const denied = () =>
    NextResponse.json(
      { error: 'Forbidden' },
      { status: 403, headers: accountExportHeaders }
    );
  if (!capable(initial.user.role)) return denied();
  const recent = async () => {
    try {
      await requireRecentSession(initial.user.id, initial.session.id);
      return true;
    } catch (error) {
      if (error instanceof RecentSessionRequired) return false;
      throw error;
    }
  };
  if (!(await recent())) {
    if (staff || request.headers.get('sec-fetch-mode') !== 'navigate')
      return denied();
    return new NextResponse(null, {
      status: 303,
      headers: {
        ...accountExportHeaders,
        Location:
          '/user/security?verify=1&returnTo=' +
          encodeURIComponent(accountRoutes.settings),
      },
    });
  }
  return {
    owner: initial.user.id,
    reauthorize: async () => {
      const current = await read();
      return (
        !!current &&
        current.user.id === initial.user.id &&
        current.session.id === initial.session.id &&
        capable(current.user.role) &&
        (await recent())
      );
    },
  };
}
