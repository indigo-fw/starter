import { z } from 'zod';

export const ticketViewer = z.strictObject({
  owner: z.string().min(1).max(200),
  organization: z.string().min(1).max(200).nullable(),
});
export type TicketViewer = z.infer<typeof ticketViewer>;

export function matchesTicketViewer(
  viewer: TicketViewer,
  owner: string,
  organization: string | null | undefined
) {
  return (
    viewer.owner === owner && viewer.organization === (organization ?? null)
  );
}
