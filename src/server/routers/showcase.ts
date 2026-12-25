import { createTRPCRouter, publicProcedure, sectionProcedure } from '../trpc';
import { TRPCError } from '@trpc/server';
import crypto from 'crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getContentType } from '@/config/cms';
import {
  buildAdminList,
  buildStatusCounts,
  createSlugRestoreCheck,
  ensureSlugUnique,
  fetchOrNotFound,
  generateCopySlug,
  getTranslationSiblings,
  insertOrConflict,
  paginatedResult,
  parsePagination,
  permanentDelete,
  prepareTranslationCopy,
  resolveUniqueSlug,
  serializeExport,
  softDelete,
  softRestore,
  updateContentStatus,
} from '@/core/crud/admin-crud';
import { updateWithRevision } from '@/core/crud/cms-helpers';
import {
  MAX_PAGE,
  adminListInput,
  exportBulkInput,
} from '@/core/crud/router-schemas';
import {
  createTableSlugResolver,
  createTableTargetResolver,
  registerSlugResolver,
} from '@/core/crud/slug-redirects';
import {
  deleteAllTermRelationships,
  getTermRelationships,
  syncTermRelationships,
} from '@/core/crud/taxonomy-helpers';
import { broadcastCmsLinkInvalidation } from '@/core/lib/content/cms-link-sync';
import { publicationDue } from '@/core/lib/content/publication-time';
import {
  mergeWithLocaleFallback,
  needsLocaleFallback,
} from '@/core/lib/i18n/locale-fallback';
import { logAudit } from '@/core/lib/infra/audit';
import { createLogger } from '@/core/lib/infra/logger';
import { ContentStatus } from '@/core/types/cms';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { env } from '@/lib/env';
import { cmsShowcase } from '@/server/db/schema';
import { createFieldTranslator } from '@/server/translation/translate-fields';

const logger = createLogger('showcase-router');
const contentProcedure = sectionProcedure('content');

const CARD_TYPES = ['video', 'image', 'richtext'] as const;
const VARIANTS = ['shorts', 'contained', 'full'] as const;

const SHOWCASE_SNAPSHOT_KEYS = [
  'title',
  'slug',
  'description',
  'cardType',
  'variant',
  'mediaUrl',
  'thumbnailUrl',
  'status',
  'sortOrder',
  'metaDescription',
  'seoTitle',
  'noindex',
  'publishedAt',
  'lang',
] as const;

const crudCols = {
  table: cmsShowcase,
  id: cmsShowcase.id,
  deleted_at: cmsShowcase.deletedAt,
};

const restoreSlugCheck = createSlugRestoreCheck(
  {
    table: cmsShowcase,
    idCol: cmsShowcase.id,
    slugCol: cmsShowcase.slug,
    langCol: cmsShowcase.lang,
    deletedAtCol: cmsShowcase.deletedAt,
  },
  'showcase item'
);

// `update` writes slug redirects as contentType 'showcase'; resolve them here.
registerSlugResolver(
  'showcase',
  createTableSlugResolver({
    table: cmsShowcase,
    id: cmsShowcase.id,
    slug: cmsShowcase.slug,
    deletedAt: cmsShowcase.deletedAt,
  }),
  createTableTargetResolver({
    table: cmsShowcase,
    id: cmsShowcase.id,
    slug: cmsShowcase.slug,
    title: cmsShowcase.title,
  })
);

