import { TRPCError } from '@trpc/server';

import type { DbClient } from '@/server/db';

export class RecentSessionRequired extends TRPCError {
  constructor() {
    super({ code: 'FORBIDDEN', message: 'Account verification required' });
  }
}

export type HandoffDecision = 'allow' | 'deny' | { challenge: string };
type SessionPolicy = {
  handoff: (
    userId: string,
    sessionId: string,
    returnPath: string
  ) => Promise<HandoffDecision>;
  automation: (userId: string, database?: DbClient) => Promise<boolean>;
  recent: (
    userId: string,
    sessionId: string,
    database?: DbClient
  ) => Promise<boolean>;
};
const runtime = globalThis as typeof globalThis & {
  __indigoSessionPolicy?: SessionPolicy;
};
export function registerSessionPolicy(policy: SessionPolicy) {
  runtime.__indigoSessionPolicy = policy;
}
/** The destination has a separate browser session and may require its own proof. */
export async function handoffDecision(
  userId: string,
  sessionId: string,
  returnPath: string
): Promise<HandoffDecision> {
  const policy = runtime.__indigoSessionPolicy;
  return policy ? policy.handoff(userId, sessionId, returnPath) : 'allow';
}
export async function allowsAutomation(userId: string, database?: DbClient) {
  const policy = runtime.__indigoSessionPolicy;
  return policy ? policy.automation(userId, database) : true;
}
export async function requireRecentSession(
  userId: string,
  sessionId?: string,
  database?: DbClient
) {
  const policy = runtime.__indigoSessionPolicy;
  if (
    policy &&
    (!sessionId || !(await policy.recent(userId, sessionId, database)))
  ) {
    throw new RecentSessionRequired();
  }
}
