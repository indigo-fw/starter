import { z } from 'zod';

const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id = z
  .union([
    z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
    safeInteger,
    z.bigint().min(BigInt(0)).max(BigInt('18446744073709551615')),
  ])
  .transform(String)
  .refine((value) => BigInt(value) <= BigInt('18446744073709551615'));
const counter = z
  .union([
    safeInteger,
    z
      .string()
      .regex(/^(0|[1-9][0-9]{0,15})$/)
      .transform(Number),
    z
      .bigint()
      .min(BigInt(0))
      .max(BigInt(Number.MAX_SAFE_INTEGER))
      .transform(Number),
  ])
  .pipe(safeInteger);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const baselineSchema = z
  .object({
    namespace: z.string().uuid(),
    maximumId: id,
    sourceCount: counter,
    fingerprint,
    maxRecords: counter,
  })
  .strict();
const checkpointSchema = z
  .object({
    namespace: z.string().uuid(),
    maximum_id: id,
    source_count: counter,
    source_digest: fingerprint,
    last_id: id,
    processed: counter,
    completed: z.boolean(),
  })
  .strict();
export interface SnapshotBaseline {
  namespace: string;
  maximumId: string;
  sourceCount: number;
  fingerprint: string;
  maxRecords: number;
}
export interface NumericSnapshotCheckpoint {
  cursor: string;
  processed: number;
  completed: boolean;
}

/** Positive numeric source IDs, fixed snapshot identity and an atomic prefix checkpoint. No I/O. */
export function readNumericSnapshotCheckpoint(
  raw: unknown,
  expected: SnapshotBaseline
): NumericSnapshotCheckpoint {
  const baseline = baselineSchema.safeParse(expected),
    checkpoint = checkpointSchema.safeParse(raw);
  if (!baseline.success || !checkpoint.success)
    throw new TypeError('Invalid numeric snapshot checkpoint');
  const b = baseline.data,
    c = checkpoint.data;
  if (
    b.maxRecords < 1 ||
    b.sourceCount > b.maxRecords ||
    BigInt(b.sourceCount) > BigInt(b.maximumId) ||
    (b.sourceCount === 0) !== (b.maximumId === '0')
  )
    throw new TypeError('Invalid numeric source snapshot bounds');
  if (
    c.namespace !== b.namespace ||
    c.maximum_id !== b.maximumId ||
    c.source_count !== b.sourceCount ||
    c.source_digest !== b.fingerprint
  )
    throw new TypeError(
      'Snapshot checkpoint belongs to a different source baseline'
    );
  if (
    c.processed > b.sourceCount ||
    BigInt(c.last_id) > BigInt(b.maximumId) ||
    BigInt(c.processed) > BigInt(c.last_id) ||
    (c.processed === 0) !== (c.last_id === '0') ||
    (c.processed === b.sourceCount) !== (c.last_id === b.maximumId) ||
    (c.completed &&
      (c.processed !== b.sourceCount || c.last_id !== b.maximumId))
  )
    throw new TypeError('Snapshot checkpoint counters are inconsistent');
  return { cursor: c.last_id, processed: c.processed, completed: c.completed };
}
