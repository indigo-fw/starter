'use client';

import { createContext } from 'react';

import type { CmsPostAuthor } from '@/core/lib/content/cms-post-authors';

export const PostAuthorField = createContext<{
  authors: readonly CmsPostAuthor[];
  disabled: boolean;
  onChange: (authors: CmsPostAuthor[]) => void;
} | null>(null);