export const showcaseRouter = createTRPCRouter({
  list: contentProcedure.input(adminListInput).query(async ({ ctx, input }) => {
    return buildAdminList(
      {
        db: ctx.db,
        cols: {
          table: cmsShowcase,
          id: cmsShowcase.id,
          deleted_at: cmsShowcase.deletedAt,
          lang: cmsShowcase.lang,
          translation_group: cmsShowcase.translationGroup,
          status: cmsShowcase.status,
        },
        input,
        searchColumns: [cmsShowcase.title, cmsShowcase.slug],
        sortColumns: {
          title: cmsShowcase.title,
          created_at: cmsShowcase.createdAt,
          updated_at: cmsShowcase.updatedAt,
          sort_order: cmsShowcase.sortOrder,
        },
        defaultSort: 'updated_at',
      },
      async ({ where, orderBy, offset, limit }) => {
        return ctx.db
          .select()
          .from(cmsShowcase)
          .where(where)
          .orderBy(orderBy)
          .offset(offset)
          .limit(limit);
      }
    );
  }),

  counts: contentProcedure.query(async ({ ctx }) => {
    return buildStatusCounts(ctx.db, {
      table: cmsShowcase,
      status: cmsShowcase.status,
      deleted_at: cmsShowcase.deletedAt,
    });
  }),

  get: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const item = await fetchOrNotFound<typeof cmsShowcase.$inferSelect>(
        ctx.db,
        cmsShowcase,
        input.id,
        'Showcase item'
      );
      const rels = await getTermRelationships(ctx.db, item.id, 'tag');
      const tagIds = rels.map((r) => r.termId);
      return { ...item, tagIds };
    }),

  create: contentProcedure
    .input(
      z.object({
        title: z.string().min(1).max(255),
        // Empty = derive from `title` (auto-suffixed on collision); a typed slug CONFLICTs.
        slug: z.string().max(255),
        lang: z.string().min(2).max(2),
        description: z.string().default(''),
        cardType: z.enum(CARD_TYPES).default('richtext'),
        variant: z.enum(VARIANTS).default('full'),
        mediaUrl: z.string().max(2048).optional(),
        thumbnailUrl: z.string().max(2048).optional(),
        status: z.number().int().default(ContentStatus.DRAFT),
        sortOrder: z.number().int().min(0).max(32767).default(0),
        metaDescription: z.string().max(500).optional(),
        seoTitle: z.string().max(255).optional(),
        noindex: z.boolean().default(false),
        publishedAt: z.string().datetime().optional(),
        translationGroup: z.string().uuid().optional(),
        fallbackToDefault: z.boolean().optional(),
        tagIds: z.array(z.string().uuid()).max(50).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { tagIds, ...itemInput } = input;

      let slug = itemInput.slug;
      if (slug) {
        await ensureSlugUnique(
          ctx.db,
          {
            table: cmsShowcase,
            slugCol: cmsShowcase.slug,
            slug,
            langCol: cmsShowcase.lang,
            lang: itemInput.lang,
            deletedAtCol: cmsShowcase.deletedAt,
          },
          'Showcase item'
        );
      } else {
        slug = await resolveUniqueSlug(
          ctx.db,
          {
            table: cmsShowcase,
            slug: cmsShowcase.slug,
            lang: cmsShowcase.lang,
            deletedAt: cmsShowcase.deletedAt,
          },
          itemInput.title,
          { lang: itemInput.lang }
        );
      }

      const previewToken = crypto.randomBytes(32).toString('hex');

      const [item] = await insertOrConflict(cmsShowcase, itemInput.lang, () =>
        ctx.db
          .insert(cmsShowcase)
          .values({
            title: itemInput.title,
            slug,
            lang: itemInput.lang,
            description: itemInput.description,
            cardType: itemInput.cardType,
            variant: itemInput.variant,
            mediaUrl: itemInput.mediaUrl ?? null,
            thumbnailUrl: itemInput.thumbnailUrl ?? null,
            status: itemInput.status,
            sortOrder: itemInput.sortOrder,
            metaDescription: itemInput.metaDescription ?? null,
            seoTitle: itemInput.seoTitle ?? null,
            noindex: itemInput.noindex,
            publishedAt: itemInput.publishedAt
              ? new Date(itemInput.publishedAt)
              : null,
            previewToken,
            translationGroup: itemInput.translationGroup ?? null,
            fallbackToDefault: itemInput.fallbackToDefault ?? null,
            createdBy: ctx.session.user.id,
          })
          .returning()
      );

      if (tagIds?.length && item) {
        await syncTermRelationships(ctx.db, item.id, 'tag', tagIds);
      }

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'create',
        entityType: 'showcase',
        entityId: item!.id,
        entityTitle: item!.title,
      });

      broadcastCmsLinkInvalidation();
      return item!;
    }),

  duplicate: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const original = await fetchOrNotFound<typeof cmsShowcase.$inferSelect>(
        ctx.db,
        cmsShowcase,
        input.id,
        'Showcase item'
      );

      const copySlug = await generateCopySlug(
        ctx.db,
        cmsShowcase,
        cmsShowcase.slug,
        cmsShowcase.deletedAt,
        original.slug,
        cmsShowcase.lang,
        original.lang
      );

      const previewToken = crypto.randomBytes(32).toString('hex');

      const [copy] = await ctx.db
        .insert(cmsShowcase)
        .values({
          title: original.title + ' (Copy)',
          slug: copySlug,
          lang: original.lang,
          description: original.description,
          cardType: original.cardType,
          variant: original.variant,
          mediaUrl: original.mediaUrl,
          thumbnailUrl: original.thumbnailUrl,
          status: ContentStatus.DRAFT,
          sortOrder: original.sortOrder,
          metaDescription: original.metaDescription,
          seoTitle: original.seoTitle,
          noindex: original.noindex,
          publishedAt: null,
          previewToken,
          createdBy: ctx.session.user.id,
        })
        .returning();

      // Copy tag relationships
      const originalRels = await getTermRelationships(ctx.db, input.id);
      const tagIds = originalRels
        .filter((r) => r.taxonomyId === 'tag')
        .map((r) => r.termId);
      if (tagIds.length > 0) {
        await syncTermRelationships(ctx.db, copy!.id, 'tag', tagIds);
      }

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'duplicate',
        entityType: 'showcase',
        entityId: copy!.id,
        entityTitle: copy!.title,
        metadata: { originalId: input.id },
      });

      broadcastCmsLinkInvalidation();
      return copy!;
    }),

  duplicateAsTranslation: contentProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        targetLang: z.string().min(2).max(5),
        autoTranslate: z.boolean().default(false),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const source = await fetchOrNotFound<typeof cmsShowcase.$inferSelect>(
        ctx.db,
        cmsShowcase,
        input.id,
        'Showcase item'
      );

      let title = source.title;
      let description = source.description;
      let metaDescription = source.metaDescription;
      let seoTitle = source.seoTitle;

      if (input.autoTranslate && env.DEEPL_API_KEY) {
        const sl = source.lang ?? DEFAULT_LOCALE;
        const tl = input.targetLang;
        const safe = createFieldTranslator(tl, sl, logger);
        [title, description, metaDescription, seoTitle] = await Promise.all([
          safe('title', title),
          safe('description', description),
          safe('metaDescription', metaDescription),
          safe('seoTitle', seoTitle),
        ]);
      }

      const { slug, translationGroup, previewToken } =
        await prepareTranslationCopy(
          ctx.db,
          cmsShowcase,
          {
            id: cmsShowcase.id,
            slug: cmsShowcase.slug,
            lang: cmsShowcase.lang,
            deletedAt: cmsShowcase.deletedAt,
            translationGroup: cmsShowcase.translationGroup,
          },
          input.id,
          source.slug,
          source.translationGroup,
          input.targetLang
        );

      const [newItem] = await insertOrConflict(
        cmsShowcase,
        input.targetLang,
        () =>
          ctx.db
            .insert(cmsShowcase)
            .values({
              title,
              slug,
              lang: input.targetLang,
              description,
              cardType: source.cardType,
              variant: source.variant,
              mediaUrl: source.mediaUrl,
              thumbnailUrl: source.thumbnailUrl,
              status: ContentStatus.DRAFT,
              sortOrder: source.sortOrder,
              metaDescription,
              seoTitle,
              noindex: source.noindex,
              publishedAt: null,
              previewToken,
              translationGroup,
              fallbackToDefault: source.fallbackToDefault,
              createdBy: ctx.session.user.id,
            })
            .returning()
      );

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'duplicate',
        entityType: 'showcase',
        entityId: newItem!.id,
        entityTitle: newItem!.title,
        metadata: {
          originalId: input.id,
          targetLang: input.targetLang,
          autoTranslate: input.autoTranslate,
        },
      });

      broadcastCmsLinkInvalidation();
      return { id: newItem!.id, slug: newItem!.slug };
    }),

  getTranslationSiblings: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return getTranslationSiblings(
        ctx.db,
        cmsShowcase,
        cmsShowcase.id,
        cmsShowcase.translationGroup,
        cmsShowcase.lang,
        cmsShowcase.slug,
        cmsShowcase.deletedAt,
        input.id
      );
    }),

  exportBulk: contentProcedure
    .input(exportBulkInput)
    .query(async ({ ctx, input }) => {
      const items = await ctx.db
        .select({
          id: cmsShowcase.id,
          title: cmsShowcase.title,
          slug: cmsShowcase.slug,
          description: cmsShowcase.description,
          cardType: cmsShowcase.cardType,
          variant: cmsShowcase.variant,
          mediaUrl: cmsShowcase.mediaUrl,
          thumbnailUrl: cmsShowcase.thumbnailUrl,
          status: cmsShowcase.status,
          sortOrder: cmsShowcase.sortOrder,
          lang: cmsShowcase.lang,
          metaDescription: cmsShowcase.metaDescription,
          seoTitle: cmsShowcase.seoTitle,
          publishedAt: cmsShowcase.publishedAt,
          createdAt: cmsShowcase.createdAt,
          updatedAt: cmsShowcase.updatedAt,
        })
        .from(cmsShowcase)
        .where(inArray(cmsShowcase.id, input.ids));

      const headers = [
        'id',
        'title',
        'slug',
        'cardType',
        'variant',
        'status',
        'lang',
        'sortOrder',
        'mediaUrl',
        'thumbnailUrl',
        'metaDescription',
        'seoTitle',
        'publishedAt',
        'createdAt',
        'updatedAt',
        'description',
      ];
      return serializeExport(
        items as Record<string, unknown>[],
        headers,
        input.format
      );
    }),

  update: contentProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        title: z.string().min(1).max(255).optional(),
        slug: z.string().min(1).max(255).optional(),
        description: z.string().optional(),
        cardType: z.enum(CARD_TYPES).optional(),
        variant: z.enum(VARIANTS).optional(),
        mediaUrl: z.string().max(2048).optional().nullable(),
        thumbnailUrl: z.string().max(2048).optional().nullable(),
        status: z.number().int().optional(),
        sortOrder: z.number().int().min(0).max(32767).optional(),
        metaDescription: z.string().max(500).optional().nullable(),
        seoTitle: z.string().max(255).optional().nullable(),
        noindex: z.boolean().optional(),
        publishedAt: z.string().datetime().optional().nullable(),
        translationGroup: z.string().uuid().optional().nullable(),
        fallbackToDefault: z.boolean().optional().nullable(),
        tagIds: z.array(z.string().uuid()).max(50).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, tagIds, ...updates } = input;

      const existing = await fetchOrNotFound<typeof cmsShowcase.$inferSelect>(
        ctx.db,
        cmsShowcase,
        id,
        'Showcase item'
      );

      if (updates.slug && updates.slug !== existing.slug) {
        await ensureSlugUnique(
          ctx.db,
          {
            table: cmsShowcase,
            slugCol: cmsShowcase.slug,
            slug: updates.slug,
            idCol: cmsShowcase.id,
            excludeId: id,
            langCol: cmsShowcase.lang,
            lang: existing.lang,
            deletedAtCol: cmsShowcase.deletedAt,
          },
          'Showcase item'
        );
      }

      await updateWithRevision({
        db: ctx.db,
        contentType: 'showcase',
        contentId: id,
        oldRecord: existing,
        snapshotKeys: [...SHOWCASE_SNAPSHOT_KEYS],
        userId: ctx.session.user.id,
        oldSlug: existing.slug,
        newSlug: updates.slug,
        urlPrefix: '/showcase/',
        doUpdate: async (db) => {
          await db
            .update(cmsShowcase)
            .set({
              ...updates,
              publishedAt:
                updates.publishedAt !== undefined
                  ? updates.publishedAt
                    ? new Date(updates.publishedAt)
                    : null
                  : undefined,
              updatedAt: new Date(),
            })
            .where(eq(cmsShowcase.id, id));
        },
      });

      if (tagIds !== undefined) {
        await syncTermRelationships(ctx.db, id, 'tag', tagIds);
      }

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'update',
        entityType: 'showcase',
        entityId: id,
        entityTitle: updates.title ?? existing.title,
      });

      broadcastCmsLinkInvalidation();
      return { success: true };
    }),

  updateStatus: contentProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        status: z.number().int().min(0).max(2),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await updateContentStatus(
        ctx.db,
        cmsShowcase,
        cmsShowcase.id,
        cmsShowcase.status,
        cmsShowcase.publishedAt,
        cmsShowcase.updatedAt,
        input.id,
        input.status,
        'Showcase item'
      );

      const action =
        input.status === ContentStatus.PUBLISHED ? 'publish' : 'unpublish';
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action,
        entityType: 'showcase',
        entityId: input.id,
      });

      broadcastCmsLinkInvalidation();
      return { success: true };
    }),

  delete: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await softDelete(ctx.db, crudCols, input.id);
      broadcastCmsLinkInvalidation();
      return { success: true };
    }),

  restore: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await softRestore(ctx.db, crudCols, input.id, restoreSlugCheck);
      broadcastCmsLinkInvalidation();
      return { success: true };
    }),

  permanentDelete: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await permanentDelete(
        ctx.db,
        crudCols,
        input.id,
        'showcase',
        async (tx) => {
          await deleteAllTermRelationships(tx, input.id);
        }
      );
      broadcastCmsLinkInvalidation();
      return { success: true };
    }),

  /** Public: get a published showcase item by slug */
  getBySlug: publicProcedure
    .input(
      z.object({
        slug: z.string().max(255),
        lang: z.string().max(2).default(DEFAULT_LOCALE),
        previewToken: z.string().max(64).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      if (input.previewToken) {
        const [item] = await ctx.db
          .select()
          .from(cmsShowcase)
          .where(
            and(
              eq(cmsShowcase.slug, input.slug),
              eq(cmsShowcase.lang, input.lang),
              eq(cmsShowcase.previewToken, input.previewToken),
              isNull(cmsShowcase.deletedAt)
            )
          )
          .limit(1);

        if (item) {
          const { previewToken: _pt, ...rest } = item;
          return rest;
        }
      }

      const findPublished = (lang: string) =>
        ctx.db
          .select()
          .from(cmsShowcase)
          .where(
            and(
              eq(cmsShowcase.slug, input.slug),
              eq(cmsShowcase.lang, lang),
              eq(cmsShowcase.status, ContentStatus.PUBLISHED),
              publicationDue(cmsShowcase.publishedAt),
              isNull(cmsShowcase.deletedAt)
            )
          )
          .limit(1);

      let [item] = await findPublished(input.lang);

      let isFallback = false;
      if (!item && needsLocaleFallback(input.lang)) {
        const ct = getContentType('showcase');
        if (ct.fallbackToDefault) {
          [item] = await findPublished(DEFAULT_LOCALE);
          isFallback = true;
        }
      }

      if (!item) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Showcase item not found',
        });
      }
      const { previewToken: _pt, ...rest } = item;
      return { ...rest, isFallback };
    }),

  /** Public: list published showcase items ordered by sortOrder.
   *  Non-default locales: merges locale items + EN fallbacks. */
  listPublished: publicProcedure
    .input(
      z.object({
        lang: z.string().max(2).default(DEFAULT_LOCALE),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(100),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input, 100);

      const fetchItems = (lang: string) =>
        ctx.db
          .select()
          .from(cmsShowcase)
          .where(
            and(
              eq(cmsShowcase.lang, lang),
              eq(cmsShowcase.status, ContentStatus.PUBLISHED),
              publicationDue(cmsShowcase.publishedAt),
              isNull(cmsShowcase.deletedAt)
            )
          )
          .orderBy(cmsShowcase.sortOrder, desc(cmsShowcase.createdAt))
          .limit(5000);

      // Non-default locale: merge locale + EN fallbacks, paginate in JS
      const ct = getContentType('showcase');
      if (needsLocaleFallback(input.lang) && ct.fallbackToDefault) {
        const [localeItems, defaultItems] = await Promise.all([
          fetchItems(input.lang),
          fetchItems(DEFAULT_LOCALE),
        ]);
        const merged = mergeWithLocaleFallback(localeItems, defaultItems);
        merged.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        const total = merged.length;
        const results = merged
          .slice(offset, offset + pageSize)
          .map(({ previewToken: _pt, ...rest }) => rest);
        return paginatedResult(results, total, page, pageSize);
      }

      // Default locale: standard DB-level pagination
      const baseConditions = and(
        eq(cmsShowcase.lang, input.lang),
        eq(cmsShowcase.status, ContentStatus.PUBLISHED),
        publicationDue(cmsShowcase.publishedAt),
        isNull(cmsShowcase.deletedAt)
      );

      const [items, countResult] = await Promise.all([
        ctx.db
          .select()
          .from(cmsShowcase)
          .where(baseConditions)
          .orderBy(cmsShowcase.sortOrder, desc(cmsShowcase.createdAt))
          .offset(offset)
          .limit(pageSize),
        ctx.db
          .select({ count: sql<number>`count(*)` })
          .from(cmsShowcase)
          .where(baseConditions),
      ]);

      const total = Number(countResult[0]?.count ?? 0);
      return paginatedResult(
        items.map(({ previewToken: _pt, ...rest }) => rest),
        total,
        page,
        pageSize
      );
    }),
});
