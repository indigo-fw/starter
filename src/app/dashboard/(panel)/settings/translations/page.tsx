'use client';

import { useState } from 'react';

import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_LABELS,
  type Locale,
} from '@/lib/constants';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { toast } from '@/store/toast-store';

const FIRST = LOCALES.find((code) => code !== DEFAULT_LOCALE) ?? DEFAULT_LOCALE;

export default function TranslationsPage() {
  const __ = useAdminTranslations();
  const [locale, setLocale] = useState<Locale>(FIRST);
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [changed, setChanged] = useState(false);
  const [page, setPage] = useState(1);
  const list = trpc.options.translations.list.useQuery(
    { locale, search, changed, page },
    { retry: false, placeholderData: (before) => before }
  );
  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Translations')}
          </h1>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner space-y-6">
          <p className="max-w-3xl text-sm text-(--text-secondary)">
            {__(
              'Correct a text of the site. The change shows after at most one minute. Texts of pages, articles and characters are changed where they are written.'
            )}
          </p>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setSearch(draft.trim());
              setPage(1);
            }}
          >
            <select
              className="filter-select"
              aria-label={__('Language')}
              value={locale}
              onChange={(event) => {
                setLocale(event.target.value as Locale);
                setPage(1);
              }}
            >
              {LOCALES.map((code) => (
                <option key={code} value={code}>
                  {LOCALE_LABELS[code]}
                </option>
              ))}
            </select>
            <input
              type="search"
              className="input min-w-48 flex-1"
              maxLength={200}
              value={draft}
              aria-label={__('Words of the text or its translation')}
              placeholder={__('Words of the text or its translation')}
              onChange={(event) => setDraft(event.target.value)}
            />
            <button type="submit" className="btn btn-secondary">
              {__('Search')}
            </button>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={changed}
                onChange={(event) => {
                  setChanged(event.target.checked);
                  setPage(1);
                }}
              />
              {__('Only corrected ({count})', {
                count: list.data?.changes ?? 0,
              })}
            </label>
          </form>
          {list.error && <p role="alert">{list.error.message}</p>}
          <p className="text-sm text-(--text-muted)">
            {list.isPending
              ? __('Loading...')
              : __('{count} texts', { count: list.data?.total ?? 0 })}
          </p>
          <div className="space-y-3">
            {list.data?.items.map((row) => (
              <Text
                key={[locale, row.namespace, row.key, row.text].join('|')}
                locale={locale}
                row={row}
              />
            ))}
          </div>
          {(page > 1 || list.data?.more) && (
            <div className="mt-4 flex items-center gap-3 text-sm">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                {__('Previous')}
              </button>
              <span>{__('Page {page}', { page })}</span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!list.data?.more}
                onClick={() => setPage(page + 1)}
              >
                {__('Next')}
              </button>
            </div>
          )}
        </div>
      </main>
    </>
  );
}

function Text({
  locale,
  row,
}: {
  locale: Locale;
  row: {
    namespace: string;
    key: string;
    english: string;
    built: string;
    text: string;
    changed: boolean;
  };
}) {
  const __ = useAdminTranslations();
  const utils = trpc.useUtils();
  const [text, setText] = useState(row.text);
  const change = trpc.options.translations.change.useMutation({
    onSuccess: async () => {
      toast.success(__('Text saved'));
      await utils.options.translations.list.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const save = (next: string | null) =>
    change.mutate({
      locale,
      namespace: row.namespace,
      key: row.key,
      expected: row.text,
      text: next,
    });
  return (
    <section className="card mt-6 p-4 sm:p-6">
      <h2 className="h2 mb-4">{row.english}</h2>
      {row.changed && (
        <p className="mb-2 text-sm text-(--text-muted)">
          {__('Before: {text}', { text: row.built })}
        </p>
      )}
      <textarea
        className="textarea w-full"
        lang={locale}
        rows={Math.min(6, Math.ceil(text.length / 90) || 1)}
        maxLength={5000}
        value={text}
        aria-label={__('Translation of: {text}', {
          text: row.english.slice(0, 80),
        })}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={change.isPending || !text.trim() || text === row.text}
          onClick={() => save(text)}
        >
          {__('Save')}
        </button>
        {row.changed && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={change.isPending}
            onClick={() => save(null)}
          >
            {__('Use the original again')}
          </button>
        )}
      </div>
    </section>
  );
}
