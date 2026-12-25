'use client';
import { useHydrated } from '@/core/hooks/useHydrated';
import { browserViewIdentity } from '@/core/lib/auth/browser-view';
import { useSession } from '@/lib/auth-client';

/** Widget, badge and live chat keep the ordinary, unrestricted browser requirement. */
export function useSupportViewer() {
  const viewer = useCustomerSession();
  return viewer?.appealOnly ? null : viewer;
}

/** Only used by owner ticket pages whose server procedures explicitly allow appeals. */
export function useTicketViewer() {
  const viewer = useCustomerSession();
  return viewer?.owner ? viewer : null;
}

function useCustomerSession() {
  const { data, isPending, error } = useSession();
  const hydrated = useHydrated();
  if (!hydrated || isPending || error) return null;
  if (data === null)
    return {
      key: 'visitor',
      owner: undefined,
      organization: null,
      appealOnly: false,
    };
  if (
    !data?.user?.id ||
    !data.session?.id ||
    data.session.userId !== data.user.id ||
    data.session.impersonatedBy != null
  )
    return null;
  const appealOnly = data.user.banned === true;
  return {
    appealOnly,
    key: appealOnly
      ? JSON.stringify([
          'ticket-appeal',
          data.user.id,
          data.session.id,
          data.session.activeOrganizationId ?? null,
          data.user.role ?? null,
          data.user.emailVerified === true,
          'isAnonymous' in data.user && data.user.isAnonymous === true,
        ])
      : browserViewIdentity(data),
    owner: data.user.id,
    organization: data.session.activeOrganizationId ?? null,
  };
}
