import { TRPCError } from '@trpc/server';

import type { ContentTypeDeclaration } from '@/core/config/content-types';
import type { DbClient } from '@/server/db';

export interface CmsPostAuthor {
  id: string;
  name: string;
}

export interface PublicPostAuthor extends CmsPostAuthor {
  slug: string;
}

interface CmsPostAuthors {
  publicByline?(
    db: DbClient,
    postId: string,
    contentType: string
  ): Promise<PublicPostAuthor[]>;
  read(
    db: DbClient,
    postId: string,
    contentType: string
  ): Promise<CmsPostAuthor[]>;
  replace(
    db: DbClient,
    postId: string,
    contentType: string,
    authorIds: string[]
  ): Promise<void>;
}

let authors: CmsPostAuthors | undefined;

export function setCmsPostAuthors(adapter: CmsPostAuthors) {
  authors = adapter;
}

/** No module or no explicit assignment means no public author. */
export async function readPublicPostAuthors(
  db: DbClient,
  postId: string,
  contentType: ContentTypeDeclaration | undefined
) {
  if (!contentType?.postFormFields?.authors && !contentType?.authorInJsonLd)
    return [];
  return authors?.publicByline?.(db, postId, contentType.id) ?? [];
}

export async function readCmsPostAuthors(
  db: DbClient,
  postId: string,
  contentType: ContentTypeDeclaration | undefined
) {
  if (contentType?.postFormFields?.authors && authors)
    return authors.read(db, postId, contentType.id);
  return undefined;
}

export async function replaceCmsPostAuthors(
  db: DbClient,
  postId: string,
  contentType: ContentTypeDeclaration,
  authorIds: string[]
) {
  if (!authors || !contentType.postFormFields?.authors) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Editorial authors are unavailable for this content type',
    });
  }
  await authors.replace(db, postId, contentType.id, authorIds);
}
