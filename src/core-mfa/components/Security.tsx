'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { destination } from './navigation';
import {
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { Fingerprint, ShieldCheck } from 'lucide-react';
import { QRCodeCanvas } from 'qrcode.react';
import { z } from 'zod';

import { useBlankTranslations } from '@/core/lib/i18n/translations';

const credential = z.object({
  type: z.literal('public-key'),
  id: z.string().min(1).max(1400),
});
const challenge = z.string().min(32).max(128);
const creation = z.object({
  challenge,
  rp: z.object({ name: z.string().max(256), id: z.string().max(253) }),
  user: z.object({
    id: z.string().max(128),
    name: z.string().max(320),
    displayName: z.string().max(320),
  }),
  pubKeyCredParams: z
    .array(z.object({ type: z.literal('public-key'), alg: z.number().int() }))
    .min(1)
    .max(32),
  excludeCredentials: z.array(credential).max(10),
  authenticatorSelection: z.object({ userVerification: z.literal('required') }),
});
const authentication = z.object({
  challenge,
  rpId: z.string().max(253),
  allowCredentials: z.array(credential).min(1).max(10),
  userVerification: z.literal('required'),
});
const stateSchema = z.object({
  browserId: z.string().min(1).max(200),
  allowed: z.boolean(),
  staff: z.boolean(),
  fresh: z.boolean(),
  enrolled: z.boolean(),
  recovering: z.boolean(),
  canSetup: z.boolean(),
  canTransfer: z.boolean().default(false),
  hasKey: z.boolean(),
  keys: z
    .array(z.object({ id: z.string().max(1400), label: z.string().max(60) }))
    .max(10),
});
type State = z.infer<typeof stateSchema>;
const response = z.object({
  ok: z.boolean(),
  error: z.string().max(30).optional(),
  status: stateSchema.optional(),
  codes: z
    .array(z.string().regex(/^[0-9a-f]{24}$/))
    .length(10)
    .optional(),
  uri: z.string().max(4096).optional(),
  manualKey: z.string().max(256).optional(),
  setupId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  options: z
    .object({ challenge: z.string().max(128) })
    .passthrough()
    .optional(),
});
async function post(data: object) {
  const r = await fetch('/api/auth/mfa', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (r.status === 429)
    return response.parse({ ok: false, error: 'throttled' });
  if (r.status === 401 || r.status === 403)
    return response.parse({ ok: false, error: 'signin' });
  if (!r.ok) throw new Error('Verification unavailable');
  return response.parse(await r.json());
}
const field =
  'w-full min-h-12 rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 focus-visible:outline-2 focus-visible:outline-brand-500';
const action =
  'flex min-h-12 w-full items-center justify-center gap-2 rounded-lg bg-brand-700 px-4 py-3 font-semibold text-white hover:bg-brand-800 disabled:opacity-60';
const link =
  'min-h-11 text-left font-medium underline underline-offset-4 hover:decoration-2 disabled:opacity-60';
type Change = 'setup' | 'disable' | 'forget' | 'rotate' | 'removeKey';
export function Security({
  back,
  login,
  sensitive = false,
  brand,
}: {
  back: string;
  login: boolean;
  sensitive?: boolean;
  brand: string;
}) {
  const __ = useBlankTranslations();
  const [state, setState] = useState<State>();
  const [setup, setSetup] = useState<{
    uri: string;
    manualKey: string;
    id: string;
  }>();
  const [codes, setCodes] = useState<{ values: string[]; rotated: boolean }>();
  const [remember, setRemember] = useState(false);
  const [recover, setRecover] = useState(false);
  const [unlock, setUnlock] = useState(sensitive);
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState<{ action: Change; id?: string }>();
  const clearSensitiveState = useCallback(() => {
    setCodes(undefined);
    setCode('');
    setSetup(undefined);
    setSaved(false);
    setState(undefined);
    setLabel('');
    setRemember(false);
    setRecover(false);
    setPending(undefined);
    setUnlock(sensitive);
  }, [sensitive]);
  const running = useRef(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    function leave() {
      active.current = false;
      clearSensitiveState();
      setError('');
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      active.current = false;
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, [clearSensitiveState]);
  const target = destination(back);
  const problem = __(
    'Verification is unavailable. Try again or sign in again.'
  );
  const throttled = __('Too many requests. Wait a minute before trying again.');
  const expired = __('Sign in again to continue.');
  const refused = __('This account needs a security review. Contact support.');
  useEffect(() => {
    let current = true;
    void post({ action: 'status' })
      .then((r) => {
        if (!current || !active.current) return;
        if (!r.ok || !r.status) {
          setError(
            r.error === 'signin'
              ? expired
              : r.error === 'throttled'
                ? throttled
                : r.error === 'denied'
                  ? refused
                  : problem
          );
          return;
        }
        if (
          (login || sensitive) &&
          r.status.allowed &&
          (!sensitive || r.status.fresh || !r.status.enrolled)
        ) {
          window.location.replace(target);
          return;
        }
        setState(r.status);
      })
      .catch(() => {
        if (current && active.current) setError(problem);
      });
    return () => {
      current = false;
    };
  }, [login, sensitive, target, problem, expired, refused, throttled, retry]);
  async function run(kind: string, id?: string) {
    if (!active.current || running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    setPending(undefined);
    try {
      if (kind === 'logout') {
        const r = await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (!active.current) return;
        if (r.status === 429) {
          setError(throttled);
          return;
        }
        if (!r.ok) throw new Error('Sign out failed');
        window.location.replace(
          '/login?callbackUrl=' + encodeURIComponent(target)
        );
        return;
      }
      if (!state) return;
      const { browserId } = state;
      // Only a proof action may receive the contents of the code field.
      let result = await post({
        action: kind,
        browserId,
        ...(kind === 'cancelSetup' || kind === 'removeKey' ? { id } : {}),
        ...(kind === 'verify' || kind === 'enroll' || kind === 'recover'
          ? { code }
          : {}),
        ...(kind === 'verify' ? { remember } : {}),
      });
      if (!active.current) return;
      if (result.ok && result.options) {
        if (kind === 'register') {
          const proof = await startRegistration({
            optionsJSON: creation.parse(result.options),
          });
          if (!active.current) return;
          result = await post({
            action: 'addKey',
            browserId,
            response: proof,
            label: label.trim(),
          });
        } else if (kind === 'authenticate') {
          const proof = await startAuthentication({
            optionsJSON: authentication.parse(result.options),
          });
          if (!active.current) return;
          result = await post({
            action: 'confirmKey',
            browserId,
            response: proof,
            remember,
          });
        }
      }
      if (!active.current) return;
      if (!result.ok) {
        if (result.error === 'signin' || result.error === 'denied')
          clearSensitiveState();
        else setCode('');
        setError(
          result.error === 'throttled'
            ? throttled
            : result.error === 'limited'
              ? __('Too many attempts. Wait 15 minutes before trying again.')
              : result.error === 'signin' || result.error === 'denied'
                ? expired
                : __(
                    'Verification failed. Try a new code or use another method.'
                  )
        );
        return;
      }
      setCode('');
      setRecover(false);
      setRemember(false);
      setUnlock(false);
      setLabel('');
      if (kind === 'setup') {
        if (!result.uri || !result.manualKey || !result.setupId)
          throw new Error('Missing setup');
        setSetup({
          uri: result.uri,
          manualKey: result.manualKey,
          id: result.setupId,
        });
        return;
      }
      setSetup(undefined);
      if (result.codes) {
        setCodes({ values: result.codes, rotated: kind === 'rotate' });
        setSaved(false);
        return;
      }
      if (
        (login || sensitive) &&
        (kind === 'verify' || kind === 'authenticate')
      ) {
        window.location.replace(target);
        return;
      }
      // The completed change may have revoked the current grant. Hide old
      // controls even if the status refresh fails or hits the proxy limit.
      setState(undefined);
      const next = await post({ action: 'status', browserId });
      if (!active.current) return;
      setState(next.ok ? next.status : undefined);
      if (!next.ok || !next.status)
        setError(
          next.error === 'throttled'
            ? throttled
            : next.error === 'denied'
              ? refused
              : next.error === 'signin'
                ? expired
                : problem
        );
    } catch {
      if (!active.current) return;
      setCode('');
      setError(problem);
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }
  const challenge =
    state?.enrolled && !state.recovering && (!state.allowed || unlock);
  const replace = state?.recovering && !state.canSetup;
  const recovery = replace || recover;
  const title = codes
    ? __('Save your recovery codes')
    : setup
      ? __('Connect your authenticator')
      : recovery
        ? __('Use a recovery code')
        : challenge
          ? __('Verify your sign-in')
          : __('Two-step verification');
  const changes = {
    setup: __('Replace authenticator'),
    disable: __('Turn off two-step verification'),
    forget: __('Forget all browsers'),
    rotate: __('Replace recovery codes'),
    removeKey: __('Remove passkey'),
  };
  return (
    <main
      className="mx-auto w-full max-w-lg px-5 py-10 [overflow-wrap:anywhere] sm:py-16"
      data-hj-suppress=""
      data-private=""
      data-clarity-mask="true"
      translate="no"
    >
      <header className="mb-7 flex items-center gap-2 font-semibold">
        <ShieldCheck aria-hidden className="text-brand-600" size={27} />
        {brand}
      </header>
      <h1 className="mb-5 text-3xl font-semibold tracking-tight">{title}</h1>
      <div aria-busy={busy} className="space-y-5 leading-relaxed">
        {error && (
          <p role="alert" className="border-l-4 border-danger-500 pl-3">
            {error}
          </p>
        )}
        {!state && error && (
          <button
            type="button"
            className={action}
            disabled={busy}
            onClick={() => {
              setError('');
              setRetry((count) => count + 1);
            }}
          >
            {__('Check session again')}
          </button>
        )}
        {!state && !error && (
          <p role="status">{__('Checking your session...')}</p>
        )}
        {codes ? (
          <div className="space-y-5">
            <p>
              {__(
                'Store these ten single-use codes somewhere safe. They will only appear once.'
              )}
            </p>
            <ol className="grid gap-x-4 gap-y-2 rounded-lg bg-(--surface-secondary) p-4 font-mono text-sm select-all sm:grid-cols-2">
              {codes.values.map((item, i) => (
                <li className="break-all" key={i}>
                  {item}
                </li>
              ))}
            </ol>
            <label className="flex min-h-11 items-center gap-3">
              <input
                type="checkbox"
                checked={saved}
                onChange={(e) => setSaved(e.target.checked)}
              />
              {__('I saved my recovery codes')}
            </label>
            <button
              type="button"
              className={action}
              disabled={!saved}
              onClick={() => {
                if (!codes.rotated) {
                  window.location.replace(target);
                  return;
                }
                // Rotating codes revokes every grant, including this one.
                setCodes(undefined);
                setSaved(false);
                setState(undefined);
                setRetry((n) => n + 1);
              }}
            >
              {__('Continue')}
            </button>
          </div>
        ) : (
          state && (
            <>
              {state.allowed && !unlock && !setup && (
                <a className={action} href={target}>
                  {__('Continue')}
                </a>
              )}
              {setup && (
                <>
                  <p>
                    {__(
                      'Scan this QR code in your authenticator app, or enter the setup key manually.'
                    )}
                  </p>
                  <QRCodeCanvas
                    className="mx-auto max-w-full"
                    value={setup.uri}
                    size={208}
                    marginSize={4}
                    title={__('Authenticator setup code')}
                  />
                  <code className="block rounded-lg bg-(--surface-secondary) p-3 text-center break-all select-all">
                    {setup.manualKey}
                  </code>
                </>
              )}
              {state.canSetup && !setup && (
                <>
                  <p>
                    {state.recovering
                      ? __(
                          'Replace your authenticator within five minutes to recover access.'
                        )
                      : state.staff
                        ? __(
                            'Staff accounts require an authenticator before continuing.'
                          )
                        : __(
                            'Protect your account with a code from an authenticator app.'
                          )}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    className={action}
                    onClick={() => void run('setup')}
                  >
                    {__('Set up authenticator')}
                  </button>
                </>
              )}
              {!state.canSetup && !state.enrolled && (
                <p>{__('Sign in again to set up an authenticator.')}</p>
              )}
              {(challenge || setup || replace) && (
                <form
                  className="space-y-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(
                      setup ? 'enroll' : recovery ? 'recover' : 'verify'
                    );
                  }}
                >
                  {recovery && (
                    <p>
                      {__(
                        'Recovery removes your passkeys and ends all other sessions. Set up a new authenticator within five minutes.'
                      )}
                    </p>
                  )}
                  <label className="block space-y-2">
                    <span className="font-medium">
                      {recovery
                        ? __('Recovery code')
                        : __('Six-digit authenticator code')}
                    </span>
                    <input
                      className={
                        field +
                        ' font-mono ' +
                        (recovery
                          ? ''
                          : 'text-center text-2xl tracking-[0.3em]')
                      }
                      value={code}
                      type="text"
                      inputMode={recovery ? 'text' : 'numeric'}
                      autoComplete="one-time-code"
                      spellCheck={false}
                      autoCapitalize="none"
                      maxLength={recovery ? 24 : 6}
                      pattern={recovery ? '[a-fA-F0-9]{24}' : '[0-9]{6}'}
                      onChange={(e) => setCode(e.target.value.trim())}
                      required
                    />
                  </label>
                  {!setup && !recovery && (
                    <label className="flex min-h-11 items-center gap-3">
                      <input
                        type="checkbox"
                        checked={remember}
                        onChange={(e) => setRemember(e.target.checked)}
                      />
                      {__('Remember this browser for 30 days')}
                    </label>
                  )}
                  <button type="submit" className={action} disabled={busy}>
                    {recovery ? __('Start recovery') : __('Verify code')}
                  </button>
                  {setup && (
                    <button
                      className={link}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setSetup(undefined);
                        setCode('');
                        void run('cancelSetup', setup.id);
                      }}
                    >
                      {__('Cancel setup')}
                    </button>
                  )}
                  {challenge && !recovery && state.hasKey && (
                    <button
                      className={action}
                      type="button"
                      disabled={busy}
                      onClick={() => void run('authenticate')}
                    >
                      <Fingerprint aria-hidden size={20} />
                      {__('Use a passkey')}
                    </button>
                  )}
                  {challenge && (
                    <button
                      className={link}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setCode('');
                        setError('');
                        setRecover(!recover);
                      }}
                    >
                      {recover
                        ? __('Use authenticator instead')
                        : __('Use a recovery code')}
                    </button>
                  )}
                </form>
              )}
              {state.allowed && state.enrolled && !state.fresh && !unlock && (
                <button
                  className={link}
                  type="button"
                  onClick={() => setUnlock(true)}
                >
                  {__('Unlock security settings')}
                </button>
              )}
              {state.fresh &&
                !setup &&
                !unlock &&
                (pending ? (
                  <div className="space-y-3">
                    <p>
                      {pending.action === 'setup'
                        ? __(
                            'Your current authenticator works until you confirm the new code. Confirmation signs out other sessions and replaces your passkeys and recovery codes.'
                          )
                        : __(
                            'This removes remembered access. You may need to verify again.'
                          )}
                    </p>
                    {pending.action === 'disable' && (
                      <p>
                        {__(
                          'Turning this off removes all passkeys and recovery codes and ends all other sessions.'
                        )}
                      </p>
                    )}
                    {pending.action === 'rotate' && (
                      <p>
                        {__(
                          'Your old recovery codes will stop working immediately. Save the new codes before leaving.'
                        )}
                      </p>
                    )}
                    {pending.action === 'removeKey' && (
                      <p>
                        {__(
                          'This passkey will no longer work for this account.'
                        )}{' '}
                        <bdi className="break-all">
                          {
                            state.keys.find((key) => key.id === pending.id)
                              ?.label
                          }
                        </bdi>
                      </p>
                    )}
                    <button
                      className={action}
                      type="button"
                      disabled={busy}
                      onClick={() => void run(pending.action, pending.id)}
                    >
                      {changes[pending.action]}
                    </button>
                    <button
                      className={link}
                      type="button"
                      disabled={busy}
                      onClick={() => setPending(undefined)}
                    >
                      {__('Cancel')}
                    </button>
                  </div>
                ) : (
                  <>
                    <form
                      className="space-y-3"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void run('register');
                      }}
                    >
                      <label className="block space-y-2">
                        <span>{__('Passkey name')}</span>
                        <input
                          className={field}
                          required
                          maxLength={60}
                          value={label}
                          onChange={(e) => setLabel(e.target.value)}
                        />
                      </label>
                      <button
                        disabled={busy || !label.trim()}
                        type="submit"
                        className={action}
                      >
                        {__('Add passkey')}
                      </button>
                    </form>
                    {state.keys.map((key) => (
                      <div
                        key={key.id}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <span className="break-all">{key.label}</span>
                        <button
                          type="button"
                          disabled={busy}
                          className={link}
                          onClick={() =>
                            setPending({ action: 'removeKey', id: key.id })
                          }
                        >
                          {changes.removeKey}
                        </button>
                      </div>
                    ))}
                    <div className="flex flex-col items-start border-t border-(--border-primary) pt-3">
                      <button
                        type="button"
                        className={link}
                        disabled={busy}
                        onClick={() => {
                          if (state.canTransfer)
                            setPending({ action: 'setup' });
                          else setUnlock(true);
                        }}
                      >
                        {changes.setup}
                      </button>
                      {(['rotate', 'forget', 'disable'] as const).map((item) =>
                        item === 'disable' && state.staff ? null : (
                          <button
                            type="button"
                            key={item}
                            disabled={busy}
                            className={link}
                            onClick={() => setPending({ action: item })}
                          >
                            {changes[item]}
                          </button>
                        )
                      )}
                    </div>
                  </>
                ))}
            </>
          )
        )}
        {!codes && (state || error) && (
          <button
            type="button"
            className={link}
            disabled={busy}
            onClick={() => void run('logout')}
          >
            {__('Sign out')}
          </button>
        )}
      </div>
    </main>
  );
}
