import { and, asc, eq, isNull, lte } from 'drizzle-orm';

import { registerScheduledPublishTarget } from '@/core/lib/content/scheduled-publish';
import { ContentStatus } from '@/core/types/cms';
import { db } from '@/server/db';
import { cmsCategories } from '@/server/db/schema/categories';
import { cmsPosts } from '@/server/db/schema/cms';

// Re-export the core worker starter for backward compatibility
export { startContentPublishWorker as startContentWorker } from '@/core/lib/content/scheduled-publish';

// ---------------------------------------------------------------------------
// Register content types for scheduled publishing
// ---------------------------------------------------------------------------

// Bound each pass and recheck eligibility in the UPDATE. Another worker or
// an editor may have claimed, withdrawn or rescheduled the row since SELECT.
const batchSize = 500;
function due(table: typeof cmsPosts | typeof cmsCategories) {
  return and(
    eq(table.status, ContentStatus.SCHEDULED),
    lte(table.publishedAt, new Date()),
    isNull(table.deletedAt)
  );
}

registerScheduledPublishTarget({
  name: 'posts',
  entityType: 'post',
  webhookEventPrefix: 'post',

  findScheduled: () =>
    db
      .select({ id: cmsPosts.id, title: cmsPosts.title })
      .from(cmsPosts)
      .where(due(cmsPosts))
      .orderBy(asc(cmsPosts.publishedAt), asc(cmsPosts.id))
      .limit(batchSize),
  publish: async (id) => {
    const [claimed] = await db
      .update(cmsPosts)
      .set({ status: ContentStatus.PUBLISHED, updatedAt: new Date() })
      .where(and(eq(cmsPosts.id, id), due(cmsPosts)))
      .returning({ id: cmsPosts.id, title: cmsPosts.title });
    return claimed ?? false;
  },
});

registerScheduledPublishTarget({
  name: 'categories',
  entityType: 'category',
  webhookEventPrefix: 'category',

  findScheduled: () =>
    db
      .select({ id: cmsCategories.id, title: cmsCategories.name })
      .from(cmsCategories)
      .where(due(cmsCategories))
      .orderBy(asc(cmsCategories.publishedAt), asc(cmsCategories.id))
      .limit(batchSize),
  publish: async (id) => {
    const [claimed] = await db
      .update(cmsCategories)
      .set({ status: ContentStatus.PUBLISHED, updatedAt: new Date() })
      .where(and(eq(cmsCategories.id, id), due(cmsCategories)))
      .returning({ id: cmsCategories.id, title: cmsCategories.name });
    return claimed ?? false;
  },
});
