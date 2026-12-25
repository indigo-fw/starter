'use client';
import { useLayoutEffect, useRef } from 'react';

import { useConfirm } from '@/core/hooks';

// A dashboard confirmation can outlive the staff session or tab that opened it.
export function useSupportConfirm() {
  const confirm = useConfirm();
  const current = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
    };
  }, []);
  return async (options: Parameters<typeof confirm>[0]) => {
    const accepted = await confirm(options);
    return current.current && accepted;
  };
}
