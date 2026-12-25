import {
  getAuthorIds,
  getAuthorsForObject,
  syncAuthorRelationships,
} from '../lib/author-helpers';
import { readPublishedAuthors, replacePostAuthors } from '../lib/post-authors';
import { isPublicAuthorSlug, readPublicAuthor } from '../lib/public-author';
import { cmsAuthorRelationships, cmsAuthors } from '../schema/authors';
import { TRPCError } from '@trpc/server';
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';

import { CONTENT_TYPES } from '@/config/cms';
import {
  ensureSlugUnique,
  fetchOrNotFound,
  paginatedResult,
  parsePagination,
} from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import { setCmsPostAuthors } from '@/core/lib/content/cms-post-authors';
import { logAudit } from '@/core/lib/infra/audit';
import { ContentStatus } from '@/core/types/cms';
import { cmsPosts } from '@/server/db/schema/cms';
import {
  createTRPCRouter,
  publicProcedure,
  sectionProcedure,
} from '@/server/trpc';

const contentProcedure = sectionProcedure('content');
setCmsPostAuthors({
  async read(db, postId, contentType) {
    const rows = await getAuthorsForObject(db, postId, contentType);
    return rows.map(({ id, name }) => ({ id, name }));
  },
  publicByline: readPublishedAuthors,
  replace: replacePostAuthors,
});
const authorSlug = z
  .string()
  .max(255)
  .refine(isPublicAuthorSlug, 'Invalid author slug');

