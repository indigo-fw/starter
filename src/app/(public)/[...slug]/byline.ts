import { cache } from 'react';

import { CONTENT_TYPES } from '@/config/cms';
import { readPublicPostAuthors } from '@/core/lib/content/cms-post-authors';
import { buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { db } from '@/server/db';

// React shares this result only within the request for the already resolved post.
export const publishedByline = cache(
  async (postId: string, postType: number) => {
    const contentType = CONTENT_TYPES.find(
      (type) => type.postType === postType
    );
    const profiles = await readPublicPostAuthors(db, postId, contentType);
    return profiles.map(({ name, slug }) => ({
      name,
      slug,
      url: buildCanonicalUrl('/author/' + encodeURIComponent(slug)),
    }));
  }
);
