import { z } from 'zod';

export const structuredTicketSourceSchema = z
  .string()
  .min(1)
  .max(20)
  .regex(/^[a-z][a-z0-9_]{0,19}$/)
  .refine(
    (value) =>
      value !== 'form' && value !== 'chat' && value !== 'staff_outbound'
  );
