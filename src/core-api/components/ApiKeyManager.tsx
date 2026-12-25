'use client';

import { useState } from 'react';

import { AgentConnectPanel } from './AgentConnectPanel';

import { useConfirm } from '@/core/hooks';
import { trpc } from '@/lib/trpc/client';

interface ApiKeyManagerProps {
  __: (key: string) => string;
}

export function ApiKeyManager({ __ }: ApiKeyManagerProps) {
  const confirm = useConfirm();
  const [newKeyName, setNewKeyName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [useSuperkey, setUseSuperkey] = useState(false);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [createdKeyIsAgentReady, setCreatedKeyIsAgentReady] = useState(false);
  const [rolledKey, setRolledKey] = useState<{
    key: string;
    oldExpiresAt: Date;
  } | null>(null);
  const [editingScopesKeyId, setEditingScopesKeyId] = useState<string | null>(
    null
  );
  const [editingScopes, setEditingScopes] = useState<string[]>([]);
  const [editingSuperkey, setEditingSuperkey] = useState(false);

  const utils = trpc.useUtils();
  const { data: keys, isLoading, isError } = trpc.apiKeys.list.useQuery();
  const { data: scopes } = trpc.apiKeys.getScopes.useQuery();

  const createKey = trpc.apiKeys.create.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess(data) {
      setCreatedKey(data.key);
      setNewKeyName('');
      setSelectedScopes([]);
      setUseSuperkey(false);
      utils.apiKeys.list.invalidate();
    },
  });

  const revokeKey = trpc.apiKeys.revoke.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess() {
      utils.apiKeys.list.invalidate();
    },
  });

  const rollKey = trpc.apiKeys.roll.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess(data) {
      setRolledKey({
        key: data.key,
        oldExpiresAt: new Date(data.oldKeyExpiresAt),
      });
      utils.apiKeys.list.invalidate();
    },
  });

  const updateScopes = trpc.apiKeys.updateScopes.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess() {
      setEditingScopesKeyId(null);
      utils.apiKeys.list.invalidate();
    },
  });

  function handleCreate() {
    // Superkeys and keys carrying mcp:invoke can drive the MCP agent endpoint.
    setCreatedKey(null);
    setCreatedKeyIsAgentReady(
      useSuperkey || selectedScopes.includes('mcp:invoke')
    );
    createKey.mutate({
      name: newKeyName.trim(),
      scopes: useSuperkey ? null : selectedScopes,
    });
  }

  function toggleScope(scopeId: string) {
    setSelectedScopes((prev) =>
      prev.includes(scopeId)
        ? prev.filter((s) => s !== scopeId)
        : [...prev, scopeId]
    );
  }

  function startEditingScopes(keyId: string, currentScopes: string[] | null) {
    setEditingScopesKeyId(keyId);
    setEditingSuperkey(currentScopes === null);
    setEditingScopes(currentScopes ?? []);
  }

  function saveEditingScopes() {
    if (!editingScopesKeyId) return;
    updateScopes.mutate({
      id: editingScopesKeyId,
      scopes: editingSuperkey ? null : editingScopes,
    });
  }

  function toggleEditingScope(scopeId: string) {
    setEditingScopes((prev) =>
      prev.includes(scopeId)
        ? prev.filter((s) => s !== scopeId)
        : [...prev, scopeId]
    );
  }

  return (
    <div className="space-y-6">
      {/* ─── Create new key ──────────────────────────────────────────────── */}
      <div className="card p-6">
        <h2 className="mb-4 text-lg font-semibold">{__('Create API Key')}</h2>

        <div className="mb-4 flex gap-3">
          <input
            type="text"
            className="input flex-1"
            placeholder={__('Key name (e.g. Production, Staging)')}
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            maxLength={255}
          />
          <button
            className="btn btn-primary"
            disabled={
              !newKeyName.trim() ||
              (!useSuperkey && !selectedScopes.length) ||
              createKey.isPending
            }
            onClick={handleCreate}
          >
            {createKey.isPending ? __('Creating...') : __('Create Key')}
          </button>
        </div>

        <ScopeSelector
          __={__}
          scopes={scopes ?? []}
          useSuperkey={useSuperkey}
          selectedScopes={selectedScopes}
          onToggleSuperkey={setUseSuperkey}
          onToggleScope={toggleScope}
        />

        {(createKey.isError ||
          revokeKey.isError ||
          rollKey.isError ||
          updateScopes.isError) && (
          <p role="alert">
            {__(
              'Key change failed. Refresh the list and check your permissions.'
            )}
          </p>
        )}
        {createdKey && (
          <KeyReveal
            __={__}
            label={__('Copy your new API key now. You can only see it once.')}
            keyValue={createdKey}
            onDismiss={() => {
              setCreatedKey(null);
              createKey.reset();
            }}
          />
        )}

        {rolledKey && (
          <KeyReveal
            __={__}
            label={
              __('Old key expires') +
              ' ' +
              rolledKey.oldExpiresAt.toLocaleString()
            }
            keyValue={rolledKey.key}
            onDismiss={() => {
              setRolledKey(null);
              rollKey.reset();
            }}
          />
        )}
      </div>

      {/* ─── Agent access snippets ──────────────────────────────────────── */}
      <AgentConnectPanel
        __={__}
        apiKey={createdKeyIsAgentReady ? createdKey : null}
      />

      {/* ─── Keys list ───────────────────────────────────────────────────── */}
      <div className="card">
        <div className="border-b p-6">
          <h2 className="text-lg font-semibold">{__('API Keys')}</h2>
        </div>

        {isError ? (
          <p role="alert">{__('Could not load API keys.')}</p>
        ) : isLoading ? (
          <div className="text-muted p-6">{__('Loading...')}</div>
        ) : !keys?.length ? (
          <div className="text-muted p-6">{__('No API keys yet.')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="table-th">{__('Name')}</th>
                  <th className="table-th">{__('Key')}</th>
                  <th className="table-th">{__('Scopes')}</th>
                  <th className="table-th">{__('Status')}</th>
                  <th className="table-th">{__('Last Used')}</th>
                  <th className="table-th">{__('Created')}</th>
                  <th className="table-th" />
                </tr>
              </thead>
              <tbody>
                {keys.map((key) => (
                  <tr key={key.id} className="table-tr">
                    <td className="table-td font-medium">{key.name}</td>
                    <td className="table-td">
                      <code className="text-sm">{key.prefix}...</code>
                    </td>
                    <td className="table-td text-sm">
                      {editingScopesKeyId === key.id ? (
                        <div className="min-w-[280px]">
                          <ScopeSelector
                            __={__}
                            scopes={scopes ?? []}
                            useSuperkey={editingSuperkey}
                            selectedScopes={editingScopes}
                            onToggleSuperkey={setEditingSuperkey}
                            onToggleScope={toggleEditingScope}
                            compact
                          />
                          <div className="mt-2 flex gap-2">
                            <button
                              className="btn btn-sm btn-primary"
                              disabled={updateScopes.isPending}
                              onClick={saveEditingScopes}
                            >
                              {updateScopes.isPending
                                ? __('Saving...')
                                : __('Save')}
                            </button>
                            <button
                              className="btn btn-sm"
                              onClick={() => setEditingScopesKeyId(null)}
                            >
                              {__('Cancel')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          className="text-muted text-left hover:underline"
                          disabled={key.status !== 'active'}
                          onClick={() => startEditingScopes(key.id, key.scopes)}
                          title={
                            key.status === 'active'
                              ? __('Click to edit scopes')
                              : undefined
                          }
                        >
                          {key.scopes === null ? (
                            <span className="text-amber-600 dark:text-amber-400">
                              {__('All')}
                            </span>
                          ) : key.scopes.length === 0 ? (
                            <span className="text-red-600">{__('None')}</span>
                          ) : (
                            <span>
                              {key.scopes.length} {__('scopes')}
                            </span>
                          )}
                        </button>
                      )}
                    </td>
                    <td className="table-td">
                      <StatusBadge
                        __={__}
                        status={key.status}
                        expiresAt={key.expiresAt}
                      />
                    </td>
                    <td className="table-td text-muted text-sm">
                      {key.lastUsedAt
                        ? new Date(key.lastUsedAt).toLocaleDateString()
                        : __('Never')}
                    </td>
                    <td className="table-td text-muted text-sm">
                      {new Date(key.createdAt).toLocaleDateString()}
                    </td>
                    <td className="table-td">
                      {(key.status === 'active' ||
                        key.status === 'expiring') && (
                        <div className="flex gap-2">
                          {key.status === 'active' && (
                            <button
                              className="btn btn-sm"
                              disabled={rollKey.isPending}
                              onClick={async () => {
                                if (
                                  await confirm({
                                    title: __('Roll this key?'),
                                    message: __(
                                      'The replacement keeps the current expiry. The old key expires in 24 hours or at its original expiry, whichever comes first.'
                                    ),
                                    confirmLabel: __('Roll'),
                                  })
                                ) {
                                  rollKey.mutate({ id: key.id });
                                }
                              }}
                            >
                              {__('Roll')}
                            </button>
                          )}
                          <button
                            className="btn btn-sm text-red-600 hover:text-red-700"
                            disabled={revokeKey.isPending}
                            onClick={async () => {
                              if (
                                await confirm({
                                  title: __('Revoke this API key?'),
                                  message: __(
                                    'This is immediate and cannot be undone.'
                                  ),
                                  variant: 'danger',
                                  confirmLabel: __('Revoke'),
                                })
                              ) {
                                revokeKey.mutate({ id: key.id });
                              }
                            }}
                          >
                            {__('Revoke')}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Sub-components ─────────────────────────────────────────────────────────

interface ScopeSelectorProps {
  __: (s: string) => string;
  scopes: Array<{ id: string; label: string }>;
  useSuperkey: boolean;
  selectedScopes: string[];
  onToggleSuperkey: (v: boolean) => void;
  onToggleScope: (id: string) => void;
  compact?: boolean;
}

function ScopeSelector({
  __,
  scopes,
  useSuperkey,
  selectedScopes,
  onToggleSuperkey,
  onToggleScope,
  compact,
}: ScopeSelectorProps) {
  return (
    <div className={compact ? '' : 'mb-4'}>
      <label className="mb-2 flex items-center gap-2">
        <input
          type="checkbox"
          checked={useSuperkey}
          onChange={(e) => onToggleSuperkey(e.target.checked)}
          className="rounded"
        />
        <span className={`font-medium ${compact ? 'text-xs' : 'text-sm'}`}>
          {__('Full access')}
        </span>
      </label>

      {!useSuperkey && scopes.length > 0 && (
        <div
          className={`pl-5 ${compact ? 'space-y-1' : 'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3'}`}
        >
          {scopes.map((scope) => (
            <label key={scope.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={selectedScopes.includes(scope.id)}
                onChange={() => onToggleScope(scope.id)}
                className="rounded"
              />
              <code className="bg-muted rounded px-1 py-0.5 text-xs">
                {scope.id}
              </code>
              {!compact && (
                <span className="text-muted text-xs">{scope.label}</span>
              )}
            </label>
          ))}
        </div>
      )}

      {!useSuperkey && selectedScopes.length === 0 && (
        <p
          className={`pl-5 text-amber-600 dark:text-amber-400 ${compact ? 'text-xs' : 'text-sm'}`}
        >
          {__('Choose one or more scopes to grant access.')}
        </p>
      )}
    </div>
  );
}

function KeyReveal({
  __,
  label,
  keyValue,
  onDismiss,
}: {
  __: (s: string) => string;
  label: string;
  keyValue: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="mt-4 rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-950/30">
      <div className="flex items-start justify-between">
        <p className="mb-2 font-medium text-green-800 dark:text-green-200">
          {label}
        </p>
        <button
          className="text-muted hover:text-foreground text-sm"
          aria-label={__('Dismiss')}
          onClick={onDismiss}
        >
          &times;
        </button>
      </div>
      <code className="block rounded bg-white p-3 font-mono text-sm break-all select-all dark:bg-black/30">
        {keyValue}
      </code>
      <button
        className="btn btn-secondary mt-2"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(keyValue);
          } catch {
            setCopied(false);
            return;
          }
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }}
      >
        {copied ? __('Copied!') : __('Copy to Clipboard')}
      </button>
    </div>
  );
}

function StatusBadge({
  __,
  status,
  expiresAt,
}: {
  __: (s: string) => string;
  status: string;
  expiresAt: string | Date | null;
}) {
  const isExpiring = status === 'expiring' && Boolean(expiresAt);

  const colorClass = isExpiring
    ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'
    : status === 'active'
      ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
      : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400';

  const label = isExpiring
    ? __('Expiring')
    : __(status.charAt(0).toUpperCase() + status.slice(1));

  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${colorClass}`}
    >
      {label}
    </span>
  );
}
