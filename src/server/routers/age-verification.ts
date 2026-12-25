import { z } from 'zod';

import {
  refreshAgeVerification,
  startAgeVerification,
} from '@/core/lib/access/age-verification';
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { createTRPCRouter, protectedProcedure } from '@/server/trpc';

export const ageVerificationRouter = createTRPCRouter({
  /** Current level, open session and retry state; polls the provider once. */
  status: protectedProcedure.query(({ ctx }) =>
    refreshAgeVerification(ctx.session.user.id)
  ),
  /** Starts or resumes a hosted session; the client navigates to `url`. */
  start: protectedProcedure
    .meta({ mcp: false })
    .input(
      z
        .object({
          provider: z
            .string()
            .regex(/^[a-z][a-z0-9-]{1,39}$/)
            .optional(),
        })
        .optional()
    )
    .mutation(({ ctx, input }) =>
      startAgeVerification({
        userId: ctx.session.user.id,
        providerId: input?.provider,
        callbackBaseUrl: getServerAppUrl(),
      })
    ),
});
