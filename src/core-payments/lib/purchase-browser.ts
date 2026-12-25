import type {
  PurchaseBrowserCheckout,
  PurchaseBrowserDecision,
  PurchaseBrowserPolicy,
  PurchaseBrowserRpc,
} from '../types/purchase-browser';
import { readPurchaseGtagSession } from './gtag-session';

export type PurchaseBrowserResult =
  | { status: 'recorded'; consent: 'granted' | 'denied' }
  | { status: 'captured' | 'existing' }
  | { status: 'skipped' | 'failed'; reason: string };

export interface PurchaseBrowserOptions {
  rpc: PurchaseBrowserRpc;
  getActorId: () => string | null;
  getLocalConsent: () => { analytics: boolean; policy: PurchaseBrowserPolicy };
  readSession?: typeof readPurchaseGtagSession;
}
interface Choice {
  actorId: string;
  policy: PurchaseBrowserPolicy;
  status: 'granted' | 'denied';
  sequence: number;
  command?: PurchaseBrowserDecision;
  resolve: (result: PurchaseBrowserResult) => void;
}

function samePolicy(a: PurchaseBrowserPolicy, b: PurchaseBrowserPolicy) {
  return (
    a.version === b.version &&
    a.categories.length === b.categories.length &&
    new Set(a.categories).size === a.categories.length &&
    a.categories.every((category) => b.categories.includes(category))
  );
}
const skip = (reason: string): PurchaseBrowserResult => ({
  status: 'skipped',
  reason,
});

/** One active choice and one replaceable pending choice; never infer a grant from hydration. */
export class PurchaseAnalyticsBrowserClient {
  private pending?: Choice;
  private failed?: Choice;
  private running = false;
  private capturing = false;
  private blocked = false;
  private disposed = false;
  private sequence = 0;
  private explicitChoice = false;
  private activeRequest?: AbortController;

  constructor(private readonly options: PurchaseBrowserOptions) {}

  /** Call only from an explicit accept/reject/save/withdraw event. */
  recordDecision(status: 'granted' | 'denied'): Promise<PurchaseBrowserResult> {
    const actorId = this.options.getActorId();
    if (!actorId || this.disposed)
      return Promise.resolve(skip('account_unavailable'));
    const local = this.options.getLocalConsent();
    if ((status === 'granted') !== local.analytics)
      return Promise.resolve(skip('local_consent_changed'));
    this.explicitChoice = true;
    this.failed = undefined;
    return this.enqueue({
      actorId,
      policy: structuredClone(local.policy),
      status,
    });
  }

  /** Explicit retry retains the original command and revision after a lost reply. */
  retryDecision(): Promise<PurchaseBrowserResult> {
    const failed = this.failed;
    if (!failed || this.running || this.disposed)
      return Promise.resolve(skip('no_retry_available'));
    this.failed = undefined;
    return this.enqueue(failed);
  }

  private enqueue(choice: Omit<Choice, 'sequence' | 'resolve'>) {
    this.blocked = true;
    this.sequence++;
    if (this.capturing) this.activeRequest?.abort();
    this.pending?.resolve(skip('superseded'));
    return new Promise<PurchaseBrowserResult>((resolve) => {
      this.pending = { ...choice, sequence: this.sequence, resolve };
      void this.drain();
    });
  }

  private current(
    choice: Pick<Choice, 'actorId' | 'sequence' | 'policy' | 'status'>
  ) {
    const local = this.options.getLocalConsent();
    return (
      !this.disposed &&
      choice.sequence === this.sequence &&
      this.options.getActorId() === choice.actorId &&
      (choice.status === 'denied' || samePolicy(choice.policy, local.policy)) &&
      local.analytics === (choice.status === 'granted')
    );
  }