export const authorsRouter = createTRPCRouter({
  // ── Admin ──────────────────────────────────────────────────────────────────

  /** List authors with search + pagination */
  list: contentProcedure
    .input(
      z.object({
        search: z.string().max(100).optional(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);
      const where = input.search
        ? ilike(cmsAuthors.name, `%${input.search}%`)
        : undefined;

      const [items, [countRow]] = await Promise.all([
        ctx.db
          .select()
          .from(cmsAuthors)
          .where(where)
          .orderBy(asc(cmsAuthors.name))
          .offset(offset)
          .limit(pageSize),
        ctx.db.select({ count: count() }).from(cmsAuthors).where(where),
      ]);

      return paginatedResult(items, countRow?.count ?? 0, page, pageSize);
    }),

  /** Get single author by ID */
  get: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return fetchOrNotFound<typeof cmsAuthors.$inferSelect>(
        ctx.db,
        cmsAuthors,
        input.id,
        'Author'
      );
    }),

  /** Create author */
  create: contentProcedure
    .input(
      z.object({
        name: z.string().min(1).max(255),
        slug: authorSlug,
        bio: z.string().max(5000).optional(),
        avatar: z.string().max(1024).optional(),
        socialUrls: z.string().max(2000).optional(),
        userId: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await ensureSlugUnique(
        ctx.db,
        { table: cmsAuthors, slugCol: cmsAuthors.slug, slug: input.slug },
        'Author'
      );

      const [author] = await ctx.db
        .insert(cmsAuthors)
        .values({
          name: input.name,
          slug: input.slug,
          bio: input.bio ?? null,
          avatar: input.avatar ?? null,
          socialUrls: input.socialUrls ?? null,
          userId: input.userId ?? null,
        })
        .returning();

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'create',
        entityType: 'author',
        entityId: author!.id,
        entityTitle: author!.name,
      });

      return author!;
    }),

  /** Update author */
  update: contentProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        name: z.string().min(1).max(255).optional(),
        slug: authorSlug.optional(),
        bio: z.string().max(5000).optional().nullable(),
        avatar: z.string().max(1024).optional().nullable(),
        socialUrls: z.string().max(2000).optional().nullable(),
        userId: z.string().optional().nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...updates } = input;

      if (updates.slug) {
        await ensureSlugUnique(
          ctx.db,
          {
            table: cmsAuthors,
            slugCol: cmsAuthors.slug,
            slug: updates.slug,
            idCol: cmsAuthors.id,
            excludeId: id,
          },
          'Author'
        );
      }

      await ctx.db
        .update(cmsAuthors)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(cmsAuthors.id, id));

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'update',
        entityType: 'author',
        entityId: id,
        entityTitle: updates.name ?? '',
      });
    }),

  /** Delete author */
  delete: contentProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.delete(cmsAuthors).where(eq(cmsAuthors.id, input.id));

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'delete',
        entityType: 'author',
        entityId: input.id,
      });
    }),

  /** List authors for picker (lightweight) */
  candidates: contentProcedure
    .input(z.object({ search: z.string().max(100).optional() }).optional())
    .query(async ({ ctx, input }) => {
      const where = input?.search
        ? ilike(cmsAuthors.name, `%${input.search}%`)
        : undefined;
      return ctx.db
        .select({
          id: cmsAuthors.id,
          name: cmsAuthors.name,
          avatar: cmsAuthors.avatar,
        })
        .from(cmsAuthors)
        .where(where)
        .orderBy(asc(cmsAuthors.name))
        .limit(50);
    }),

  /** Sync author relationships for a content object */
  syncRelationships: contentProcedure
    .input(
      z.object({
        objectId: z.string().uuid(),
        contentType: z.string().max(50),
        authorIds: z.array(z.string().uuid()).max(20),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const isPost = CONTENT_TYPES.some(
        ({ id, postType }) => id === input.contentType && postType !== undefined
      );
      await ctx.db.transaction((tx) =>
        (isPost ? replacePostAuthors : syncAuthorRelationships)(
          tx,
          input.objectId,
          input.contentType,
          input.authorIds
        )
      );
    }),

  /** Get author IDs for a content object (admin form) */
  getRelationships: contentProcedure
    .input(
      z.object({ objectId: z.string().uuid(), contentType: z.string().max(50) })
    )
    .query(async ({ ctx, input }) => {
      return getAuthorIds(ctx.db, input.objectId, input.contentType);
    }),

  // ── Public ─────────────────────────────────────────────────────────────────

  /** Get author by slug (profile page) */
  getBySlug: publicProcedure
    .input(z.object({ slug: z.string().max(255) }))
    .query(async ({ ctx, input }) => {
      const author = await readPublicAuthor(ctx.db, input.slug);
      if (!author)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Author not found' });
      return author;
    }),

  /** Get published posts by author (author archive page) */
  getPostsByAuthor: publicProcedure
    .input(
      z.object({
        authorId: z.string().uuid(),
        lang: z.string().max(2).default('en'),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(50).default(10),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);
      const contentTypeMatches = CONTENT_TYPES.flatMap(
        ({ id, postType, postFormFields, authorInJsonLd }) =>
          postType === undefined ||
          (!postFormFields?.authors && !authorInJsonLd)
            ? []
            : [
                and(
                  eq(cmsPosts.type, postType),
                  eq(cmsAuthorRelationships.contentType, id)
                ),
              ]
      );
      const visible = and(
        eq(cmsAuthorRelationships.authorId, input.authorId),
        eq(cmsPosts.status, ContentStatus.PUBLISHED),
        eq(cmsPosts.lang, input.lang),
        isNull(cmsPosts.deletedAt),
        or(isNull(cmsPosts.publishedAt), lte(cmsPosts.publishedAt, new Date())),
        or(...contentTypeMatches) ?? sql`false`
      );

      const baseQuery = ctx.db
        .select({
          id: cmsPosts.id,
          type: cmsPosts.type,
          title: cmsPosts.title,
          slug: cmsPosts.slug,
          metaDescription: cmsPosts.metaDescription,
          featuredImage: cmsPosts.featuredImage,
          publishedAt: cmsPosts.publishedAt,
          noindex: cmsPosts.noindex,
        })
        .from(cmsPosts)
        .innerJoin(
          cmsAuthorRelationships,
          eq(cmsPosts.id, cmsAuthorRelationships.objectId)
        )
        .where(visible);

      const [items, [countRow]] = await Promise.all([
        baseQuery
          .orderBy(desc(cmsPosts.publishedAt), asc(cmsPosts.id))
          .offset(offset)
          .limit(pageSize),
        ctx.db
          .select({ count: count() })
          .from(cmsPosts)
          .innerJoin(
            cmsAuthorRelationships,
            eq(cmsPosts.id, cmsAuthorRelationships.objectId)
          )
          .where(visible),
      ]);

      return paginatedResult(items, countRow?.count ?? 0, page, pageSize);
    }),

  /** Get authors for a content object (frontend rendering) */
  getForObject: publicProcedure
    .input(
      z.object({ objectId: z.string().uuid(), contentType: z.string().max(50) })
    )
    .query(async ({ ctx, input }) => {
      return readPublishedAuthors(ctx.db, input.objectId, input.contentType);
    }),

  /** List all author slugs + updatedAt for sitemap generation */
  sitemapEntries: publicProcedure.query(async ({ ctx }) => {
    return ctx.db
      .select({ slug: cmsAuthors.slug, updatedAt: cmsAuthors.updatedAt })
      .from(cmsAuthors)
      .orderBy(asc(cmsAuthors.name))
      .limit(1000);
  }),
});
