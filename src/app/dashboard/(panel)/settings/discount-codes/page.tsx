'use client';

import { useState } from 'react';

import { DiscountTerms } from '../billing/components/DiscountTerms';
import { ArrowLeft, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';

import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { adminPanel } from '@/config/routes';
import { DiscountType } from '@/core-payments/types/payment';
import type { DiscountSummary } from '@/core-subscriptions/lib/discount-administration';
import type { DiscountOption } from '@/core-subscriptions/lib/discount-catalogue';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { toast } from '@/store/toast-store';

const DISCOUNT_TYPE_LABELS: Record<string, string> = {
  [DiscountType.PERCENTAGE]: 'Percentage',
  [DiscountType.FIXED_PRICE]: 'Fixed Price',
  [DiscountType.TRIAL]: 'Trial',
  [DiscountType.FREE_TRIAL]: 'Free Trial',
};

/** The value a datetime-local field needs. */
function localTime(value: Date | string | null) {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}

type PriceDraft = { revision: string; values: string[] };
function buildScope(options: DiscountOption[], values: string[]) {
  const plans = new Map<
    string,
    Partial<
      Record<
        DiscountOption['interval'],
        { type: DiscountType.FIXED_PRICE; value: number }
      >
    >
  >();
  for (const [index, entry] of options.entries()) {
    const raw = values[index];
    if (!raw) continue;
    const value = Number(raw);
    if (
      !/^\d+$/.test(raw) ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value >= entry.priceCents ||
      value > 100_000_00
    )
      return;
    plans.set(entry.plan, {
      ...plans.get(entry.plan),
      [entry.interval]: { type: DiscountType.FIXED_PRICE, value },
    });
  }
  if (plans.size > 0 && plans.size <= 100)
    return {
      kind: 'plan-intervals-v1' as const,
      plans: Object.fromEntries(plans),
    };
}

const reviewOptions = {
  retry: false,
  refetchOnWindowFocus: true,
  gcTime: typeof window === 'undefined' ? Infinity : 0,
} as const;
function useDiscountRead() {
  const codesQuery = trpc.discountCodes.list.useQuery(undefined, reviewOptions);
  const prices = trpc.discountCodes.catalogue.useQuery(
    undefined,
    reviewOptions
  );
  return { codesQuery, prices };
}
export default function DiscountCodesPage() {
  const __ = useAdminTranslations();
  const { codesQuery, prices } = useDiscountRead();
  if (codesQuery.isError || prices.isError || codesQuery.error || prices.error)
    return <p role="alert">{__('Could not load discount codes.')}</p>;
  if (codesQuery.isLoading || prices.isLoading)
    return <p role="status">{__('Loading...')}</p>;
  const list = codesQuery.data;
  if (!list?.browserId || prices.data?.browserId !== list.browserId)
    return <p role="alert">{__('Could not load discount codes.')}</p>;
  return (
    <DiscountEditor
      key={list.browserId}
      browserId={list.browserId}
      codes={list.codes}
      catalogue={prices.data}
    />
  );
}

function DiscountEditor({
  browserId,
  codes,
  catalogue,
}: {
  browserId: string;
  codes: NonNullable<
    ReturnType<typeof useDiscountRead>['codesQuery']['data']
  >['codes'];
  catalogue: NonNullable<ReturnType<typeof useDiscountRead>['prices']['data']>;
}) {
  const __ = useAdminTranslations();
  const utils = trpc.useUtils();

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<{
    id: string;
    revision: string;
  } | null>(null);
  const editId = editing?.id;
  const [code, setCode] = useState('');
  const [discountType, setDiscountType] = useState<DiscountType>(
    DiscountType.PERCENTAGE
  );
  const [discountValue, setDiscountValue] = useState<number | null>(null);
  const [trialDays, setTrialDays] = useState<number | null>(null);
  const [trialPriceCents, setTrialPriceCents] = useState<number | null>(null);
  const [maxUses, setMaxUses] = useState<number | null>(null);
  const [maxUsesPerUser, setMaxUsesPerUser] = useState(1);
  const [validFrom, setValidFrom] = useState('');
  const [validUntil, setValidUntil] = useState('');
  const [timeLimitHours, setTimeLimitHours] = useState<number | null>(null);
  const [isActive, setIsActive] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    revision: string;
    code: string;
  } | null>(null);

  const [draft, setDraft] = useState<PriceDraft | null>(null);
  const [preserveTerms, setPreserveTerms] = useState(false);
  const catalogueChanged = !!draft && catalogue?.revision !== draft.revision;
  const scope =
    draft && catalogue && !catalogueChanged
      ? buildScope(catalogue.options, draft.values)
      : undefined;

  const createCode = trpc.discountCodes.create.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    onSuccess: () => {
      toast.success(__('Discount code created'));
      resetForm();
      utils.discountCodes.list.invalidate();
      utils.billing.listDiscountCodes.invalidate();
    },
    onError: (err) => {
      toast.error(
        err.data?.code === 'CONFLICT'
          ? __(
              'This discount changed. Open it again to review the current terms.'
            )
          : __('Error')
      );
      utils.discountCodes.catalogue.invalidate();
      utils.discountCodes.list.invalidate();
    },
  });

  const updateCode = trpc.discountCodes.update.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    onSuccess: () => {
      toast.success(__('Discount code updated'));
      resetForm();
      utils.discountCodes.list.invalidate();
      utils.billing.listDiscountCodes.invalidate();
    },
    onError: (err) => {
      toast.error(
        err.data?.code === 'CONFLICT'
          ? __(
              'This discount changed. Open it again to review the current terms.'
            )
          : __('Error')
      );
      utils.discountCodes.catalogue.invalidate();
      utils.discountCodes.list.invalidate();
      utils.billing.listDiscountCodes.invalidate();
    },
  });

  const deleteCode = trpc.discountCodes.delete.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    onSuccess: () => {
      toast.success(__('Discount code deleted'));
      utils.discountCodes.list.invalidate();
      utils.billing.listDiscountCodes.invalidate();
    },
    onError: (err) => {
      toast.error(
        err.data?.code === 'CONFLICT'
          ? __(
              'This discount changed. Open it again to review the current terms.'
            )
          : __('Error')
      );
      utils.discountCodes.catalogue.invalidate();
      utils.discountCodes.list.invalidate();
      utils.billing.listDiscountCodes.invalidate();
    },
  });

  const deletable =
    deleteTarget &&
    codes.some(
      (item) =>
        item.id === deleteTarget.id &&
        item.code === deleteTarget.code &&
        item.revision === deleteTarget.revision &&
        item.canDelete &&
        !item.managed
    );
  function resetForm() {
    setShowForm(false);
    setEditing(null);
    setDraft(null);
    setPreserveTerms(false);
    setCode('');
    setDiscountType(DiscountType.PERCENTAGE);
    setDiscountValue(null);
    setTrialDays(null);
    setTrialPriceCents(null);
    setMaxUses(null);
    setMaxUsesPerUser(1);
    setValidFrom('');
    setValidUntil('');
    setTimeLimitHours(null);
    setIsActive(true);
  }

  function startEdit(item: {
    terms: DiscountSummary;
    planSpecificDiscounts: unknown;
    id: string;
    revision: string;
    code: string;
    discountType: string;
    discountValue: number | null;
    trialDays: number | null;
    trialPriceCents: number | null;
    maxUses: number | null;
    maxUsesPerUser: number;
    validFrom: Date | string | null;
    validUntil: Date | string | null;
    timeLimitHours: number | null;
    isActive: boolean;
  }) {
    setEditing({ id: item.id, revision: item.revision });
    const raw = item.planSpecificDiscounts;
    const scoped =
      !!raw &&
      typeof raw === 'object' &&
      'kind' in raw &&
      typeof raw.kind === 'string';
    const values = catalogue?.options.map(() => '') ?? [];
    const editable =
      scoped &&
      catalogue &&
      item.terms.length > 0 &&
      item.terms.every((term) => {
        const index = catalogue.options.findIndex(
          (option) =>
            option.plan === term.plan &&
            option.interval === term.interval &&
            option.currency === term.currency
        );
        if (index < 0 || term.rule.type !== DiscountType.FIXED_PRICE)
          return false;
        values[index] = String(term.rule.value);
        return true;
      });
    setPreserveTerms(!!scoped && !editable);
    setDraft(
      editable && catalogue ? { revision: catalogue.revision, values } : null
    );
    setCode(item.code);
    setDiscountType(item.discountType as DiscountType);
    setDiscountValue(item.discountValue);
    setTrialDays(item.trialDays);
    setTrialPriceCents(item.trialPriceCents);
    setMaxUses(item.maxUses);
    setMaxUsesPerUser(item.maxUsesPerUser);
    setValidFrom(localTime(item.validFrom));
    setValidUntil(localTime(item.validUntil));
    setTimeLimitHours(item.timeLimitHours);
    setIsActive(item.isActive);
    setShowForm(true);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isPending || stale || !code.trim() || invalidPrice) return;
    const common = {
      browserId,
      code,
      maxUses,
      maxUsesPerUser,
      validFrom: validFrom ? new Date(validFrom) : null,
      validUntil: validUntil ? new Date(validUntil) : null,
      timeLimitHours,
      isActive,
    };
    const defaults = {
      discountType,
      discountValue,
      trialDays,
      trialPriceCents,
    };
    const first =
      scope && draft
        ? {
            discountType: DiscountType.FIXED_PRICE as const,
            discountValue: null,
            trialDays: null,
            trialPriceCents: null,
            expectedCatalogue: draft.revision,
            planSpecificDiscounts: scope,
          }
        : null;
    if (editing) {
      updateCode.mutate({
        id: editing.id,
        expectedRevision: editing.revision,
        ...common,
        ...(preserveTerms ? {} : (first ?? defaults)),
      });
    } else {
      createCode.mutate({ ...common, ...(first ?? defaults) });
    }
  }

  const isPending =
    createCode.isPending || updateCode.isPending || deleteCode.isPending;
  const current = editing ? codes.find((item) => item.id === editing.id) : null;
  const invalidPrice =
    !!(draft && !scope) || (preserveTerms && isActive && !current?.isActive);
  const stale =
    editing &&
    (!current || current.managed || current.revision !== editing.revision);

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <div className="flex items-center gap-3">
            <Link
              href={adminPanel.settings}
              className="rounded-md p-1.5 text-(--text-muted) hover:bg-(--surface-secondary)"
            >
              <ArrowLeft className="h-5 w-5" />
            </Link>
            <h1 className="text-2xl font-bold text-(--text-primary)">
              {__('Discount Codes')}
            </h1>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                resetForm();
                setShowForm(true);
              }}
              disabled={isPending}
              className="btn btn-primary"
            >
              <Plus className="h-4 w-4" />
              {__('New Code')}
            </button>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner">
          {showForm && stale && (
            <p role="alert" className="card mt-4 p-4">
              {__(
                'This discount changed. Open it again to review the current terms.'
              )}
            </p>
          )}
          {showForm && !stale && (
            <form onSubmit={handleSubmit} className="card mt-4 space-y-4 p-6">
              {editId &&
                !draft &&
                !preserveTerms &&
                codes.some(
                  (item) => item.id === editId && !!item.planSpecificDiscounts
                ) && (
                  <p role="status">
                    {__(
                      'This form edits defaults only. Plan-specific prices take precedence.'
                    )}
                  </p>
                )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label className="label" htmlFor="offer-code">
                    {__('Code')}
                  </label>
                  <input
                    id="offer-code"
                    maxLength={50}
                    type="text"
                    required
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    className="input mt-1"
                    placeholder="SAVE20"
                  />
                </div>
                {!draft && !preserveTerms && (
                  <div>
                    <label className="label" htmlFor="offer-type">
                      {__('Type')}
                    </label>
                    <select
                      id="offer-type"
                      value={discountType}
                      onChange={(e) =>
                        setDiscountType(e.target.value as DiscountType)
                      }
                      className="select mt-1"
                    >
                      {Object.entries(DISCOUNT_TYPE_LABELS).map(
                        ([value, label]) => (
                          <option key={value} value={value}>
                            {__(label)}
                          </option>
                        )
                      )}
                    </select>
                  </div>
                )}
              </div>
              {!editing && !!catalogue?.options.length && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={!!draft}
                    onChange={(event) =>
                      setDraft(
                        event.target.checked
                          ? {
                              revision: catalogue.revision,
                              values: catalogue.options.map(() => ''),
                            }
                          : null
                      )
                    }
                  />
                  {__('Set first prices by plan and period')}
                </label>
              )}
              {preserveTerms && (
                <div role="status">
                  <p>
                    {__(
                      'Existing prices are read-only. You can deactivate this code without changing them.'
                    )}
                  </p>
                  <DiscountTerms summary={current?.terms ?? []} />
                </div>
              )}
              {draft &&
                (catalogueChanged || !catalogue ? (
                  <p role="alert">
                    {__('The price catalogue changed. Open the offer again.')}
                  </p>
                ) : (
                  <fieldset className="min-w-0 space-y-3">
                    <legend className="font-semibold">
                      {__('First charge in cents')}
                    </legend>
                    <p className="text-sm">
                      {__(
                        'Leave a period blank to exclude it. Renewals use the regular price.'
                      )}
                    </p>
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                      {catalogue.options.map((entry, i) => {
                        const period =
                          entry.interval === 'monthly'
                            ? __('Monthly')
                            : entry.interval === 'quarterly'
                              ? __('Quarterly')
                              : __('Yearly');
                        const value = draft.values[i] ?? '';
                        return (
                          <label
                            key={JSON.stringify([entry.plan, entry.interval])}
                            className="min-w-0 text-sm wrap-anywhere"
                          >
                            {entry.plan} · {period} ·{' '}
                            {entry.currency.toUpperCase()}{' '}
                            {(entry.priceCents / 100).toFixed(2)}
                            <input
                              className="input mt-1"
                              type="number"
                              step={1}
                              min={1}
                              max={Math.min(100_000_00, entry.priceCents - 1)}
                              value={value}
                              onChange={(event) => {
                                const values = [...draft.values];
                                values[i] = event.target.value;
                                setDraft({ ...draft, values });
                              }}
                            />
                          </label>
                        );
                      })}
                    </div>
                    {!scope && (
                      <p role="status" className="text-sm">
                        {__(
                          'Select at least one period. Each first price must be positive and below the regular price.'
                        )}
                      </p>
                    )}
                  </fieldset>
                ))}

              {!draft && !preserveTerms && (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {(discountType === DiscountType.PERCENTAGE ||
                    discountType === DiscountType.FIXED_PRICE) && (
                    <div>
                      <label className="label" htmlFor="offer-price">
                        {discountType === DiscountType.PERCENTAGE
                          ? __('Percentage (0-100)')
                          : __('Price (cents)')}
                      </label>
                      <input
                        type="number"
                        id="offer-price"
                        required={isActive}
                        value={discountValue ?? ''}
                        onChange={(e) =>
                          setDiscountValue(
                            e.target.value ? Number(e.target.value) : null
                          )
                        }
                        className="input mt-1"
                        min={0}
                        max={
                          discountType === DiscountType.PERCENTAGE
                            ? 100
                            : undefined
                        }
                      />
                    </div>
                  )}
                  {(discountType === DiscountType.TRIAL ||
                    discountType === DiscountType.FREE_TRIAL) && (
                    <>
                      <div>
                        <label className="label" htmlFor="offer-trial">
                          {__('Trial Days')}
                        </label>
                        <input
                          type="number"
                          id="offer-trial"
                          required={isActive}
                          value={trialDays ?? ''}
                          onChange={(e) =>
                            setTrialDays(
                              e.target.value ? Number(e.target.value) : null
                            )
                          }
                          className="input mt-1"
                          min={1}
                          max={365}
                        />
                      </div>
                      {discountType === DiscountType.TRIAL && (
                        <div>
                          <label className="label" htmlFor="offer-trial-price">
                            {__('Trial Price (cents)')}
                          </label>
                          <input
                            type="number"
                            id="offer-trial-price"
                            required={isActive}
                            value={trialPriceCents ?? ''}
                            onChange={(e) =>
                              setTrialPriceCents(
                                e.target.value ? Number(e.target.value) : null
                              )
                            }
                            className="input mt-1"
                            min={0}
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label className="label" htmlFor="offer-limit">
                    {__('Max Uses (leave empty for unlimited)')}
                  </label>
                  <input
                    type="number"
                    id="offer-limit"
                    value={maxUses ?? ''}
                    onChange={(e) =>
                      setMaxUses(e.target.value ? Number(e.target.value) : null)
                    }
                    className="input mt-1"
                    min={1}
                  />
                </div>
                <div>
                  <label className="label" htmlFor="offer-per-user">
                    {__('Max Uses Per User')}
                  </label>
                  <input
                    type="number"
                    id="offer-per-user"
                    value={maxUsesPerUser}
                    onChange={(e) =>
                      setMaxUsesPerUser(Number(e.target.value) || 1)
                    }
                    className="input mt-1"
                    min={1}
                    max={100}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <label className="label">
                  {__('Valid from (your time)')}
                  <input
                    type="datetime-local"
                    value={validFrom}
                    onChange={(e) => setValidFrom(e.target.value)}
                    className="input mt-1"
                  />
                </label>
                <label className="label">
                  {__('Valid until (your time)')}
                  <input
                    type="datetime-local"
                    value={validUntil}
                    min={validFrom}
                    onChange={(e) => setValidUntil(e.target.value)}
                    className="input mt-1"
                  />
                </label>
                <label className="label">
                  {__('Hours to use it after entering (empty for no limit)')}
                  <input
                    type="number"
                    value={timeLimitHours ?? ''}
                    onChange={(e) =>
                      setTimeLimitHours(
                        e.target.value ? Number(e.target.value) : null
                      )
                    }
                    className="input mt-1"
                    min={1}
                    max={8760}
                  />
                </label>
              </div>

              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="rounded border-(--border-primary)"
                />
                {__('Active')}
              </label>

              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={isPending || !code.trim() || invalidPrice}
                  className="btn btn-primary disabled:opacity-50"
                >
                  {isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : null}
                  {editId ? __('Update') : __('Create')}
                </button>
                <button
                  type="button"
                  disabled={isPending}
                  onClick={resetForm}
                  className="btn btn-secondary"
                >
                  {__('Cancel')}
                </button>
              </div>
            </form>
          )}

          <div
            className="card mt-4 max-w-full overflow-x-auto"
            role="region"
            aria-label={__('Discount Codes')}
            tabIndex={0}
          >
            {codes.length === 0 ? (
              <p className="py-12 text-center text-sm text-(--text-muted)">
                {__('No discount codes configured.')}
              </p>
            ) : (
              <table className="w-full">
                <thead className="table-thead">
                  <tr>
                    <th className="table-th">{__('Code')}</th>
                    <th className="table-th">{__('Type')}</th>
                    <th className="table-th">{__('Value')}</th>
                    <th className="table-th">{__('Uses')}</th>
                    <th className="table-th">{__('Valid')}</th>
                    <th className="table-th w-20">{__('Status')}</th>
                    <th className="table-th w-24" />
                  </tr>
                </thead>
                <tbody>
                  {codes.map((item) => (
                    <tr key={item.id} className="table-tr">
                      <td className="table-td font-mono font-medium text-(--text-primary)">
                        {item.code}
                      </td>
                      <td className="table-td text-sm text-(--text-secondary)">
                        {item.planSpecificDiscounts
                          ? __('Plan-specific terms')
                          : __(
                              DISCOUNT_TYPE_LABELS[item.discountType] ??
                                item.discountType
                            )}
                      </td>
                      <td className="table-td text-sm text-(--text-secondary)">
                        <DiscountTerms summary={item.terms} />
                      </td>
                      <td className="table-td text-sm text-(--text-secondary)">
                        {item.currentUses}
                        {item.maxUses !== null ? ` / ${item.maxUses}` : ''}
                      </td>
                      <td className="table-td text-sm text-(--text-secondary)">
                        {item.validFrom || item.validUntil
                          ? [item.validFrom, item.validUntil]
                              .map((date) =>
                                date ? new Date(date).toLocaleDateString() : ''
                              )
                              .join(' - ')
                          : __('Always')}
                        {item.timeLimitHours !== null &&
                          `, ${item.timeLimitHours} h`}
                      </td>
                      <td className="table-td">
                        <span
                          className={`badge ${item.isActive ? 'badge-published' : 'badge-draft'}`}
                        >
                          {item.isActive ? __('Active') : __('Inactive')}
                        </span>
                      </td>
                      <td className="table-td">
                        <div className="flex items-center justify-end gap-1">
                          {item.managed ? (
                            <span className="text-sm text-(--text-muted)">
                              {__('Managed separately')}
                            </span>
                          ) : (
                            <>
                              <button
                                disabled={isPending}
                                onClick={() => startEdit(item)}
                                className="action-btn"
                                title={__('Edit')}
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                              {item.canDelete && (
                                <button
                                  onClick={() =>
                                    setDeleteTarget({
                                      id: item.id,
                                      code: item.code,
                                      revision: item.revision,
                                    })
                                  }
                                  className="action-btn hover:text-red-600"
                                  disabled={isPending}
                                  title={__('Delete')}
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <ConfirmDialog
            open={!!deletable}
            title={__('Delete discount code?')}
            message={__('Code "{code}" will be permanently deleted.', {
              code: deleteTarget?.code ?? '',
            })}
            confirmLabel={__('Delete')}
            variant="danger"
            onConfirm={() => {
              if (deletable && deleteTarget)
                deleteCode.mutate({
                  browserId,
                  id: deleteTarget.id,
                  expectedRevision: deleteTarget.revision,
                });
              setDeleteTarget(null);
            }}
            onCancel={() => setDeleteTarget(null)}
          />
        </div>
      </main>
    </>
  );
}
