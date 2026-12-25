'use client';

import { useState } from 'react';

import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { useRouter } from 'next/navigation';

import { useConfirm } from '@/core/hooks';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { toast } from '@/store/toast-store';

export default function AuthorsListPage() {
  const __ = useAdminTranslations();
  const confirm = useConfirm();
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');

  const authors = trpc.authors.list.useQuery({
    page,
    pageSize: 20,
    search: search || undefined,
  });
  const deleteMutation = trpc.authors.delete.useMutation({
    onSuccess: () => {
      toast.success(__('Author deleted'));
      authors.refetch();
    },
    onError: (err) => toast.error(err.message),
  });

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Authors')}
          </h1>
          <button
            onClick={() => router.push('/dashboard/authors/new')}
            className="btn btn-primary"
          >
            <Plus size={16} /> {__('New Author')}
          </button>
        </div>
      </header>

      <main className="dash-main">
        <div className="dash-inner">
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder={__('Search authors...')}
            className="input max-w-sm text-sm"
          />
          <div className="card mt-4 overflow-x-auto">
            {authors.isLoading ? (
              <div className="flex justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
              </div>
            ) : (authors.data?.results ?? []).length === 0 ? (
              <p className="py-12 text-center text-(--text-muted)">
                {__('No authors yet.')}
              </p>
            ) : (
              <table className="w-full">
                <thead className="table-thead">
                  <tr>
                    <th className="table-th text-left">{__('Name')}</th>
                    <th className="table-th text-left">{__('Slug')}</th>
                    <th className="table-th text-right">{__('Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(authors.data?.results ?? []).map((author) => (
                    <tr key={author.id} className="table-tr">
                      <td className="table-td">
                        <button
                          onClick={() =>
                            router.push(`/dashboard/authors/${author.id}`)
                          }
                          className="font-medium text-(--text-primary) hover:underline"
                        >
                          {author.name}
                        </button>
                      </td>
                      <td className="table-td text-(--text-muted)">
                        {author.slug}
                      </td>
                      <td className="table-td text-right">
                        <div className="inline-flex gap-1">
                          <button
                            onClick={() =>
                              router.push(`/dashboard/authors/${author.id}`)
                            }
                            className="icon-btn"
                            title={__('Edit')}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            onClick={async () => {
                              if (
                                await confirm({
                                  title: __('Delete this author?'),
                                  variant: 'danger',
                                  confirmLabel: __('Delete'),
                                })
                              ) {
                                deleteMutation.mutate({ id: author.id });
                              }
                            }}
                            className="icon-btn text-red-500"
                            title={__('Delete')}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {(authors.data?.totalPages ?? 0) > 1 && (
            <div className="mt-4 flex items-center justify-end gap-2">
              <span className="text-sm text-(--text-muted)">
                {__('Page {page} of {totalPages}', {
                  page,
                  totalPages: authors.data!.totalPages,
                })}
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page <= 1}
                aria-label={__('Previous page')}
                onClick={() => setPage(page - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page >= authors.data!.totalPages}
                aria-label={__('Next page')}
                onClick={() => setPage(page + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </div>
      </main>
    </>
  );
}
