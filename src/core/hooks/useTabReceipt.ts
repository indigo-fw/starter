'use client';
import { useCallback, useSyncExternalStore } from 'react';

import { z } from 'zod';

const changed = 'indigo:tab-receipt';
const id = z.uuidv4();
// A read-only tab can keep returning an acknowledged operation. Ignore
// only that exact UUID in this document, never a later operation or scope.
const dismissed = new Map<string, string>();
function ignore(key: string, value: string) {
  dismissed.delete(key);
  dismissed.set(key, value);
  if (dismissed.size > 128) {
    const oldest = dismissed.keys().next().value;
    if (oldest !== undefined) dismissed.delete(oldest);
  }
}
const empty = () => null;
function read(key: string | null) {
  if (!key) return null;
  try {
    const value = window.sessionStorage.getItem(key);
    return value?.length === 36 &&
      value !== dismissed.get(key) &&
      id.safeParse(value).success
      ? value
      : null;
  } catch {
    return null;
  }
}

// Keep only the operation UUID. Blocked storage leaves the mounted retry flow intact.
export function useTabReceipt(key: string | null) {
  const subscribe = useCallback(
    (notify: () => void) => {
      const update = (e: Event) => {
        if (e instanceof CustomEvent && e.detail === key) notify();
      };
      window.addEventListener(changed, update);
      return () => window.removeEventListener(changed, update);
    },
    [key]
  );
  const snapshot = useCallback(() => read(key), [key]);
  const pending = useSyncExternalStore(subscribe, snapshot, empty);
  function mark(value: string) {
    if (!id.safeParse(value).success) return false;
    if (!key) return true;
    if (read(key)) return false;
    try {
      window.sessionStorage.setItem(key, value);
      dismissed.delete(key);
    } catch {
      return true;
    }
    window.dispatchEvent(new CustomEvent(changed, { detail: key }));
    return true;
  }
  const clear = useCallback(
    (value: string) => {
      if (!key || read(key) !== value) return;
      try {
        window.sessionStorage.removeItem(key);
        if (window.sessionStorage.getItem(key) === value) ignore(key, value);
        else dismissed.delete(key);
      } catch {
        ignore(key, value);
      }
      window.dispatchEvent(new CustomEvent(changed, { detail: key }));
    },
    [key]
  );
  return { pending, mark, clear };
}
