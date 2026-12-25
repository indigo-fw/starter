'use client';

import { useContext, useEffect, useState } from 'react';

import { PostAuthorField } from '@/core/components/cms/PostAuthorField';
import type { CmsPostAuthor } from '@/core/lib/content/cms-post-authors';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export function AuthorPickerPanel() {
  const field = useContext(PostAuthorField);
  return field ? <AuthorPicker {...field} /> : null;
}

function AuthorPicker({
  authors,
  disabled,
  onChange,
}: {
  authors: readonly CmsPostAuthor[];
  disabled: boolean;
  onChange: (authors: CmsPostAuthor[]) => void;
}) {
  const __ = useAdminTranslations();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const candidates = trpc.authors.candidates.useQuery(
    { search: query || undefined },
    { placeholderData: (previous) => previous }
  );
  const selected = new Set(authors.map(({ id }) => id));
  const options = candidates.data?.filter(({ id }) => !selected.has(id)) ?? [];

  return (
    <fieldset disabled={disabled} className="space-y-2">
      <input
        type="search"
        aria-label={__('Search authors')}
        maxLength={100}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={__('Search authors...')}
        className="input w-full text-sm"
      />
      {candidates.isError && (
        <p role="alert">{__('Could not load authors.')}</p>
      )}
      {candidates.isLoading && <p role="status">{__('Loading...')}</p>}
      {candidates.isSuccess && !authors.length && !options.length && (
        <p className="text-xs text-(--text-muted)">
          {__('No authors found. Create one first.')}
        </p>
      )}
      <div className="max-h-48 space-y-1.5 overflow-y-auto">
        {[...authors, ...options].map(({ id, name }) => {
          const checked = selected.has(id);
          return (
            <label key={id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={checked}
                disabled={!checked && authors.length >= 20}
                onChange={() =>
                  onChange(
                    checked
                      ? authors.filter((author) => author.id !== id)
                      : [...authors, { id, name }]
                  )
                }
              />
              {name}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
