import { incrementalStagedSnapshotDigest } from './incremental-snapshot-digest';
import { TRPCError } from '@trpc/server';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const entityReservationIdentity = z
  .object({
    namespace: z.string().uuid(),
    entity: z
      .string()
      .min(1)
      .max(63)
      .regex(/^[a-z][a-z0-9-]*$/),
    sourceKey: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9:_-]+$/),
    nativeId: z.string().uuid(),
    scopeKey: z.string().uuid(),
    lineageSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type EntityReservationIdentity = z.infer<
  typeof entityReservationIdentity
>;

/** Compare permanent minimal identity reservations. Absence never authorizes an import. */
export function compareEntityReservations(input: {
  proposed: readonly EntityReservationIdentity[];
  retained: readonly EntityReservationIdentity[];
  maximum: number;
}) {
  try {
    const maximum = z.number().int().min(1).max(250000).parse(input.maximum);
    if (Buffer.byteLength(JSON.stringify(input)) > 128 * 1024 * 1024)
      throw new TypeError();
    const rows = z.array(entityReservationIdentity).max(maximum);
    const proposed = rows.parse(input.proposed),
      retained = rows.parse(input.retained);
    const sourceKey = (r: EntityReservationIdentity) =>
      JSON.stringify([r.namespace, r.entity, r.sourceKey]);
    const nativeKey = (r: EntityReservationIdentity) =>
      JSON.stringify([r.namespace, r.nativeId]);
    for (const group of [proposed, retained]) {
      if (
        new Set(group.map(sourceKey)).size !== group.length ||
        new Set(group.map(nativeKey)).size !== group.length
      )
        throw new TypeError();
    }
    const bySource = new Map(retained.map((row) => [sourceKey(row), row]));
    const byNative = new Map(retained.map((row) => [nativeKey(row), row]));
    const missing: EntityReservationIdentity[] = [],
      matching: EntityReservationIdentity[] = [];
    const conflicts: {
      nativeId: string;
      reason:
        'lineage_changed' | 'native_reassigned' | 'retained_source_missing';
    }[] = [];
    for (const row of proposed) {
      const old = bySource.get(sourceKey(row)),
        native = byNative.get(nativeKey(row));
      if (native && sourceKey(native) !== sourceKey(row))
        conflicts.push({ nativeId: row.nativeId, reason: 'native_reassigned' });
      else if (old && !isDeepStrictEqual(old, row))
        conflicts.push({ nativeId: row.nativeId, reason: 'lineage_changed' });
      else if (old) matching.push(row);
      else missing.push(row);
    }
    const proposedKeys = new Set(proposed.map(sourceKey));
    for (const row of retained)
      if (!proposedKeys.has(sourceKey(row)))
        conflicts.push({
          nativeId: row.nativeId,
          reason: 'retained_source_missing',
        });
    const ordered = (group: readonly EntityReservationIdentity[]) =>
      [...group].sort((a, b) => sourceKey(a).localeCompare(sourceKey(b)));
    return {
      missing,
      matching,
      conflicts,
      digest: incrementalStagedSnapshotDigest({
        proposed: ordered(proposed),
        retained: ordered(retained),
      }),
    };
  } catch {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Bounded unambiguous entity reservations required',
    });
  }
}
