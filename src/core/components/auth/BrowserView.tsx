'use client';
import { type ReactNode, useEffect, useState } from 'react';

import { useHydrated } from '@/core/hooks/useHydrated';
import {
  browserViewDigest,
  browserViewIdentity,
} from '@/core/lib/auth/browser-view';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';

type Props = { expected: string | null; children: ReactNode };

/** Only mount private state for the browser that requested this page. */
export function BrowserView({ expected, children }: Props) {
  const hydrated = useHydrated();
  const { data, error, isPending } = useSession();
  if (!hydrated || (isPending && !error)) return <Loading />;
  if (error || data === undefined) return <Reload />;
  let identity;
  try {
    identity = browserViewIdentity(data);
  } catch {
    return <Reload />;
  }
  if (identity === null || expected === null)
    return identity === expected ? <>{children}</> : <Reload />;
  // Remount immediately on identity change. A late digest can never revive the old view.
  return (
    <Compare
      key={JSON.stringify([expected, identity])}
      identity={identity}
      expected={expected}
    >
      {children}
    </Compare>
  );
}

function Compare({
  identity,
  expected,
  children,
}: Props & { identity: string }) {
  const [matches, setMatches] = useState<boolean>();
  useEffect(() => {
    let active = true;
    void browserViewDigest(identity).then(
      (digest) => {
        if (active) setMatches(digest === expected);
      },
      () => {
        if (active) setMatches(false);
      }
    );
    return () => {
      active = false;
    };
  }, [identity, expected]);
  if (matches === undefined) return <Loading />;
  return matches ? <>{children}</> : <Reload />;
}

function Loading() {
  const __ = useBlankTranslations();
  return <p role="status">{__('Loading...')}</p>;
}
function Reload() {
  const __ = useBlankTranslations();
  return (
    <button
      type="button"
      className="btn btn-secondary"
      onClick={() => window.location.reload()}
    >
      {__('Reload')}
    </button>
  );
}
