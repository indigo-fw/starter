'use client';

import { useState } from 'react';

import {
  Ban,
  CheckCircle,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  UserX,
  X,
} from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';

import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { adminPanel, apiRoutes } from '@/config/routes';
import { UserNoticeDialog } from '@/config/user-notice';
import { useHydrated } from '@/core/hooks/useHydrated';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { Policy, ROLES, Role } from '@/core/policy';
import { useSession } from '@/lib/auth-client';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';
import { toast } from '@/store/toast-store';

const ROLE_COLORS: Record<string, string> = {
  [Role.USER]: 'bg-(--surface-secondary) text-(--text-secondary)',
  [Role.EDITOR]:
    'bg-brand-100 dark:bg-[oklch(0.65_0.17_var(--brand-hue)_/_0.15)] text-brand-700 dark:text-brand-400',
  [Role.ADMIN]:
    'bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-400',
  [Role.SUPERADMIN]:
    'bg-red-100 dark:bg-red-500/20 text-red-700 dark:text-red-400',
};

const ROLE_ICONS: Record<string, React.ElementType> = {
  [Role.USER]: Shield,
  [Role.EDITOR]: Shield,
  [Role.ADMIN]: ShieldCheck,
  [Role.SUPERADMIN]: ShieldAlert,
};

type RoleFilter = 'all' | string;
const STATES = ['registered', 'guest', 'banned'] as const;
type AccountState = (typeof STATES)[number];
const STATE_LABELS: Record<AccountState, string> = {
  registered: 'Registered',
  guest: 'Guests',
  banned: 'Blocked',
};

const roleName = (role: string) =>
  role.charAt(0).toUpperCase() + role.slice(1).replace('_', ' ');

export default function UsersPage() {
  const { data, isPending, error } = useSession();
  const hydrated = useHydrated();
  if (!hydrated || isPending || error || !data?.user.id || !data.session?.id)
    return null;
  const key = JSON.stringify([
    data.user.id,
    data.session.id,
    data.session.activeOrganizationId,
  ]);
  return (
    <UsersPanel
      key={key}
      browserId={data.session.id}
      canExport={Policy.for(data.user.role).can('section.settings')}
    />
  );
}

