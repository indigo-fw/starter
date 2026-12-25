import {
  type CardReference,
  cardSealReady,
  customerLookup,
  openCard,
  sealCard,
} from './card-seal';
import { INOVIO } from './config';
import { sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

/** Undefined: this membership began here and has no such row. Null: do not charge. */
export async function readStoredCard(
  client: DbClient,
  membership: string
): Promise<CardReference | null | undefined> {
  const [row] = await client.execute<{ sealed: string | null }>(
    sql`SELECT sealed FROM public.saas_stored_cards
        WHERE provider_id=${INOVIO} AND provider_subscription_id=${membership} LIMIT 1`
  );
  if (!row) return undefined;
  return row.sealed ? openCard(membership, row.sealed) : null;
}

export async function blockStoredCard(client: DbClient, membership: string) {
  await client.execute(
    sql`UPDATE public.saas_stored_cards SET sealed=NULL,updated_at=timezone('UTC',now())
        WHERE provider_id=${INOVIO} AND provider_subscription_id=${membership}`
  );
}

/** Memberships whose stored card belongs to this customer of the processor. */
export async function findStoredCards(client: DbClient, customerId: string) {
  // Without the key no such row can exist or be used.
  if (!customerId || !cardSealReady()) return [];
  return [
    ...(await client.execute<{ membership: string; organizationId: string }>(
      sql`SELECT provider_subscription_id AS membership,organization_id AS "organizationId"
          FROM public.saas_stored_cards
          WHERE provider_id=${INOVIO} AND customer_lookup=${customerLookup(customerId)} LIMIT 50`
    )),
  ];
}

/** The bank replaced the card. A blocked one stays blocked. */
export async function replaceStoredCard(
  client: DbClient,
  membership: string,
  card: CardReference
) {
  await client.execute(
    sql`UPDATE public.saas_stored_cards
        SET sealed=${sealCard(membership, card)},customer_lookup=${customerLookup(card.customerId)},updated_at=timezone('UTC',now())
        WHERE provider_id=${INOVIO} AND provider_subscription_id=${membership} AND sealed IS NOT NULL`
  );
}
