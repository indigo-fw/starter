import { syncAuthorRelationships } from './author-helpers';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, inArray, isNull, lte, or } from 'drizzle-orm';

import { CONTENT_TYPES } from '@/config/cms';
import { isPublicAuthorSlug } from '@/core-authors/lib/public-author';
import {
  cmsAuthorRelationships,
  cmsAuthors,
} from '@/core-authors/schema/authors';
import { ContentStatus } from '@/core/types/cms';
import type { DbClient } from '@/server/db';
import { cmsPosts } from '@/server/db/schema/cms';

export async function replacePostAuthors(
  tx: DbClient,
  postId: string,
  contentType: string,
  authorIds: string[]
) {
  const type = CONTENT_TYPES.find(({ id }) => id === contentType);
  if (type?.postType === undefined)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid CMS post type',
    });
  const [post] = await tx
    .select({ id: cmsPosts.id })
    .from(cmsPosts)
    .where(
      and(
        eq(cmsPosts.id, postId),
        eq(cmsPosts.type, type.postType),
        isNull(cmsPosts.deletedAt)
      )
    )
    .limit(1)
    .for('update');
  if (!post)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Post not found' });
  if (authorIds.length > 0) {
    const profiles = await tx
      .select({ id: cmsAuthors.id, slug: cmsAuthors.slug })
      .from(cmsAuthors)
      .where(inArray(cmsAuthors.id, authorIds))
      .orderBy(asc(cmsAuthors.id))
      .limit(20)
      .for('share');
    if (
      profiles.length !== authorIds.length ||
      profiles.some(({ slug }) => !isPublicAuthorSlug(slug))
    )
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'An editorial author is unavailable',
      });
  }
  await syncAuthorRelationships(tx, postId, contentType, authorIds);
}

/** Public readers recheck visibility in the same statement as author selection. */
export async function readPublishedAuthors(
  db: DbClient,
  postId: string,
  contentType: string
) {
  const type = CONTENT_TYPES.find(({ id }) => id === contentType);
  if (
    type?.postType === undefined ||
    (!type.postFormFields?.authors && !type.authorInJsonLd)
  )
    return [];
  const profiles = await db
    .select({
      id: cmsAuthors.id,
      name: cmsAuthors.name,
      slug: cmsAuthors.slug,
      avatar: cmsAuthors.avatar,
    })
    .from(cmsAuthorRelationships)
    .innerJoin(cmsAuthors, eq(cmsAuthorRelationships.authorId, cmsAuthors.id))
    .innerJoin(cmsPosts, eq(cmsAuthorRelationships.objectId, cmsPosts.id))
    .where(
      and(
        eq(cmsPosts.id, postId),
        eq(cmsPosts.type, type.postType),
        eq(cmsAuthorRelationships.contentType, type.id),
        eq(cmsPosts.status, ContentStatus.PUBLISHED),
        isNull(cmsPosts.deletedAt),
        or(isNull(cmsPosts.publishedAt), lte(cmsPosts.publishedAt, new Date()))
      )
    )
    .orderBy(asc(cmsAuthorRelationships.order), asc(cmsAuthors.id))
    .limit(20);
  return profiles.filter(
    (p) => isPublicAuthorSlug(p.slug) && p.name.trim().length > 0
  );
}
