'use client';

import { useState } from 'react';

import { ArrowLeft, Loader2, RotateCcw, Save } from 'lucide-react';

import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_LABELS,
  type Locale,
} from '@/lib/constants';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';
import type { TemplateName } from '@/server/jobs/email';
import { toast } from '@/store/toast-store';

const TEMPLATES: { name: TemplateName; label: string; variables: string[] }[] =
  [
    {
      name: 'welcome',
      label: 'Welcome',
      variables: ['siteName', 'appUrl'],
    },
    {
      name: 'verify-email',
      label: 'Email Verification',
      variables: ['name', 'verifyUrl', 'siteName'],
    },
    {
      name: 'password-reset',
      label: 'Password Reset',
      variables: ['name', 'resetUrl', 'siteName'],
    },
    {
      name: 'invitation',
      label: 'Organization Invitation',
      variables: ['organizationName', 'inviteUrl', 'siteName'],
    },
    {
      name: 'payment-failed',
      label: 'Payment Failed',
      variables: ['billingUrl', 'siteName'],
    },
    {
      name: 'subscription-activated',
      label: 'Subscription Activated',
      variables: ['planName', 'dashboardUrl', 'siteName'],
    },
    {
      name: 'trial-ending',
      label: 'Trial Ending',
      variables: [
        'firstName',
        'planName',
        'daysLeft',
        'endsAt',
        'daysPlural',
        'pricingUrl',
        'siteName',
      ],
    },
    {
      name: 'subscription-expiring',
      label: 'Subscription Expiring',
      variables: [
        'planName',
        'daysLeft',
        'endsAt',
        'expiresIn',
        'billingUrl',
        'siteName',
      ],
    },
    {
      name: 'subscription-expired',
      label: 'Subscription Expired',
      variables: ['planName', 'billingUrl', 'siteName'],
    },
    {
      name: 'subscription-canceled',
      label: 'Subscription Canceled',
      variables: ['planName', 'billingUrl', 'siteName'],
    },
    {
      name: 'renewal-failed',
      label: 'Renewal Failed',
      variables: ['planName', 'amount', 'date', 'billingUrl', 'siteName'],
    },
    {
      name: 'renewal-suspended',
      label: 'Renewal Failed: Access Paused',
      variables: ['planName', 'amount', 'date', 'billingUrl', 'siteName'],
    },
    {
      name: 'renewal-card-needed',
      label: 'Renewal Needs a Card',
      variables: ['planName', 'amount', 'date', 'billingUrl', 'siteName'],
    },
    {
      name: 'staff-alert',
      label: 'Staff Alert',
      variables: [
        'siteName',
        'source',
        'errorShort',
        'kind',
        'signature',
        'error',
        'diagnostics',
        'payload',
        'stack',
      ],
    },
    {
      name: 'gdpr-deletion',
      label: 'Account Deletion Confirmation',
      variables: ['siteName', 'userName', 'contactEmail', 'brandColor'],
    },
    {
      name: 'support-ticket-new',
      label: 'Support: New Ticket (staff)',
      variables: [
        'subject',
        'customerEmail',
        'priority',
        'customerName',
        'brandColor',
        'preview',
        'ticketUrl',
      ],
    },
    {
      name: 'support-ticket-reply',
      label: 'Support: Customer Reply (staff)',
      variables: [
        'subject',
        'customerEmail',
        'customerName',
        'brandColor',
        'preview',
        'ticketUrl',
      ],
    },
    {
      name: 'support-ticket-answer',
      label: 'Support: Staff Answer (customer)',
      variables: ['subject', 'name', 'brandColor', 'preview', 'ticketUrl'],
    },
  ];

// ---------------------------------------------------------------------------
// Editor sub-component — keyed on `editing` so it remounts with fresh state
// ---------------------------------------------------------------------------

type Template = (typeof TEMPLATES)[number];

