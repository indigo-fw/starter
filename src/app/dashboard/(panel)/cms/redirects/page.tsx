'use client';

import { useState } from 'react';

import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';

import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { CONTENT_TYPES } from '@/config/cms';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { toast } from '@/store/toast-store';

const TYPES = CONTENT_TYPES.filter(
  (type) => type.postType !== undefined || type.id === 'category'
);

export default function RedirectsPage() {
  const __ = useAdminTranslations();
  const locale = usePublicLocale();
  const utils = trpc.useUtils();

  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    slug: string;
  } | null>(null);

  const list = trpc.redirects.list.useQuery({
    search: search || undefined,
    page,
    pageSize: 20,
  });

  const deleteRedirect = trpc.redirects.delete.useMutation({
    onSuccess: () => {
      toast.success(__('Redirect deleted'));
      utils.redirects.list.invalidate();
      setDeleteTarget(null);
    },
    onError: (err) => toast.error(err.message),
  });

  const data = list.data;

  function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    setSearch(searchInput);
    setPage(1);
  }

  function formatDate(date: Date | string) {
    return new Date(date).toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Redirects')}
          </h1>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowCreateForm(!showCreateForm)}
              className="btn btn-primary"
            >
              {showCreateForm ? (
                <>
                  <X className="h-4 w-4" />
                  {__('Cancel')}
                </>
              ) : (
                <>
                  <Plus className="h-4 w-4" />
                  {__('New Redirect')}
                </>
              )}
            </button>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner redirects-page">
          {/* Create Form */}
          {showCreateForm && (
            <CreateRedirects onDone={() => utils.redirects.list.invalidate()} />
          )}

          {/* Search */}
          <form onSubmit={handleSearch} className="mt-4 flex gap-2">
            <div className="redirects-search relative flex-1">
              <Search className="absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-(--text-muted)" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={__('Search by slug or content type...')}
                className="input pr-3 pl-9"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    setSearchInput('');
                    setPage(1);
                  }}
                  className="absolute top-1/2 right-3 -translate-y-1/2 text-(--text-muted) hover:text-(--text-secondary)"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <button type="submit" className="btn btn-secondary">
              {__('Search')}
            </button>
          </form>

          {/* Table */}
          <div className="card mt-4 overflow-x-auto">
            {list.isLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
              </div>
            ) : (data?.results ?? []).length === 0 ? (
              <p className="py-12 text-center text-sm text-(--text-muted)">
                {search ? __('No redirects found.') : __('No redirects yet.')}
              </p>
            ) : (
              <table className="w-full">
                <thead className="table-thead">
                  <tr>
                    <th className="table-th">{__('Old Slug')}</th>
                    <th className="table-th">{__('Target')}</th>
                    <th className="table-th w-28">{__('Type')}</th>
                    <th className="table-th w-24">{__('Prefix')}</th>
                    <th className="table-th w-40">{__('Created')}</th>
                    <th className="table-th w-16" />
                  </tr>
                </thead>
                <tbody>
                  {(data?.results ?? []).map((r) => (
                    <tr key={r.id} className="hover:bg-(--surface-secondary)">
                      <td className="table-td">
                        <code className="rounded bg-(--surface-secondary) px-1.5 py-0.5 text-xs text-(--text-primary)">
                          {r.oldSlug}
                        </code>
                      </td>
                      <td className="table-td">
                        <div>
                          <p className="text-sm font-medium text-(--text-primary)">
                            {r.targetTitle}
                          </p>
                          {r.targetSlug && (
                            <p className="text-xs text-(--text-muted)">
                              {r.urlPrefix ?? '/'}
                              {r.targetSlug}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="table-td">
                        <span className="inline-block rounded-full bg-(--surface-secondary) px-2 py-0.5 text-xs font-medium text-(--text-secondary)">
                          {r.contentType}
                        </span>
                      </td>
                      <td className="table-td text-xs text-(--text-muted)">
                        {r.urlPrefix}
                      </td>
                      <td className="table-td text-xs text-(--text-muted)">
                        {formatDate(r.createdAt)}
                      </td>
                      <td className="table-td">
                        <button
                          onClick={() =>
                            setDeleteTarget({ id: r.id, slug: r.oldSlug })
                          }
                          className="rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-red-600"
                          title={__('Delete redirect')}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* Pagination */}
          {data && data.totalPages > 1 && (
            <div className="redirects-pagination mt-4 flex items-center justify-between">
              <p className="pagination-info text-sm text-(--text-muted)">
                {__('Page {page} of {totalPages} ({total} total)', {
                  page: data.page,
                  totalPages: data.totalPages,
                  total: data.total,
                })}
              </p>
              <div className="redirects-pagination-buttons flex gap-1">
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  className="btn btn-secondary disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  onClick={() =>
                    setPage((p) => Math.min(data.totalPages, p + 1))
                  }
                  disabled={page >= data.totalPages}
                  className="btn btn-secondary disabled:opacity-40"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* Delete confirmation */}
          <ConfirmDialog
            open={!!deleteTarget}
            title={__('Delete redirect?')}
            message={__(
              'Delete the redirect for "{slug}"? This cannot be undone.',
              { slug: deleteTarget?.slug ?? '' }
            )}
            confirmLabel={__('Delete')}
            variant="danger"
            onConfirm={() => {
              if (deleteTarget) {
                deleteRedirect.mutate({ id: deleteTarget.id });
              }
            }}
            onCancel={() => setDeleteTarget(null)}
          />
        </div>
      </main>
    </>
  );
}

function CreateRedirects({ onDone }: { onDone: () => void }) {
  const __ = useAdminTranslations();
  const [contentType, setContentType] = useState('page');
  const [oldSlug, setOldSlug] = useState('');
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState<{ id: string; title: string } | null>(
    null
  );
  const [lines, setLines] = useState('');
  const urlPrefix =
    TYPES.find(({ id }) => id === contentType)?.urlPrefix ?? '/';
  const targets = trpc.redirects.targets.useQuery(
    { contentType, search: search.trim() },
    { enabled: search.trim().length > 1 && !target }
  );
  const create = trpc.redirects.create.useMutation({
    onSuccess: (data) => {
      toast.success(__('Redirect created'));
      if (data.chain)
        toast.info(
          __('Chain detected: {chain}', { chain: data.chain.join(' -> ') })
        );
      setOldSlug('');
      setTarget(null);
      setSearch('');
      onDone();
    },
    onError: (error) => toast.error(error.message),
  });
  const bulk = trpc.redirects.bulkCreate.useMutation({
    onSuccess: onDone,
    onError: (error) => toast.error(error.message),
  });
  // Full addresses and leading slashes are fine, only the last part counts.
  const slugOf = (value: string) =>
    value
      .trim()
      .replace(/^https?:\/\/[^/]+/, '')
      .replace(/\/+$/, '')
      .split('/')
      .pop() ?? '';
  const pairs = lines
    .split('\n')
    .map((line) => line.split(/[,;\t]/).map(slugOf))
    .flatMap(([from, to]) => (from && to ? [{ from, to }] : []));
  return (
    <div className="card mt-4 space-y-5 p-4">
      <label className="block max-w-xs">
        <span className="label">{__('Content Type')}</span>
        <select
          value={contentType}
          onChange={(event) => {
            setContentType(event.target.value);
            setTarget(null);
          }}
          className="select w-full"
        >
          {TYPES.map((type) => (
            <option key={type.id} value={type.id}>
              {type.label} ({type.urlPrefix})
            </option>
          ))}
        </select>
      </label>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (target)
            create.mutate({
              oldSlug: slugOf(oldSlug),
              contentType,
              contentId: target.id,
              urlPrefix,
            });
        }}
      >
        <h2 className="h2">{__('One redirect')}</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <label>
            <span className="label">{__('Old Slug')}</span>
            <input
              type="text"
              required
              value={oldSlug}
              onChange={(event) => setOldSlug(event.target.value)}
              placeholder={__('e.g. old-page-slug')}
              className="input"
            />
          </label>
          <div>
            <label>
              <span className="label">{__('Goes to')}</span>
              <input
                type="search"
                value={target ? target.title : search}
                onChange={(event) => {
                  setTarget(null);
                  setSearch(event.target.value);
                }}
                placeholder={__('Search by title or slug')}
                className="input"
              />
            </label>
            {!target && !!targets.data && (
              <ul className="mt-1 max-h-56 overflow-y-auto rounded border border-(--border-primary) text-sm">
                {!targets.data.length && (
                  <li className="p-2">{__('Nothing found.')}</li>
                )}
                {targets.data.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      className="w-full p-2 text-left hover:bg-(--surface-secondary)"
                      onClick={() =>
                        setTarget({ id: row.id, title: row.title })
                      }
                    >
                      {row.title}{' '}
                      <span className="text-(--text-muted)">
                        {urlPrefix}
                        {row.slug} ({row.lang})
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={!target || !slugOf(oldSlug) || create.isPending}
        >
          {__('Create')}
        </button>
      </form>
      <form
        className="space-y-3 border-t border-(--border-primary) pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          bulk.mutate({ contentType, pairs });
        }}
      >
        <label className="block">
          <span className="h2">{__('Many redirects')}</span>
          <span className="my-1 block text-sm text-(--text-secondary)">
            {__(
              'One line for each: old address, new address. Up to 200 lines.'
            )}
          </span>
          <textarea
            className="textarea w-full font-mono text-sm"
            rows={6}
            value={lines}
            onChange={(event) => setLines(event.target.value)}
            placeholder={'old-page, new-page'}
          />
        </label>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={!pairs.length || pairs.length > 200 || bulk.isPending}
        >
          {__('Create {count} redirects', { count: pairs.length })}
        </button>
        {bulk.data && (
          <div role="status" className="text-sm">
            <p>
              {__('{created} created, {skipped} already there.', {
                created: bulk.data.created,
                skipped: bulk.data.skipped,
              })}
            </p>
            {bulk.data.missing.length > 0 && (
              <p className="wrap-anywhere">
                {__('No such page:')} {bulk.data.missing.join(', ')}
              </p>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
