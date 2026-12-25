import { readCardPayment, sameMode } from './card-state';
import { INOVIO, inovioConfig, inovioConfigured } from './config';
import { InovioGateway } from './gateway';
import { and, desc, eq, lt, sql } from 'drizzle-orm';

import { saasPaymentTransactions as payments } from '@/core-payments/schema/payments';
import type { DbClient } from '@/server/db';

/** A charge may wait this long for its answer. */
const IN_FLIGHT_MS = 3 * 60_000;
/** A real answer this fresh proves the gateway works, so no request is spent on asking. */
const ANSWER_FRESH_MS = 10 * 60_000;
/** Without new payments an old outage stops paging. */
const FAULT_STALE_MS = 6 * 60 * 60_000;
const RETRY_MS = 2000;

export interface CardGatewayHealth {
  ok: boolean;
  reason: string | null;
  checked: number;
  /** Charges the gateway never answered. A declined card is an answer. */
  faults: number;
}

/** Whether cards can be charged now: from recent payments, and from a read-only request when they cannot tell. */
export async function cardGatewayHealth(
  db: DbClient,
  window = 3,
  now = Date.now()
): Promise<CardGatewayHealth | null> {
  if (!inovioConfigured()) return null;
  const rows = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.providerId, INOVIO),
        lt(payments.updatedAt, new Date(now - IN_FLIGHT_MS)),
        sql`${payments.rawResponse}->>'stage' NOT IN ('created','challenge')`
      )
    )
    .orderBy(desc(payments.updatedAt))
    .limit(window * 5);
  const recent = rows
    .flatMap((row) => {
      const payment = readCardPayment(row);
      return payment && sameMode(payment) ? [payment] : [];
    })
    .slice(0, window)
    .map(({ state, updatedAt }) => ({
      fault:
        state.outage === true ||
        state.stage === 'submitted' ||
        state.stage === 'finalizing',
      age: now - updatedAt.getTime(),
    }));
  const [newest] = recent;
  const faults = recent.filter((row) => row.fault).length;
  const counts = { checked: recent.length, faults };
  if (newest && !newest.fault && newest.age < ANSWER_FRESH_MS)
    return { ok: true, reason: null, ...counts };

  const gateway = new InovioGateway(inovioConfig());
  let probe = await gateway.probe();
  if (probe === 'unreachable' || probe === 'http_error') {
    // One lost request is no outage.
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    probe = await gateway.probe();
  }
  const reason =
    probe !== 'ok'
      ? `probe_${probe}`
      : newest && faults === recent.length && newest.age < FAULT_STALE_MS
        ? 'transactions_failing'
        : null;
  return { ok: reason === null, reason, ...counts };
}
