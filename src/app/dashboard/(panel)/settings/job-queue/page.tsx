'use client';

import { useState } from 'react';

import { Loader2, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';

import { useConfirm } from '@/core/hooks';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';
import { toast } from '@/store/toast-store';

type JobStatus = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';

const STATUS_COLORS: Record<JobStatus, string> = {
  waiting:
    'bg-yellow-100 dark:bg-yellow-500/20 text-yellow-700 dark:text-yellow-400',
  active:
    'bg-brand-100 dark:bg-[oklch(0.65_0.17_var(--brand-hue)_/_0.15)] text-brand-700 dark:text-brand-400',
  completed:
    'bg-green-100 dark:bg-green-500/20 text-green-700 dark:text-green-400',
  failed: 'bg-red-100 dark:bg-red-500/20 text-red-700 dark:text-red-400',
  delayed:
    'bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-400',
};

/** How the server process that answers is doing. */
function ServerStatus() {
  const __ = useAdminTranslations();
  const { data } = trpc.jobQueue.server.useQuery(undefined, {
    refetchInterval: 30_000,
  });
  if (!data) return null;
  const facts = [
    [
      __('Running for'),
      Math.floor(data.uptimeSeconds / 3600) +
        ' h ' +
        (Math.floor(data.uptimeSeconds / 60) % 60) +
        ' min',
    ],
    [__('Memory'), data.rssMb + ' MB'],
    [__('JavaScript memory'), (data.jscHeapMb ?? data.heapUsedMb) + ' MB'],
    ...Object.entries(data.counters).sort(([a], [b]) => a.localeCompare(b)),
  ];
  return (
    <section className="mt-8" aria-label={__('Server')}>
      <h2 className="text-lg font-semibold">{__('Server')}</h2>
      <dl className="card mt-3 grid gap-3 p-4 text-sm sm:grid-cols-3 lg:grid-cols-4">
        {facts.map(([name, value]) => (
          <div key={name} className="min-w-0">
            <dt className="truncate text-(--text-muted)">{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Schedules and other work kept in the database, which also runs without Redis. */
function StoredWork() {
  const __ = useAdminTranslations();
  const confirm = useConfirm();
  const work = trpc.jobQueue.stored.useQuery(undefined, {
    refetchInterval: 30_000,
  });
  const retry = trpc.jobQueue.retryStored.useMutation({
    onSuccess: ({ done }) =>
      toast.success(__('{count} jobs changed', { count: done })),
    onError: (err) => toast.error(err.message),
    onSettled: () => void work.refetch(),
  });
  const time = (value: string | null) =>
    value ? new Date(value).toLocaleString() : '-';
  return (
    <section className="mt-8" aria-label={__('Schedules and stored work')}>
      <h2 className="text-lg font-semibold">
        {__('Schedules and stored work')}
      </h2>
      {work.error && <p role="alert">{work.error.message}</p>}
      <div className="card mt-3 overflow-x-auto">
        <table className="w-full">
          <thead className="table-thead">
            <tr>
              <th className="table-th">{__('Name')}</th>
              <th className="table-th">{__('Waiting')}</th>
              <th className="table-th">{__('Running')}</th>
              <th className="table-th">{__('Given up')}</th>
              <th className="table-th">{__('Last finished')}</th>
              <th className="table-th">{__('Next')}</th>
              <th className="table-th" />
            </tr>
          </thead>
          <tbody>
            {work.data?.map((row) => (
              <tr key={row.queue}>
                <td className="table-td font-mono text-xs">{row.queue}</td>
                <td className="table-td text-sm">
                  {row.waiting}
                  {row.late > 0 && (
                    <span className="ml-1 text-red-600 dark:text-red-400">
                      {__('({count} late)', { count: row.late })}
                    </span>
                  )}
                </td>
                <td className="table-td text-sm">{row.running}</td>
                <td
                  className={cn(
                    'table-td text-sm',
                    row.dead > 0 && 'text-red-600 dark:text-red-400'
                  )}
                >
                  {row.dead}
                </td>
                <td className="table-td text-xs">{time(row.last)}</td>
                <td className="table-td text-xs">{time(row.next)}</td>
                <td className="table-td">
                  {row.dead > 0 && row.canRetry && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={retry.isPending}
                      onClick={async () => {
                        if (
                          await confirm({
                            title: __('Start the given up work again?'),
                            message: __(
                              'Work that partly finished may run twice.'
                            ),
                            confirmLabel: __('Retry'),
                          })
                        )
                          retry.mutate({ queue: row.queue });
                      }}
                    >
                      {__('Retry')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function JobQueuePage() {
  const __ = useAdminTranslations();
  const utils = trpc.useUtils();

  const [selectedQueue, setSelectedQueue] = useState<string | null>(null);
  const [selectedStatus, setSelectedStatus] = useState<JobStatus>('failed');

  const stats = trpc.jobQueue.stats.useQuery(undefined, {
    refetchInterval: 10_000,
  });

  const jobList = trpc.jobQueue.list.useQuery(
    { queue: selectedQueue!, status: selectedStatus, page: 1 },
    { enabled: !!selectedQueue }
  );

  const retryJob = trpc.jobQueue.retry.useMutation({
    onSuccess: () => {
      toast.success(__('Job queued for retry'));
      utils.jobQueue.list.invalidate();
      utils.jobQueue.stats.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const confirm = useConfirm();
  const failed = trpc.jobQueue.failed.useMutation({
    onSuccess: ({ done }) =>
      toast.success(__('{count} jobs changed', { count: done })),
    onError: (err) => toast.error(err.message),
    onSettled: () => utils.jobQueue.invalidate(),
  });

  const removeJob = trpc.jobQueue.remove.useMutation({
    onSuccess: () => {
      toast.success(__('Job removed'));
      utils.jobQueue.list.invalidate();
      utils.jobQueue.stats.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const queueNames = Object.keys(stats.data ?? {});

  async function handleFailed(action: 'retry' | 'remove') {
    if (!selectedQueue) return;
    const sure = await confirm({
      title:
        action === 'retry'
          ? __('Retry all failed jobs of this queue?')
          : __('Remove all failed jobs of this queue?'),
      message:
        action === 'retry'
          ? __(
              'Work that partly finished may run twice. Up to 200 jobs start now.'
            )
          : __(
              'The work of these jobs is lost. Up to 200 jobs are removed now.'
            ),
      variant: action === 'remove' ? 'danger' : 'default',
      confirmLabel: action === 'retry' ? __('Retry all') : __('Remove all'),
    });
    if (sure) failed.mutate({ queue: selectedQueue, action });
  }

  function formatTimestamp(ts: number | null) {
    if (!ts) return '-';
    return new Date(ts).toLocaleString();
  }

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Job Queue')}
          </h1>
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                utils.jobQueue.stats.invalidate();
                if (selectedQueue) utils.jobQueue.list.invalidate();
              }}
              className="btn btn-secondary"
            >
              <RefreshCw className="h-4 w-4" />
              {__('Refresh')}
            </button>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner job-queue-page">
          {stats.isLoading ? (
            <div className="flex items-center justify-center py-20">
              <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
            </div>
          ) : queueNames.length === 0 ? (
            <div className="card mt-6 p-8 text-center">
              <p className="text-(--text-muted)">
                {__('No queues registered. Redis may not be configured.')}
              </p>
            </div>
          ) : (
            <>
              {/* Queue stats cards */}
              <div className="job-queue-stats mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {queueNames.map((name) => {
                  const q = stats.data![name];
                  const isSelected = selectedQueue === name;
                  return (
                    <button
                      key={name}
                      onClick={() => setSelectedQueue(name)}
                      className={cn(
                        'card p-4 text-left transition-shadow',
                        isSelected && 'ring-2 ring-brand-500'
                      )}
                    >
                      <h3 className="font-semibold text-(--text-primary)">
                        {name}
                      </h3>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {(
                          [
                            'waiting',
                            'active',
                            'completed',
                            'failed',
                            'delayed',
                          ] as JobStatus[]
                        ).map((status) => {
                          const count = q[status];
                          if (count === 0 && status !== 'failed') return null;
                          return (
                            <span
                              key={status}
                              className={cn(
                                'rounded-full px-2 py-0.5 text-xs font-medium',
                                STATUS_COLORS[status]
                              )}
                            >
                              {status}: {count}
                            </span>
                          );
                        })}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Job list */}
              {selectedQueue && (
                <div className="mt-6">
                  <div className="flex gap-1 border-b border-(--border-primary)">
                    {(
                      [
                        'failed',
                        'waiting',
                        'active',
                        'completed',
                        'delayed',
                      ] as JobStatus[]
                    ).map((status) => (
                      <button
                        key={status}
                        onClick={() => setSelectedStatus(status)}
                        className={cn(
                          'border-b-2 px-3 pb-2 text-sm font-medium transition-colors',
                          selectedStatus === status
                            ? 'border-brand-600 text-brand-600'
                            : 'border-transparent text-(--text-muted) hover:border-(--border-primary) hover:text-(--text-primary)'
                        )}
                      >
                        {status.charAt(0).toUpperCase() + status.slice(1)}
                      </button>
                    ))}
                  </div>

                  {selectedStatus === 'failed' && !!jobList.data?.length && (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={failed.isPending}
                        onClick={() => void handleFailed('retry')}
                      >
                        {__('Retry all failed')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={failed.isPending}
                        onClick={() => void handleFailed('remove')}
                      >
                        {__('Remove all failed')}
                      </button>
                    </div>
                  )}
                  <div className="card mt-4 overflow-x-auto">
                    {jobList.isLoading ? (
                      <div className="flex items-center justify-center py-8">
                        <Loader2 className="h-5 w-5 animate-spin text-(--text-muted)" />
                      </div>
                    ) : (jobList.data ?? []).length === 0 ? (
                      <p className="py-8 text-center text-sm text-(--text-muted)">
                        {__('No jobs with this status.')}
                      </p>
                    ) : (
                      <table className="w-full">
                        <thead className="table-thead">
                          <tr>
                            <th className="table-th">{__('ID')}</th>
                            <th className="table-th">{__('Name')}</th>
                            <th className="table-th">{__('Created')}</th>
                            <th className="table-th">{__('Attempts')}</th>
                            {selectedStatus === 'failed' && (
                              <th className="table-th">{__('Error')}</th>
                            )}
                            <th className="table-th w-24" />
                          </tr>
                        </thead>
                        <tbody>
                          {(jobList.data ?? []).map((job) => {
                            return (
                              <tr
                                key={job.id}
                                className="hover:bg-(--surface-secondary)"
                              >
                                <td className="table-td font-mono text-xs">
                                  {job.id}
                                </td>
                                <td className="table-td text-sm">{job.name}</td>
                                <td className="table-td text-xs text-(--text-muted)">
                                  {formatTimestamp(job.timestamp)}
                                </td>
                                <td className="table-td text-xs">
                                  {job.attemptsMade}
                                </td>
                                {selectedStatus === 'failed' && (
                                  <td className="table-td max-w-xs truncate text-xs text-red-600 dark:text-red-400">
                                    {job.failedReason}
                                  </td>
                                )}
                                <td className="table-td">
                                  <div className="job-queue-row-actions flex items-center justify-end gap-1">
                                    {selectedStatus === 'failed' && (
                                      <button
                                        onClick={() =>
                                          retryJob.mutate({
                                            queue: selectedQueue,
                                            jobId: String(job.id),
                                          })
                                        }
                                        className="rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-brand-600"
                                        title={__('Retry')}
                                      >
                                        <RotateCcw className="h-4 w-4" />
                                      </button>
                                    )}
                                    <button
                                      onClick={() =>
                                        removeJob.mutate({
                                          queue: selectedQueue,
                                          jobId: String(job.id),
                                        })
                                      }
                                      className="rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-red-600"
                                      title={__('Remove')}
                                    >
                                      <Trash2 className="h-4 w-4" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
          <StoredWork />
          <ServerStatus />
        </div>
      </main>
    </>
  );
}