function TemplateEditor({
  template,
  locale,
  fallback,
  retryRead,
  initialSubject,
  initialHtml,
  hasOverride,
  onClose,
}: {
  template: Template;
  locale: Locale;
  fallback: boolean;
  retryRead?: () => void;
  initialSubject: string;
  initialHtml: string;
  hasOverride: boolean;
  onClose: () => void;
}) {
  const __ = useAdminTranslations();
  const utils = trpc.useUtils();
  const templateName = template.name;

  const [subject, setSubject] = useState(initialSubject);
  const [html, setHtml] = useState(initialHtml);
  const [resetTarget, setResetTarget] = useState<TemplateName | null>(null);

  const setOption = trpc.options.set.useMutation({
    onSuccess: async () => {
      toast.success(__('Template saved'));
      await utils.options.getByPrefix.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const deleteOption = trpc.options.delete.useMutation({
    onSuccess: async () => {
      toast.success(__('Template reset to default'));
      await utils.options.getByPrefix.invalidate();
      onClose();
    },
    onError: (err) => toast.error(err.message),
  });

  const busy = setOption.isPending || deleteOption.isPending;
  const canSave = !retryRead && !busy && !!subject.trim() && !!html.trim();

  function handleSave() {
    if (!canSave) return;
    setOption.mutate({
      key: `email.template.${locale}.${templateName}`,
      value: { subject, html },
    });
  }

  function handleReset() {
    if (retryRead || !resetTarget || busy || !hasOverride) return;
    deleteOption.mutate({ key: `email.template.${locale}.${resetTarget}` });
    setResetTarget(null);
  }

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <div className="flex items-center gap-3">
            <button
              aria-label={__('Back')}
              disabled={busy}
              onClick={onClose}
              className="btn btn-secondary"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <h1 className="text-2xl font-bold text-(--text-primary)">
              {__('Edit: {label}', { label: __(template.label) })} ·{' '}
              {LOCALE_LABELS[locale]}
            </h1>
          </div>
          <div className="flex items-center gap-2">
            {hasOverride && (
              <button
                disabled={busy || !!retryRead}
                onClick={() => setResetTarget(templateName)}
                className="btn btn-secondary"
              >
                <RotateCcw className="h-4 w-4" />
                {__('Reset to Default')}
              </button>
            )}
            <button
              onClick={handleSave}
              disabled={!canSave}
              className="btn btn-primary disabled:opacity-50"
            >
              {setOption.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              {__('Save')}
            </button>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner email-editor-page">
          {retryRead && (
            <div role="alert" className="flex items-center gap-2">
              {__('Email Templates')} · {__('Error')}
              <button className="btn btn-secondary" onClick={retryRead}>
                {__('Retry')}
              </button>
            </div>
          )}
          <div className="space-y-4">
            <div className="card p-4">
              <label
                htmlFor="mail-subject"
                className="block text-sm font-medium text-(--text-secondary)"
              >
                {__('Subject')}
              </label>
              <input
                type="text"
                id="mail-subject"
                disabled={busy}
                required
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                className="input mt-1"
                placeholder={__('Email subject line')}
              />
            </div>

            <div className="card p-4">
              <label
                htmlFor="mail-html"
                className="block text-sm font-medium text-(--text-secondary)"
              >
                {__('HTML Body')}
              </label>
              <textarea
                id="mail-html"
                disabled={busy}
                required
                value={html}
                onChange={(e) => setHtml(e.target.value)}
                rows={16}
                className="textarea mt-1 font-mono text-xs"
                placeholder="<html>...</html>"
              />
            </div>

            <div className="card p-4">
              <p className="text-sm font-medium text-(--text-secondary)">
                {__('Available Variables')}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {template.variables.map((v) => (
                  <code
                    key={v}
                    className="rounded bg-(--surface-secondary) px-2 py-0.5 text-xs text-(--text-secondary)"
                  >
                    {`{{${v}}}`}
                  </code>
                ))}
              </div>
            </div>

            {html && (
              <div className="card p-4">
                <p className="text-sm font-medium text-(--text-secondary)">
                  {__('Preview')}
                </p>
                <iframe
                  referrerPolicy="no-referrer"
                  srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">${html}`}
                  title={__('Preview')}
                  className="mt-2 h-80 w-full rounded border border-(--border-primary) bg-white"
                  sandbox=""
                />
              </div>
            )}
          </div>

          <ConfirmDialog
            open={!!resetTarget}
            title={__('Reset to default?')}
            message={
              fallback
                ? __('Default') + ' · ' + LOCALE_LABELS[DEFAULT_LOCALE]
                : __(
                    'This will remove your customizations and revert to the file-based template.'
                  )
            }
            confirmLabel={__('Reset')}
            variant="danger"
            onConfirm={handleReset}
            onCancel={() => setResetTarget(null)}
          />
        </div>
      </main>
    </>
  );
}

// ---------------------------------------------------------------------------
// Main page component
// ---------------------------------------------------------------------------

export default function EmailTemplatesPage() {
  const __ = useAdminTranslations();

  const [locale, setLocale] = useState<Locale>(DEFAULT_LOCALE);
  const [editing, setEditing] = useState<Template | null>(null);

  const templateOptions = trpc.options.getByPrefix.useQuery(
    { prefix: 'email.template.' },
    { enabled: true }
  );

  function getOverride(name: TemplateName, lang = locale) {
    const value = templateOptions.data?.[`email.template.${lang}.${name}`];
    if (
      !value ||
      typeof value !== 'object' ||
      !('html' in value) ||
      typeof value.html !== 'string'
    )
      return;
    return {
      subject:
        'subject' in value && typeof value.subject === 'string'
          ? value.subject
          : '',
      html: value.html,
    };
  }
  function fallsBack(name: TemplateName) {
    return (
      locale !== DEFAULT_LOCALE && !!getOverride(name, DEFAULT_LOCALE)?.html
    );
  }

  if (!editing && templateOptions.isError)
    return (
      <main className="dash-main">
        <p role="alert">
          {__('Email Templates')} · {__('Error')}
        </p>
        <button
          className="btn btn-secondary"
          onClick={() => void templateOptions.refetch()}
        >
          {__('Retry')}
        </button>
      </main>
    );

  if (!editing && templateOptions.isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
      </div>
    );
  }

  if (editing) {
    const override = getOverride(editing.name);
    return (
      <TemplateEditor
        key={locale + ':' + editing.name}
        template={editing}
        locale={locale}
        fallback={fallsBack(editing.name)}
        retryRead={
          templateOptions.isError
            ? () => void templateOptions.refetch()
            : undefined
        }
        initialSubject={override?.subject ?? ''}
        initialHtml={override?.html ?? ''}
        hasOverride={!!override}
        onClose={() => setEditing(null)}
      />
    );
  }

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Email Templates')}
          </h1>
          <label className="flex items-center gap-2">
            <span>{__('Language')}</span>
            <select
              className="input"
              aria-label={__('Language')}
              value={locale}
              onChange={(event) => {
                const next = LOCALES.find((l) => l === event.target.value);
                if (next) setLocale(next);
              }}
            >
              {LOCALES.map((lang) => (
                <option key={lang} value={lang}>
                  {LOCALE_LABELS[lang]}
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner email-templates-page">
          <p className="text-sm text-(--text-muted)">
            {__(
              'Customize email templates. Overrides are stored in the database; unmodified templates use the default file.'
            )}
          </p>

          <div className="email-templates-cards mt-4 grid gap-4 sm:grid-cols-2">
            {TEMPLATES.map((t) => {
              const hasOverride = !!getOverride(t.name);
              return (
                <button
                  key={t.name}
                  onClick={() => setEditing(t)}
                  className="card p-4 text-left transition-shadow hover:ring-1 hover:ring-brand-400"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-(--text-primary)">
                      {__(t.label)}
                    </h3>
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-xs font-medium',
                        hasOverride
                          ? 'bg-brand-100 text-brand-700 dark:bg-[oklch(0.65_0.17_var(--brand-hue)_/_0.15)] dark:text-brand-400'
                          : 'bg-(--surface-secondary) text-(--text-muted)'
                      )}
                    >
                      {hasOverride
                        ? __('Custom')
                        : fallsBack(t.name)
                          ? __('Custom') + ' · ' + LOCALE_LABELS[DEFAULT_LOCALE]
                          : __('Default')}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-(--text-muted)">
                    {__('Variables: {vars}', {
                      vars: t.variables.map((v) => `{{${v}}}`).join(', '),
                    })}
                  </p>
                </button>
              );
            })}
          </div>
        </div>
      </main>
    </>
  );
}