  private async request<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    parent?: AbortSignal
  ): Promise<T> {
    if (parent?.aborted) throw new Error('Purchase analytics request aborted');
    const controller = new AbortController();
    const abortParent = () => controller.abort();
    parent?.addEventListener('abort', abortParent, { once: true });
    this.activeRequest = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let aborted: (() => void) | undefined;
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          aborted = () =>
            reject(new Error('Purchase analytics request aborted'));
          controller.signal.addEventListener('abort', aborted, { once: true });
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Purchase analytics request timed out'));
          }, 2000);
        }),
        fn(controller.signal),
      ]);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abortParent);
      if (aborted) controller.signal.removeEventListener('abort', aborted);
      if (this.activeRequest === controller) this.activeRequest = undefined;
    }
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending) {
        const choice = this.pending;
        this.pending = undefined;
        let result: PurchaseBrowserResult = skip('superseded');
        try {
          if (!this.current(choice)) continue;
          if (!choice.command) {
            const current = await this.request(this.options.rpc.consent);
            if (!this.current(choice)) continue;
            if (!current.enabled) {
              result = skip('disabled');
              continue;
            }
            if (
              current.actorId !== choice.actorId ||
              (choice.status === 'granted' &&
                !samePolicy(current.policy, choice.policy))
            ) {
              result = skip('account_or_policy_changed');
              continue;
            }
            choice.command = {
              expectedActorId: choice.actorId,
              expectedPolicy: {
                version: choice.policy.version,
                categories: [...choice.policy.categories],
              },
              commandId: crypto.randomUUID(),
              expectedRevision: current.revision,
              status: choice.status,
            };
          }
          const command = choice.command;
          const saved = await this.request((signal) =>
            this.options.rpc.recordConsent(command, signal)
          );
          if (!this.current(choice)) continue;
          if (saved.status !== choice.status)
            throw new Error('Consent reply differs');
          this.blocked = saved.status !== 'granted';
          result = { status: 'recorded', consent: saved.status };
        } catch {
          if (this.current(choice)) {
            this.failed = choice;
            result = { status: 'failed', reason: 'consent_not_confirmed' };
          }
        } finally {
          choice.resolve(result);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Best effort before leaving for hosted checkout; failure must never create or cancel a payment. */
  async captureCheckout(
    checkout: PurchaseBrowserCheckout,
    signal?: AbortSignal
  ): Promise<PurchaseBrowserResult> {
    const actorId = this.options.getActorId();
    const local = this.options.getLocalConsent();
    if (
      this.disposed ||
      !actorId ||
      !local.analytics ||
      this.blocked ||
      this.running ||
      this.capturing
    )
      return skip('consent_unavailable');
    const choice = {
      actorId,
      policy: structuredClone(local.policy),
      status: 'granted' as const,
      sequence: this.sequence,
    };
    this.capturing = true;
    try {
      const current = await this.request(this.options.rpc.consent, signal);
      if (
        !this.current(choice) ||
        !current.enabled ||
        current.actorId !== actorId ||
        current.status !== 'granted' ||
        !current.revision ||
        !samePolicy(current.policy, local.policy)
      )
        return skip('consent_unavailable');
      const ids = await this.request(
        (requestSignal) =>
          (this.options.readSession ?? readPurchaseGtagSession)(
            current.measurementId,
            requestSignal
          ),
        signal
      );
      if (!ids || !this.current(choice)) return skip('session_unavailable');
      const consentRevision = current.revision;
      const result = await this.request(
        (requestSignal) =>
          this.options.rpc.captureCheckout(
            {
              ...checkout,
              ...ids,
              consentRevision,
            },
            requestSignal
          ),
        signal
      );
      return result.status === 'skipped'
        ? skip(result.reason ?? 'capture_unavailable')
        : { status: result.status };
    } catch {
      return { status: 'failed', reason: 'capture_unavailable' };
    } finally {
      this.capturing = false;
    }
  }

  dispose() {
    this.disposed = true;
    this.sequence++;
    this.activeRequest?.abort();
    this.pending?.resolve(skip('disposed'));
    this.pending = undefined;
    this.failed = undefined;
  }

  /** React may replay connection setup after cleanup. Reopening never replays a choice. */
  activate() {
    this.disposed = false;
  }

  hasExplicitChoice() {
    return this.explicitChoice;
  }
}

/** Analytics has one second at most. Hosted payment navigation always proceeds. */
export async function handoffHostedPurchaseCheckout(
  client: Pick<PurchaseAnalyticsBrowserClient, 'captureCheckout'> | null,
  checkout: PurchaseBrowserCheckout,
  navigate: () => void
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (client)
      await Promise.race([
        client.captureCheckout(checkout, controller.signal),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve();
          }, 1000);
        }),
      ]);
  } catch {
    // Attribution availability cannot stop an already-created payment checkout.
  } finally {
    clearTimeout(timer);
    controller.abort();
    navigate();
  }
}