function UsersPanel({
  browserId,
  canExport,
}: {
  browserId: string;
  canExport: boolean;
}) {
  const __ = useAdminTranslations();
  const locale = usePublicLocale();
  const utils = trpc.useUtils();

  const [search, setSearch] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [state, setState] = useState<AccountState | ''>('');
  const [subscriber, setSubscriber] = useState('');
  const [source, setSource] = useState('');
  const [sourceInput, setSourceInput] = useState('');
  const [page, setPage] = useState(1);
  const [editingRole, setEditingRole] = useState<{
    id: string;
    name: string;
    currentRole: string;
  } | null>(null);
  const [selectedRole, setSelectedRole] = useState('');
  const [banTarget, setBanTarget] = useState<{
    id: string;
    name: string;
    banned: boolean;
  } | null>(null);
  const [anonymizeTarget, setAnonymizeTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);

  const userList = trpc.users.list.useQuery({
    search: search || undefined,
    role: roleFilter === 'all' ? undefined : roleFilter,
    state: state || undefined,
    filters: {
      ...(subscriber ? { subscriber } : {}),
      ...(source ? { source } : {}),
    },
    page,
    pageSize: 20,
  });

  const userCounts = trpc.users.counts.useQuery();

  const updateRole = trpc.users.updateRole.useMutation({
    onSuccess: () => {
      toast.success(__('Role updated'));
      utils.users.list.invalidate();
      utils.users.counts.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const unbanUser = trpc.users.unban.useMutation({
    onSuccess: () => {
      toast.success(__('User unbanned'));
      utils.users.list.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const gdprAnonymize = trpc.users.gdprAnonymize.useMutation({
    retry: false,
    onSuccess: () => {
      toast.success(__('User anonymized'));
      utils.users.list.invalidate();
      utils.users.counts.invalidate();
      setAnonymizeTarget(null);
    },
    onError: (err) => toast.error(err.message),
  });

  const data = userList.data;
  const activity =
    !userList.isError && !userList.isFetching && data?.activity
      ? new Map(
          data.activity.map(({ id, lastMessageAt }) => [id, lastMessageAt])
        )
      : null;
  const counts = userCounts.data;

  const roleTabs: { key: RoleFilter; label: string; count?: number }[] = [
    { key: 'all', label: 'All', count: counts?.all },
    ...ROLES.map((r) => ({
      key: r,
      label: roleName(r),
      count: counts?.[r],
    })),
  ];

  function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    setSearch(searchInput);
    setSource(sourceInput.trim());
    setPage(1);
  }

  function handleRoleChange() {
    if (!editingRole || !selectedRole) return;
    updateRole.mutate({
      id: editingRole.id,
      role: selectedRole as (typeof ROLES)[number],
    });
    setEditingRole(null);
  }

  function handleUnban() {
    if (!banTarget) return;
    unbanUser.mutate({ id: banTarget.id });
    setBanTarget(null);
  }

  function formatDate(date: Date | string | null) {
    if (!date) return '-';
    return new Date(date).toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Users')}
          </h1>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner users-page">
          {/* Role tabs */}
          <div className="mt-4 flex gap-1 overflow-x-auto border-b border-(--border-primary)">
            {roleTabs.map((t) => (
              <button
                key={t.key}
                onClick={() => {
                  setRoleFilter(t.key);
                  setPage(1);
                }}
                className={cn(
                  'shrink-0 border-b-2 px-3 pb-2 text-sm font-medium transition-colors',
                  roleFilter === t.key
                    ? 'border-brand-600 text-brand-600'
                    : 'border-transparent text-(--text-muted) hover:border-(--border-primary) hover:text-(--text-primary)'
                )}
              >
                {__(t.label)}
                {t.count != null && (
                  <span className="ml-1.5 text-xs text-(--text-muted)">
                    ({t.count})
                  </span>
                )}
              </button>
            ))}
          </div>

          <PendingErasures browserId={browserId} />

          {/* Search */}
          <form onSubmit={handleSearch} className="mt-4 flex flex-wrap gap-2">
            <div className="users-search relative min-w-48 flex-1">
              <Search className="absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-(--text-muted)" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={__('Search by name, email or ID...')}
                aria-label={__('Search by name, email or ID...')}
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
            <select
              className="select w-auto"
              aria-label={__('Accounts')}
              value={state}
              onChange={(e) => {
                setState(e.target.value as AccountState | '');
                setPage(1);
              }}
            >
              <option value="">{__('All accounts')}</option>
              {STATES.map((value) => (
                <option key={value} value={value}>
                  {__(STATE_LABELS[value])}
                </option>
              ))}
            </select>
            <select
              className="select w-auto"
              aria-label={__('Membership')}
              value={subscriber}
              onChange={(e) => {
                setSubscriber(e.target.value);
                setPage(1);
              }}
            >
              <option value="">{__('With and without membership')}</option>
              <option value="yes">{__('With a membership')}</option>
              <option value="no">{__('Without a membership')}</option>
            </select>
            <input
              type="search"
              className="input w-48"
              maxLength={100}
              value={sourceInput}
              onChange={(e) => setSourceInput(e.target.value)}
              aria-label={__('Source, medium or campaign')}
              placeholder={__('Source, medium or campaign')}
            />
          </form>

          {/* Table */}
          <div
            className="card mt-4 overflow-x-auto"
            role="region"
            aria-label={__('Users')}
            tabIndex={0}
          >
            {userList.isLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
              </div>
            ) : (
              <table className="w-full">
                <thead className="table-thead">
                  <tr>
                    <th className="table-th">{__('User')}</th>
                    <th className="table-th w-28">{__('Role')}</th>
                    <th className="table-th w-24">{__('Status')}</th>
                    <th className="table-th w-32">{__('Membership')}</th>
                    <th className="table-th w-24">{__('Tokens')}</th>
                    <th className="table-th w-32">{__('Joined')}</th>
                    {activity && (
                      <th className="table-th w-40">{__('Last Message')}</th>
                    )}
                    <th className="table-th w-32" />
                  </tr>
                </thead>
                <tbody>
                  {(data?.results ?? []).length === 0 ? (
                    <tr>
                      <td
                        className="table-td py-12 text-center text-(--text-muted)"
                        colSpan={activity ? 8 : 7}
                      >
                        {search ? __('No users found.') : __('No users yet.')}
                      </td>
                    </tr>
                  ) : (
                    (data?.results ?? []).map((u) => {
                      const RoleIcon = ROLE_ICONS[u.role] ?? Shield;
                      const lastMessageAt = activity?.get(u.id);
                      return (
                        <tr
                          key={u.id}
                          className="hover:bg-(--surface-secondary)"
                        >
                          <td className="table-td">
                            <div className="users-cell flex items-center gap-3">
                              {u.image ? (
                                <Image
                                  src={u.image}
                                  alt=""
                                  width={32}
                                  height={32}
                                  className="rounded-full object-cover"
                                  unoptimized
                                />
                              ) : (
                                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-(--border-primary) text-xs font-medium text-(--text-secondary)">
                                  {(u.name ?? '?').charAt(0).toUpperCase()}
                                </div>
                              )}
                              <div className="users-info">
                                <Link
                                  href={adminPanel.userDetail(u.id)}
                                  className="font-medium text-(--text-primary) hover:text-brand-600 hover:underline"
                                >
                                  {u.name}
                                </Link>
                                <p className="users-email text-xs text-(--text-muted)">
                                  {u.email}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="table-td">
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                                ROLE_COLORS[u.role] ??
                                  'bg-(--surface-secondary) text-(--text-secondary)'
                              )}
                            >
                              <RoleIcon className="h-3 w-3" />
                              {roleName(u.role)}
                            </span>
                          </td>
                          <td className="table-td">
                            {u.banned ? (
                              <span className="inline-block rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-500/20 dark:text-red-400">
                                {__('Banned')}
                              </span>
                            ) : (
                              <span className="inline-block rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700 dark:bg-green-500/20 dark:text-green-400">
                                {u.guest ? __('Guest') : __('Active')}
                              </span>
                            )}
                          </td>
                          <td className="table-td text-sm">
                            {u.facts?.plan ?? '-'}
                          </td>
                          <td className="table-td text-sm tabular-nums">
                            {u.facts
                              ? u.facts.tokens.toLocaleString(locale)
                              : '-'}
                          </td>
                          <td className="table-td text-xs text-(--text-muted)">
                            {formatDate(u.createdAt)}
                          </td>
                          {activity && (
                            <td className="table-td text-xs text-(--text-muted)">
                              {lastMessageAt ? (
                                <time
                                  dateTime={new Date(
                                    lastMessageAt
                                  ).toISOString()}
                                >
                                  {new Date(lastMessageAt).toLocaleString(
                                    locale,
                                    { dateStyle: 'medium', timeStyle: 'short' }
                                  )}
                                </time>
                              ) : (
                                '-'
                              )}
                            </td>
                          )}
                          <td className="table-td">
                            <div className="users-row-actions flex items-center justify-end gap-1">
                              <button
                                onClick={() => {
                                  setEditingRole({
                                    id: u.id,
                                    name: u.name ?? u.email,
                                    currentRole: u.role,
                                  });
                                  setSelectedRole(u.role);
                                }}
                                className="rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-brand-600"
                                title={__('Change role')}
                              >
                                <ShieldCheck className="h-4 w-4" />
                              </button>
                              <button
                                onClick={() =>
                                  setBanTarget({
                                    id: u.id,
                                    name: u.name ?? u.email,
                                    banned: u.banned,
                                  })
                                }
                                className={cn(
                                  'rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary)',
                                  u.banned
                                    ? 'hover:text-green-600'
                                    : 'hover:text-red-600'
                                )}
                                title={u.banned ? __('Unban') : __('Ban')}
                              >
                                {u.banned ? (
                                  <CheckCircle className="h-4 w-4" />
                                ) : (
                                  <Ban className="h-4 w-4" />
                                )}
                              </button>
                              {canExport && (
                                <a
                                  href={apiRoutes.gdprExport(u.id)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-brand-600"
                                  title={__('Export data (GDPR)')}
                                >
                                  <Download className="h-4 w-4" />
                                </a>
                              )}
                              <button
                                disabled={gdprAnonymize.isPending}
                                onClick={() =>
                                  setAnonymizeTarget({
                                    id: u.id,
                                    name: u.name ?? u.email,
                                  })
                                }
                                className="rounded p-1.5 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-red-600"
                                title={__('Anonymize (GDPR)')}
                              >
                                <UserX className="h-4 w-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>

          {/* Pagination */}
          {data && data.totalPages > 1 && (
            <div className="users-pagination mt-4 flex items-center justify-between">
              <p className="pagination-info text-sm text-(--text-muted)">
                {__('Page {page} of {totalPages} ({total} total)', {
                  page: data.page,
                  totalPages: data.totalPages,
                  total: data.total,
                })}
              </p>
              <div className="users-pagination-buttons flex gap-1">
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

          {/* Role change dialog */}
          {editingRole && (
            <dialog
              open
              className="fixed inset-0 z-50 m-auto w-full max-w-md rounded-lg border border-(--border-primary) bg-(--surface-primary) p-0 shadow-xl backdrop:bg-black/30"
            >
              <div className="users-role-dialog-body p-6">
                <h3 className="text-lg font-semibold text-(--text-primary)">
                  {__('Change Role')}
                </h3>
                <p className="mt-2 text-sm text-(--text-secondary)">
                  {__('Change role for {name}', { name: editingRole.name })}
                </p>
                <select
                  value={selectedRole}
                  onChange={(e) => setSelectedRole(e.target.value)}
                  className="select mt-4 w-full"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {roleName(r)}
                    </option>
                  ))}
                </select>
                <div className="users-role-dialog-actions mt-6 flex justify-end gap-3">
                  <button
                    onClick={() => setEditingRole(null)}
                    className="btn btn-secondary"
                  >
                    {__('Cancel')}
                  </button>
                  <button
                    onClick={handleRoleChange}
                    disabled={selectedRole === editingRole.currentRole}
                    className="btn btn-primary disabled:opacity-50"
                  >
                    {__('Update')}
                  </button>
                </div>
              </div>
            </dialog>
          )}

          {/* Ban confirmation */}
          <ConfirmDialog
            open={!!banTarget?.banned}
            title={__('Unban user?')}
            message={__('Unban {name}? They will regain access.', {
              name: banTarget?.name ?? '',
            })}
            confirmLabel={__('Unban')}
            onConfirm={handleUnban}
            onCancel={() => setBanTarget(null)}
          />
          {banTarget && !banTarget.banned && (
            <UserNoticeDialog
              key={banTarget.id}
              kind="block"
              member={banTarget}
              browserId={browserId}
              onClose={() => setBanTarget(null)}
              onDone={() => {
                setBanTarget(null);
                void utils.users.list.invalidate();
              }}
            />
          )}

          {/* GDPR Anonymize confirmation */}
          <ConfirmDialog
            open={!!anonymizeTarget}
            title={__('Anonymize user? (GDPR)')}
            message={__(
              `Permanently anonymize ${anonymizeTarget?.name}? This will delete all sessions, credentials, and overwrite personal data. This action cannot be undone.`
            )}
            confirmLabel={__('Anonymize')}
            variant="danger"
            onConfirm={() => {
              if (!anonymizeTarget || gdprAnonymize.isPending) return;
              setAnonymizeTarget(null);
              gdprAnonymize.mutate({ id: anonymizeTarget.id, browserId });
            }}
            onCancel={() => setAnonymizeTarget(null)}
          />
        </div>
      </main>
    </>
  );
}

function PendingErasures({ browserId }: { browserId: string }) {
  const __ = useAdminTranslations();
  const [open, setOpen] = useState(false);
  return (
    <section className="mt-4">
      <button
        type="button"
        className="btn btn-secondary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {__('Pending account deletions')}
      </button>
      {open && <PendingErasureList browserId={browserId} />}
    </section>
  );
}

type PendingErasure = { id: string; mode: 'full' | 'pseudonymize' };

function PendingErasureList({ browserId }: { browserId: string }) {
  const __ = useAdminTranslations();
  const locale = usePublicLocale();
  const utils = trpc.useUtils();
  const [target, setTarget] = useState<PendingErasure | null>(null);
  const review = trpc.users.pendingErasures.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
  });
  const retry = trpc.users.gdprAnonymize.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    onSettled: () => {
      void utils.users.list.invalidate();
      void utils.users.counts.invalidate();
    },
  });
  const busy = review.isPending || retry.isPending;
  const page = !busy && review.isSuccess ? review.data : undefined;
  function refresh(after?: string) {
    if (busy) return;
    setTarget(null);
    retry.reset();
    review.mutate({ browserId, after });
  }
  return (
    <div className="card mt-3 space-y-3 p-4">
      <button
        type="button"
        className="btn btn-secondary"
        disabled={busy}
        onClick={() => refresh()}
      >
        {__('Load pending requests')}
      </button>
      {(review.isError || retry.isError) && (
        <p role="alert">
          {__('Check your login and reload the pending requests.')}
        </p>
      )}
      {retry.isSuccess && <p role="status">{__('User anonymized')}</p>}
      {page?.items.length === 0 && (
        <p role="status">{__('No pending requests on this page.')}</p>
      )}
      {page?.items.map(({ id, mode, requestedAt }) => (
        <div key={id} className="flex flex-wrap items-center gap-3">
          <code className="min-w-0 break-all">{id}</code>
          {requestedAt && (
            <time dateTime={new Date(requestedAt).toISOString()}>
              {new Date(requestedAt).toLocaleString(locale)}
            </time>
          )}
          {mode && (
            <button
              className="btn btn-secondary"
              type="button"
              onClick={() => setTarget({ id, mode })}
            >
              {mode === 'full'
                ? __('Retry deletion')
                : __('Retry pseudonymization')}
            </button>
          )}
        </div>
      ))}
      {page?.next && (
        <button
          className="btn btn-secondary"
          type="button"
          onClick={() => refresh(page.next ?? undefined)}
        >
          {__('Next page')}
        </button>
      )}
      <ConfirmDialog
        open={!!target && !!page}
        title={
          target?.mode === 'pseudonymize'
            ? __('Retry pseudonymization')
            : __('Retry deletion')
        }
        message={__('Resume the irreversible request for account {id}?', {
          id: target?.id ?? '',
        })}
        confirmLabel={__('Retry')}
        variant="danger"
        onCancel={() => setTarget(null)}
        onConfirm={() => {
          if (
            !target ||
            !page?.items.some(
              (row) => row.id === target.id && row.mode === target.mode
            )
          )
            return;
          setTarget(null);
          review.reset();
          retry.mutate({ ...target, browserId, resume: true });
        }}
      />
    </div>
  );
}
