import { TRPCError } from '@trpc/server';

import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';

/**
 * signed-out: nobody is signed in. ended: a ban, an erasure or a sign-out everywhere voided the
 * session. refused: a session that is no plain browser session of a member in good standing.
 */
export type SessionRefusal = 'signed-out' | 'ended' | 'refused';

type Options = {
  /**
   * Staff signed in as this member. `false` for everything that acts, buys or shows private files.
   * `true` only where the page itself decides nothing, with the reason beside the call.
   */
  allowImpersonation: boolean;
};

const readSession = async (headers: Headers) => {
  const { auth } = await import('@/lib/auth');
  return auth.api.getSession({
    headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });
};
type BrowserSession = NonNullable<Awaited<ReturnType<typeof readSession>>>;

/**
 * The session as the database has it now, for pages and actions outside tRPC. getActiveSession is
 * the cheaper check with the cookie cache. Here nothing cached counts, and one place decides about
 * ended sessions, banned members, foreign rows, API credentials and impersonation.
 */
export async function readFreshSession(
  headers: Headers,
  { allowImpersonation }: Options
): Promise<
  | { session: BrowserSession; refused: null }
  | { session: null; refused: SessionRefusal }
> {
  const current = await readSession(headers);
  if (!current?.user?.id) return { session: null, refused: 'signed-out' };
  const { user, session } = current;
  if (isSessionInvalidated(user.id, session?.createdAt))
    return { session: null, refused: 'ended' };
  if (
    !session?.id ||
    session.userId !== user.id ||
    user.banned ||
    headers.has('authorization') ||
    headers.has('x-api-key') ||
    (!allowImpersonation && isImpersonation(session))
  )
    return { session: null, refused: 'refused' };
  return { session: current, refused: null };
}

/** For actions: anything but a fresh session of the member is UNAUTHORIZED. */
export async function requireFreshSession(headers: Headers, options: Options) {
  const { session } = await readFreshSession(headers, options);
  if (!session) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return session;
}
