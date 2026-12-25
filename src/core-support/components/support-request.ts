'use client';
import { useLayoutEffect, useRef } from 'react';

// Never resume a private draft automatically under a later login.
export const supportRequest = {
  networkMode: 'always',
  retry: false,
  gcTime: typeof window === 'undefined' ? Infinity : 0,
} as const;

export function useSupportLifetime() {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  return active;
}
