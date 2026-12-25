export interface PurchaseGtagReader {
  (
    command: 'get',
    measurementId: string,
    field: 'client_id' | 'session_id',
    callback: (value: unknown) => void
  ): void;
}

/** Read an already initialized tag only. Never load a script or invent an identifier. */
export async function readPurchaseGtagSession(
  measurementId: string,
  signal: AbortSignal,
  getTag: () => PurchaseGtagReader | undefined = () =>
    typeof window === 'undefined'
      ? undefined
      : (window as Window & { gtag?: PurchaseGtagReader }).gtag
): Promise<{ clientId: string; sessionId: string } | null> {
  if (signal.aborted || !/^G-[A-Z0-9]{4,20}$/.test(measurementId)) return null;
  const tag = getTag();
  if (typeof tag !== 'function') return null;
  return new Promise((resolve) => {
    let clientId: unknown,
      sessionId: unknown,
      complete = false;
    let clientReceived = false,
      sessionReceived = false;
    const finish = (value: { clientId: string; sessionId: string } | null) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(value);
    };
    const abort = () => finish(null);
    const timer = setTimeout(abort, 750);
    signal.addEventListener('abort', abort, { once: true });
    const check = () => {
      if (!clientReceived || !sessionReceived) return;
      const session =
        typeof sessionId === 'number' ? String(sessionId) : sessionId;
      finish(
        typeof clientId === 'string' &&
          /^[1-9]\d{0,19}\.[1-9]\d{0,19}$/.test(clientId) &&
          typeof session === 'string' &&
          /^[1-9]\d{0,15}$/.test(session)
          ? { clientId, sessionId: session }
          : null
      );
    };
    try {
      tag('get', measurementId, 'client_id', (value) => {
        if (complete || clientReceived) return;
        clientReceived = true;
        clientId = value;
        check();
      });
      if (!signal.aborted)
        tag('get', measurementId, 'session_id', (value) => {
          if (complete || sessionReceived) return;
          sessionReceived = true;
          sessionId = value;
          check();
        });
    } catch {
      finish(null);
    }
  });
}
