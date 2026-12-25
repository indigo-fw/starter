export interface PurchaseBrowserPolicy {
  version: string;
  categories: readonly string[];
}
export type PurchaseBrowserConsent =
  | { enabled: false }
  | {
      enabled: true;
      actorId: string;
      measurementId: string;
      policy: PurchaseBrowserPolicy;
      revision: string | null;
      status: 'granted' | 'denied' | 'unknown';
    };
export interface PurchaseBrowserDecision {
  expectedActorId: string;
  expectedPolicy: { version: string; categories: string[] };
  commandId: string;
  expectedRevision: string | null;
  status: 'granted' | 'denied';
}
export interface PurchaseBrowserCheckout {
  checkoutId: string;
  kind: 'subscription' | 'token_pack' | 'store_order';
}
export interface PurchaseBrowserCapture extends PurchaseBrowserCheckout {
  consentRevision: string;
  clientId: string;
  sessionId: string;
}
export interface PurchaseBrowserRpc {
  consent: (signal: AbortSignal) => Promise<PurchaseBrowserConsent>;
  recordConsent: (
    input: PurchaseBrowserDecision,
    signal: AbortSignal
  ) => Promise<{ revision: string; status: 'granted' | 'denied' }>;
  captureCheckout: (
    input: PurchaseBrowserCapture,
    signal: AbortSignal
  ) => Promise<{
    status: 'captured' | 'existing' | 'skipped';
    reason?: string;
  }>;
}
