import { createTRPCRouter, publicProcedure, sectionProcedure } from '../trpc';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getContentType } from '@/config/cms';
import {
  buildAdminList,
  buildStatusCounts,
  createSlugRestoreCheck,
  ensureSlugUnique,
  fetchOrNotFound,
  paginatedResult,
  parsePagination,
  permanentDelete,
  softDelete,
  softRestore,
} from '@/core/crud/admin-crud';
import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import { MAX_PAGE, adminListInput } from '@/core/crud/router-schemas';
import {
  deleteTermRelationshipsByTerm,
  resolveTagsForPosts,
} from '@/core/crud/taxonomy-helpers';
import { slugify } from '@/core/lib/content/slug';
import {
  mergeWithLocaleFallback,
  needsLocaleFallback,
} from '@/core/lib/i18n/locale-fallback';
import { logAudit } from '@/core/lib/infra/audit';
import { ContentStatus } from '@/core/types/cms';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { cmsTermRelationships, cmsTerms } from '@/server/db/schema';

const TAXONOMY_ID = 'tag';

const contentProcedure = sectionProcedure('content');

const crudCols = {
  table: cmsTerms,
  id: cmsTerms.id,
  deleted_at: cmsTerms.deletedAt,
};

// Same scope as the create/update slug checks: slug unique per lang + taxonomy.
const restoreSlugCheck = createSlugRestoreCheck(
  {
    table: cmsTerms,
    idCol: cmsTerms.id,
    slugCol: cmsTerms.slug,
    langCol: cmsTerms.lang,
    deletedAtCol: cmsTerms.deletedAt,
    scopeCols: [cmsTerms.taxonomyId],
  },
  'tag'
);

