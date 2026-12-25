import { type RewardPayload, rewardPayloadSchema } from './contracts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import type { db } from '@/server/db';

export type RewardTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];
export interface RewardScope {
  id: string;
  userId: string;
  organizationId: string;
  source: string;
  sourceId: string;
}
export interface RewardHandler {
  validate: (payload: RewardPayload) => void;
  grant: (
    tx: RewardTransaction,
    scope: Readonly<RewardScope>,
    payload: Readonly<RewardPayload>
  ) => Promise<RewardPayload>;
}
const runtime = globalThis as typeof globalThis & {
  __indigoRewardHandlers?: Map<string, Readonly<RewardHandler>>;
};
const handlers = (runtime.__indigoRewardHandlers ??= new Map<
  string,
  Readonly<RewardHandler>
>());
registerMemoryStat('rewards.handlers', () => handlers.size);
export function registerRewardHandler(type: string, handler: RewardHandler) {
  if (
    !z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,63}$/)
      .safeParse(type).success
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid reward type',
    });
  if (handlers.has(type) || handlers.size >= 32)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Reward handler already registered or limit reached',
    });
  const saved = Object.freeze({ ...handler });
  handlers.set(type, saved);
  return () => {
    if (handlers.get(type) === saved) handlers.delete(type);
  };
}
export function rewardTypes() {
  return [...handlers.keys()].sort();
}
export function validateReward(type: string, payload: RewardPayload) {
  const handler = handlers.get(type);
  if (!handler)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Reward type is not installed: ' + type,
    });
  const checked = rewardPayloadSchema.safeParse(payload);
  if (!checked.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid reward payload',
    });
  try {
    handler.validate(checked.data);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid configuration for reward type ' + type,
    });
  }
  return handler;
}
export async function grantReward(
  tx: RewardTransaction,
  scope: RewardScope,
  type: string,
  payload: RewardPayload
) {
  const checkedScope = z
    .object({
      id: z.string().uuid(),
      userId: z.string().uuid(),
      organizationId: z.string().uuid(),
      source: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
      sourceId: z.string().uuid(),
    })
    .safeParse(scope);
  if (!checkedScope.success)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Invalid reward ownership contract',
    });
  const handler = validateReward(type, payload);
  const receipt = await handler.grant(
    tx,
    Object.freeze(checkedScope.data),
    Object.freeze({ ...payload })
  );
  const checked = rewardPayloadSchema.safeParse(receipt);
  if (!checked.success)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Reward handler returned an invalid receipt',
    });
  return checked.data;
}
