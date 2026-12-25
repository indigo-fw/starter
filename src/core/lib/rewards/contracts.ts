import { z } from 'zod';

const scalar = z.union([
  z.string().max(1000),
  z.number().finite().min(-1000000000).max(1000000000),
  z.boolean(),
  z.null(),
]);
export const rewardPayloadSchema = z
  .record(z.string().min(1).max(64), scalar)
  .refine((value) => Object.keys(value).length <= 20, 'Too many reward fields');
export type RewardPayload = z.infer<typeof rewardPayloadSchema>;