export const tagsRouter = createTRPCRouter({
  /** Admin: list tags with search, pagination, status tabs */
  list: contentProcedure.input(adminListInput).query(async ({ ctx, input }) => {
    return buildAdminList(
      {
        db: ctx.db,
        cols: {
          table: cmsTerms,
          id: cmsTerms.id,
          deleted_at: cmsTerms.deletedAt,
          lang: cmsTerms.lang,
          // Tags don't use translation_group; pass a dummy col for the interface
          translation_group: cmsTerms.id,
          status: cmsTerms.status,
        },
        input,
        searchColumns: [cmsTerms.name, cmsTerms.slug],
        sortColumns: {
          name: cmsTerms.name,
          order: cmsTerms.order,
          created_at: cmsTerms.createdAt,
        },
        defaultSort: 'created_at',
        extraConditions: [eq(cmsTerms.taxonomyId, TAXONOMY_ID)],
      },
      async ({ where, orderBy, offset, limit }) => {
        return ctx.db
          .select()
          .from(cmsTerms)
          .where(where)
          .orderBy(orderBy)
          .offset(offset)
          .limit(limit);
      }
    );
  }),

  /** Admin: status tab counts */
  counts: contentProcedure.query(async ({ ctx }) => {
    return buildStatusCounts(
      ctx.db,
      {
        table: cmsTerms,
        status: cmsTerms.status,
        deleted_at: cmsTerms.deletedAt,
      },
      eq(cmsTerms.taxonomyId, TAXONOMY_ID)
    );
  }),

  /** Admin: get a single tag by ID */
  get: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return fetchOrNotFound<typeof cmsTerms.$inferSelect>(
        ctx.db,
        cmsTerms,
        input.id,
        'Tag',
        [eq(cmsTerms.taxonomyId, TAXONOMY_ID)]
      );
    }),

  /** Get multiple tags by IDs (for resolving selected tags in TagInput) */
  getByIds: contentProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).max(50) }))
    .query(async ({ ctx, input }) => {
      if (input.ids.length === 0) return [];
      return ctx.db
        .select({ id: cmsTerms.id, name: cmsTerms.name, slug: cmsTerms.slug })
        .from(cmsTerms)
        .where(
          and(
            eq(cmsTerms.taxonomyId, TAXONOMY_ID),
            inArray(cmsTerms.id, input.ids)
          )
        )
        .limit(50);
    }),

  /** Admin: create a new tag */
  create: contentProcedure
    .input(
      z.object({
        name: z.string().min(1).max(255),
        slug: z.string().max(255).optional(),
        lang: z.string().min(2).max(2).default(DEFAULT_LOCALE),
        status: z.number().int().default(ContentStatus.PUBLISHED),
        order: z.number().int().default(0),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const slug = input.slug || slugify(input.name);

      await ensureSlugUnique(
        ctx.db,
        {
          table: cmsTerms,
          slugCol: cmsTerms.slug,
          slug,
          langCol: cmsTerms.lang,
          lang: input.lang,
          deletedAtCol: cmsTerms.deletedAt,
          extraConditions: [eq(cmsTerms.taxonomyId, TAXONOMY_ID)],
        },
        'Tag'
      );

      const [tag] = await ctx.db
        .insert(cmsTerms)
        .values({
          taxonomyId: TAXONOMY_ID,
          name: input.name,
          slug,
          lang: input.lang,
          status: input.status,
          order: input.order,
        })
        .returning();

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.create',
        entityType: 'tag',
        entityId: tag!.id,
        entityTitle: input.name,
      });

      return tag!;
    }),

  /** Admin: update a tag */
  update: contentProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        name: z.string().min(1).max(255).optional(),
        slug: z.string().min(1).max(255).optional(),
        status: z.number().int().optional(),
        order: z.number().int().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...updates } = input;

      const existing = await fetchOrNotFound<typeof cmsTerms.$inferSelect>(
        ctx.db,
        cmsTerms,
        id,
        'Tag',
        [eq(cmsTerms.taxonomyId, TAXONOMY_ID)]
      );

      if (updates.slug && updates.slug !== existing.slug) {
        await ensureSlugUnique(
          ctx.db,
          {
            table: cmsTerms,
            slugCol: cmsTerms.slug,
            slug: updates.slug,
            idCol: cmsTerms.id,
            excludeId: id,
            langCol: cmsTerms.lang,
            lang: existing.lang,
            deletedAtCol: cmsTerms.deletedAt,
            extraConditions: [eq(cmsTerms.taxonomyId, TAXONOMY_ID)],
          },
          'Tag'
        );
      }

      await ctx.db
        .update(cmsTerms)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(cmsTerms.id, id));

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.update',
        entityType: 'tag',
        entityId: id,
        entityTitle: existing.name,
      });

      return { success: true };
    }),

  /** Soft-delete (trash) a tag */
  delete: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await softDelete(ctx.db, crudCols, input.id);
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.delete',
        entityType: 'tag',
        entityId: input.id,
      });
      return { success: true };
    }),

  /** Restore from trash */
  restore: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await softRestore(ctx.db, crudCols, input.id, restoreSlugCheck);
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.restore',
        entityType: 'tag',
        entityId: input.id,
      });
      return { success: true };
    }),

  /** Permanently delete a trashed tag */
  permanentDelete: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await permanentDelete(ctx.db, crudCols, input.id, 'tag', async (tx) => {
        await deleteTermRelationshipsByTerm(tx, input.id, TAXONOMY_ID);
      });
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.permanentDelete',
        entityType: 'tag',
        entityId: input.id,
      });
      return { success: true };
    }),

  /** Tag-input: get or create tag by name */
  getOrCreate: contentProcedure
    .input(
      z.object({
        name: z.string().min(1).max(255),
        lang: z.string().min(2).max(2).default(DEFAULT_LOCALE),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const slug = slugify(input.name);

      // Try to find existing (including soft-deleted)
      const [existing] = await ctx.db
        .select()
        .from(cmsTerms)
        .where(
          and(
            eq(cmsTerms.taxonomyId, TAXONOMY_ID),
            eq(cmsTerms.slug, slug),
            eq(cmsTerms.lang, input.lang)
          )
        )
        .limit(1);

      if (existing) {
        // Restore if trashed, update name if it changed
        if (existing.deletedAt) {
          await ctx.db
            .update(cmsTerms)
            .set({
              deletedAt: null,
              name: input.name,
              status: ContentStatus.PUBLISHED,
              updatedAt: new Date(),
            })
            .where(eq(cmsTerms.id, existing.id));
          return {
            ...existing,
            deletedAt: null,
            name: input.name,
            status: ContentStatus.PUBLISHED,
          };
        }
        return existing;
      }

      // Create — retry on unique constraint race condition
      try {
        const [tag] = await ctx.db
          .insert(cmsTerms)
          .values({
            taxonomyId: TAXONOMY_ID,
            name: input.name,
            slug,
            lang: input.lang,
            status: ContentStatus.PUBLISHED,
          })
          .returning();

        return tag!;
      } catch (err: unknown) {
        // Unique constraint violation (concurrent insert) — re-fetch
        if (isDuplicateKeyError(err)) {
          const [raced] = await ctx.db
            .select()
            .from(cmsTerms)
            .where(
              and(
                eq(cmsTerms.taxonomyId, TAXONOMY_ID),
                eq(cmsTerms.slug, slug),
                eq(cmsTerms.lang, input.lang)
              )
            )
            .limit(1);
          if (raced) return raced;
        }
        throw err;
      }
    }),

  /** Public: get a published tag by slug (respects fallbackToDefault config) */
  getBySlug: publicProcedure
    .input(
      z.object({
        slug: z.string().max(255),
        lang: z.string().max(2).default(DEFAULT_LOCALE),
      })
    )
    .query(async ({ ctx, input }) => {
      const findPublished = (lang: string) =>
        ctx.db
          .select()
          .from(cmsTerms)
          .where(
            and(
              eq(cmsTerms.taxonomyId, TAXONOMY_ID),
              eq(cmsTerms.slug, input.slug),
              eq(cmsTerms.lang, lang),
              eq(cmsTerms.status, ContentStatus.PUBLISHED),
              isNull(cmsTerms.deletedAt)
            )
          )
          .limit(1);

      let [tag] = await findPublished(input.lang);

      let isFallback = false;
      if (!tag && needsLocaleFallback(input.lang)) {
        const ct = getContentType('tag');
        if (ct.fallbackToDefault) {
          [tag] = await findPublished(DEFAULT_LOCALE);
          isFallback = true;
        }
      }

      if (!tag) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Tag not found' });
      }
      return { ...tag, isFallback };
    }),

  /** Public: list published tags (respects fallbackToDefault config) */
  listPublished: publicProcedure
    .input(
      z.object({
        lang: z.string().max(2).default(DEFAULT_LOCALE),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(100),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);

      const fetchTags = (lang: string) =>
        ctx.db
          .select()
          .from(cmsTerms)
          .where(
            and(
              eq(cmsTerms.taxonomyId, TAXONOMY_ID),
              eq(cmsTerms.lang, lang),
              eq(cmsTerms.status, ContentStatus.PUBLISHED),
              isNull(cmsTerms.deletedAt)
            )
          )
          .orderBy(cmsTerms.order)
          .limit(500);

      // Non-default locale: merge if fallbackToDefault is enabled for this type
      const ct = getContentType('tag');
      if (needsLocaleFallback(input.lang) && ct.fallbackToDefault) {
        const [localeItems, defaultItems] = await Promise.all([
          fetchTags(input.lang),
          fetchTags(DEFAULT_LOCALE),
        ]);
        const merged = mergeWithLocaleFallback(localeItems, defaultItems);
        merged.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        const total = merged.length;
        const results = merged.slice(offset, offset + pageSize);
        return paginatedResult(results, total, page, pageSize);
      }

      // Default locale or no fallback: standard DB pagination
      const conditions = and(
        eq(cmsTerms.taxonomyId, TAXONOMY_ID),
        eq(cmsTerms.lang, input.lang),
        eq(cmsTerms.status, ContentStatus.PUBLISHED),
        isNull(cmsTerms.deletedAt)
      );

      const [items, countResult] = await Promise.all([
        ctx.db
          .select()
          .from(cmsTerms)
          .where(conditions)
          .orderBy(cmsTerms.order)
          .offset(offset)
          .limit(pageSize),
        ctx.db
          .select({ count: sql<number>`count(*)` })
          .from(cmsTerms)
          .where(conditions),
      ]);

      const total = Number(countResult[0]?.count ?? 0);
      return paginatedResult(items, total, page, pageSize);
    }),

  /** Public: search tags for autocomplete (with post count) */
  search: publicProcedure
    .input(
      z.object({
        query: z.string().min(1).max(200),
        lang: z.string().max(2).default(DEFAULT_LOCALE),
        limit: z.number().int().min(1).max(50).default(10),
      })
    )
    .query(async ({ ctx, input }) => {
      const pattern = `%${input.query}%`;
      return ctx.db
        .select({
          id: cmsTerms.id,
          name: cmsTerms.name,
          slug: cmsTerms.slug,
          count: sql<number>`count(${cmsTermRelationships.objectId})`.as(
            'count'
          ),
        })
        .from(cmsTerms)
        .leftJoin(
          cmsTermRelationships,
          and(
            eq(cmsTerms.id, cmsTermRelationships.termId),
            eq(cmsTermRelationships.taxonomyId, TAXONOMY_ID)
          )
        )
        .where(
          and(
            eq(cmsTerms.taxonomyId, TAXONOMY_ID),
            eq(cmsTerms.lang, input.lang),
            eq(cmsTerms.status, ContentStatus.PUBLISHED),
            isNull(cmsTerms.deletedAt),
            or(ilike(cmsTerms.name, pattern), ilike(cmsTerms.slug, pattern))
          )
        )
        .groupBy(cmsTerms.id, cmsTerms.name, cmsTerms.slug)
        .orderBy(
          desc(sql`count(${cmsTermRelationships.objectId})`),
          cmsTerms.name
        )
        .limit(input.limit);
    }),

  /** Public: get tags for a specific object (post/category) */
  getForObject: publicProcedure
    .input(z.object({ objectId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const result = await resolveTagsForPosts(ctx.db, [
        { id: input.objectId },
      ]);
      return result[0]?.tags ?? [];
    }),

  /** Public: list popular tags by relationship count */
  listPopular: publicProcedure
    .input(
      z.object({
        lang: z.string().max(2).default(DEFAULT_LOCALE),
        limit: z.number().int().min(1).max(50).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      return ctx.db
        .select({
          id: cmsTerms.id,
          name: cmsTerms.name,
          slug: cmsTerms.slug,
          count: sql<number>`count(${cmsTermRelationships.objectId})`.as(
            'count'
          ),
        })
        .from(cmsTerms)
        .innerJoin(
          cmsTermRelationships,
          and(
            eq(cmsTerms.id, cmsTermRelationships.termId),
            eq(cmsTermRelationships.taxonomyId, TAXONOMY_ID)
          )
        )
        .where(
          and(
            eq(cmsTerms.taxonomyId, TAXONOMY_ID),
            eq(cmsTerms.lang, input.lang),
            eq(cmsTerms.status, ContentStatus.PUBLISHED),
            isNull(cmsTerms.deletedAt)
          )
        )
        .groupBy(cmsTerms.id, cmsTerms.name, cmsTerms.slug)
        .orderBy(desc(sql`count(${cmsTermRelationships.objectId})`))
        .limit(input.limit);
    }),

  /** Admin: bulk soft-delete tags */
  bulkDelete: contentProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).max(50) }))
    .mutation(async ({ ctx, input }) => {
      if (input.ids.length === 0) return { count: 0 };
      await ctx.db
        .update(cmsTerms)
        .set({ deletedAt: new Date() })
        .where(
          and(
            inArray(cmsTerms.id, input.ids),
            eq(cmsTerms.taxonomyId, TAXONOMY_ID),
            isNull(cmsTerms.deletedAt)
          )
        );
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.bulkDelete',
        entityType: 'tag',
        entityId: 'bulk',
        metadata: { ids: input.ids },
      });
      return { count: input.ids.length };
    }),

  /** Admin: bulk permanent delete tags + cleanup relationships */
  bulkPermanentDelete: contentProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).max(50) }))
    .mutation(async ({ ctx, input }) => {
      if (input.ids.length === 0) return { count: 0 };
      for (const id of input.ids) {
        await permanentDelete(ctx.db, crudCols, id, 'tag', async (tx) => {
          await deleteTermRelationshipsByTerm(tx, id, TAXONOMY_ID);
        });
      }
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.bulkPermanentDelete',
        entityType: 'tag',
        entityId: 'bulk',
        metadata: { ids: input.ids },
      });
      return { count: input.ids.length };
    }),

  /** Admin: update status of a single tag (for bulk actions) */
  updateStatus: contentProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        status: z.number().int().min(0).max(2),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await fetchOrNotFound<typeof cmsTerms.$inferSelect>(
        ctx.db,
        cmsTerms,
        input.id,
        'Tag',
        [eq(cmsTerms.taxonomyId, TAXONOMY_ID)]
      );

      await ctx.db
        .update(cmsTerms)
        .set({ status: input.status, updatedAt: new Date() })
        .where(eq(cmsTerms.id, input.id));

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.updateStatus',
        entityType: 'tag',
        entityId: input.id,
        metadata: { status: input.status },
      });

      return { success: true };
    }),

  /** Admin: bulk publish tags */
  bulkPublish: contentProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).max(50) }))
    .mutation(async ({ ctx, input }) => {
      if (input.ids.length === 0) return { count: 0 };
      await ctx.db
        .update(cmsTerms)
        .set({ status: ContentStatus.PUBLISHED, updatedAt: new Date() })
        .where(
          and(
            inArray(cmsTerms.id, input.ids),
            eq(cmsTerms.taxonomyId, TAXONOMY_ID)
          )
        );
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'tag.bulkPublish',
        entityType: 'tag',
        entityId: 'bulk',
        metadata: { ids: input.ids },
      });
      return { count: input.ids.length };
    }),

  /** Admin: taxonomy stats overview */
  stats: contentProcedure.query(async ({ ctx }) => {
    const baseCondition = eq(cmsTerms.taxonomyId, TAXONOMY_ID);

    const [
      totalResult,
      publishedResult,
      relCountResult,
      orphanedResult,
      topTags,
    ] = await Promise.all([
      // Total tags (non-deleted)
      ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(cmsTerms)
        .where(and(baseCondition, isNull(cmsTerms.deletedAt))),
      // Published tags
      ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(cmsTerms)
        .where(
          and(
            baseCondition,
            eq(cmsTerms.status, ContentStatus.PUBLISHED),
            isNull(cmsTerms.deletedAt)
          )
        ),
      // Total relationships
      ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(cmsTermRelationships)
        .where(eq(cmsTermRelationships.taxonomyId, TAXONOMY_ID)),
      // Orphaned tags (0 relationships)
      ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(cmsTerms)
        .leftJoin(
          cmsTermRelationships,
          and(
            eq(cmsTerms.id, cmsTermRelationships.termId),
            eq(cmsTermRelationships.taxonomyId, TAXONOMY_ID)
          )
        )
        .where(
          and(
            baseCondition,
            isNull(cmsTerms.deletedAt),
            sql`${cmsTermRelationships.objectId} is null`
          )
        ),
      // Top 10 tags
      ctx.db
        .select({
          name: cmsTerms.name,
          slug: cmsTerms.slug,
          count: sql<number>`count(${cmsTermRelationships.objectId})`.as(
            'count'
          ),
        })
        .from(cmsTerms)
        .innerJoin(
          cmsTermRelationships,
          and(
            eq(cmsTerms.id, cmsTermRelationships.termId),
            eq(cmsTermRelationships.taxonomyId, TAXONOMY_ID)
          )
        )
        .where(and(baseCondition, isNull(cmsTerms.deletedAt)))
        .groupBy(cmsTerms.name, cmsTerms.slug)
        .orderBy(desc(sql`count(${cmsTermRelationships.objectId})`))
        .limit(10),
    ]);

    return {
      totalTags: Number(totalResult[0]?.count ?? 0),
      publishedTags: Number(publishedResult[0]?.count ?? 0),
      totalRelationships: Number(relCountResult[0]?.count ?? 0),
      orphanedTags: Number(orphanedResult[0]?.count ?? 0),
      topTags,
    };
  }),
});
