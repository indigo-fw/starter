'use client';
import { useRef, useState } from 'react';

// Enter, quick login and form submission can all run before React paints disabled controls.
export function useAuthSubmission() {
  const pending = useRef(false);
  const [loading, setLoading] = useState(false);
  function begin() {
    if (pending.current) return false;
    pending.current = true;
    setLoading(true);
    return true;
  }
  function finish() {
    pending.current = false;
    setLoading(false);
  }
  return { loading, begin, finish };
}
