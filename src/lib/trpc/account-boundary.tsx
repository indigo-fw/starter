'use client';

import { Fragment, type ReactNode, useLayoutEffect, useState } from 'react';

import {
  onSocketAccessLost,
  resetAccountSocket,
} from '@/core/lib/realtime/ws-client';
import { useSession } from '@/lib/auth-client';

/** A cookie change needs a fresh handshake, query cache and local channel state. */
export function AccountBoundary({ children }: { children: ReactNode }) {
  const { data, isPending, error, refetch } = useSession();
  const account = data
    ? JSON.stringify([
        data.user.id,
        data.session.id,
        data.session.activeOrganizationId ?? null,
        data.session.userId,
        data.session.impersonatedBy ?? null,
        data.user.role ?? null,
        data.user.banned === true,
        data.user.emailVerified === true,
        'isAnonymous' in data.user && data.user.isAnonymous === true,
      ])
    : null;
  const [scope, setScope] = useState<{
    account: string | null | undefined;
    generation: number;
  }>({ account: undefined, generation: 0 });
  if (!isPending && !error && scope.account !== account) {
    setScope({
      account,
      generation: scope.account === undefined ? 0 : scope.generation + 1,
    });
  }
  useLayoutEffect(() => {
    if (scope.generation > 0) resetAccountSocket();
  }, [scope.generation]);
  useLayoutEffect(
    () =>
      onSocketAccessLost(() => {
        setScope((previous) => ({
          ...previous,
          generation: previous.generation + 1,
        }));
        void refetch();
      }),
    [refetch]
  );
  return <Fragment key={scope.generation}>{children}</Fragment>;
}
