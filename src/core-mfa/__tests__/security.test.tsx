import { Security } from '../components/Security';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { asMock } from '@/test-utils';

vi.mock('qrcode.react', () => ({ QRCodeCanvas: () => <canvas /> }));
const status = {
  browserId: 'original-browser',
  allowed: false,
  staff: true,
  fresh: false,
  enrolled: false,
  recovering: false,
  canSetup: true,
  hasKey: false,
  keys: [],
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function responses(...values: object[]) {
  const actions: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, options: RequestInit) => {
      actions.push(JSON.parse(String(options.body)).action);
      const value = values.shift();
      return value instanceof Response ? value : Response.json(value);
    })
  );
  return actions;
}
it('requires explicit acknowledgement and never offers to disable staff protection', async () => {
  const actions = responses(
    { ok: true, status },
    {
      ok: true,
      uri: 'otpauth://totp/demo',
      manualKey: 'SYNTHETIC',
      setupId: 'a'.repeat(64),
    },
    {
      ok: true,
      codes: Array.from({ length: 10 }, (_, i) => 'a'.repeat(23) + i),
    }
  );
  render(<Security brand="Demo" login back="/dashboard" />);
  fireEvent.click(await screen.findByText('Set up authenticator'));
  fireEvent.change(
    await screen.findByLabelText('Six-digit authenticator code'),
    { target: { value: '123456' } }
  );
  fireEvent.click(screen.getByText('Verify code'));
  const button = await screen.findByRole('button', { name: 'Continue' });
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(button.hasAttribute('disabled')).toBe(false);
  expect(screen.queryByText('SYNTHETIC')).toBeNull();
  expect(actions).toEqual(['status', 'setup', 'enroll']);
});
it('keeps trust opt-in and clears the previous input when switching to recovery', async () => {
  responses(
    {
      ok: true,
      status: { ...status, enrolled: true, canSetup: false, hasKey: true },
    },
    { ok: false, error: 'limited' }
  );
  render(<Security brand="Demo" login back="/dashboard" />);
  const trust = await screen.findByRole('checkbox');
  expect((trust as HTMLInputElement).checked).toBe(false);
  fireEvent.change(screen.getByLabelText('Six-digit authenticator code'), {
    target: { value: '123456' },
  });
  fireEvent.click(screen.getByText('Use a recovery code'));
  const input = screen.getByLabelText('Recovery code') as HTMLInputElement;
  expect(input.value).toBe('');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByText(/Recovery removes your passkeys/)).toBeTruthy();
  fireEvent.change(input, { target: { value: '0'.repeat(24) } });
  fireEvent.click(screen.getByText('Start recovery'));
  expect((await screen.findByRole('alert')).textContent).toContain(
    '15 minutes'
  );
});
it('keeps sensitive controls hidden until fresh verification', async () => {
  responses({
    ok: true,
    status: { ...status, allowed: true, enrolled: true, canSetup: false },
  });
  render(<Security brand="Demo" login={false} back="/dashboard" />);
  fireEvent.click(await screen.findByText('Unlock security settings'));
  expect(screen.getByLabelText('Six-digit authenticator code')).toBeTruthy();
  expect(screen.queryByText('Add passkey')).toBeNull();
  expect(screen.queryByText('Turn off two-step verification')).toBeNull();
});

it('requests a new proof immediately when a sensitive operation rejects browser trust', async () => {
  responses({
    ok: true,
    status: {
      ...status,
      allowed: true,
      enrolled: true,
      canSetup: false,
      hasKey: true,
    },
  });
  render(<Security brand="Demo" login={false} sensitive back="/dashboard" />);
  expect(
    await screen.findByLabelText('Six-digit authenticator code')
  ).toBeTruthy();
  expect(screen.getByText('Use a passkey')).toBeTruthy();
  expect(screen.queryByText('Continue')).toBeNull();
  expect(screen.queryByText('Unlock security settings')).toBeNull();
  expect(screen.queryByText('Add passkey')).toBeNull();
});

it('confirms a transfer and hides other changes while showing the new key', async () => {
  const actions = responses(
    {
      ok: true,
      status: {
        ...status,
        allowed: true,
        enrolled: true,
        canSetup: false,
        canTransfer: true,
        fresh: true,
      },
    },
    {
      ok: true,
      uri: 'otpauth://totp/demo',
      manualKey: 'SYNTHETIC',
      setupId: 'a'.repeat(64),
    },
    { ok: true },
    {
      ok: true,
      status: {
        ...status,
        allowed: true,
        enrolled: true,
        canSetup: false,
        canTransfer: true,
        fresh: true,
      },
    }
  );
  render(<Security brand="Demo" login={false} back="/dashboard" />);
  fireEvent.click(await screen.findByText('Replace authenticator'));
  expect(screen.getByText(/current authenticator works/)).toBeTruthy();
  fireEvent.click(screen.getByText('Replace authenticator'));
  await screen.findByText('SYNTHETIC');
  expect(screen.queryByText('Replace recovery codes')).toBeNull();
  fireEvent.click(screen.getByText('Cancel setup'));
  expect(screen.queryByText('SYNTHETIC')).toBeNull();
  expect(await screen.findByText('Add passkey')).toBeTruthy();
  expect(actions).toEqual(['status', 'setup', 'cancelSetup', 'status']);
});

it.each([
  [new Response('Too Many Requests', { status: 429 }), 'Wait a minute'],
  [new Response(null, { status: 401 }), 'Sign in again'],
  [new Response(null, { status: 503 }), 'Verification is unavailable'],
  [{ ok: false, error: 'denied' }, 'security review'],
] as const)(
  'distinguishes initial failures and retries only status (%#)',
  async (result, message) => {
    const actions = responses(result, { ok: true, status });
    render(<Security brand="Demo" login back="/dashboard" />);
    expect((await screen.findByRole('alert')).textContent).toContain(message);
    expect(screen.queryByText('Set up authenticator')).toBeNull();
    fireEvent.click(screen.getByText('Check session again'));
    await screen.findByText('Set up authenticator');
    expect(actions).toEqual(['status', 'status']);
  }
);

it('clears a throttled proof without replaying it or reporting an account lock', async () => {
  const actions = responses(
    { ok: true, status: { ...status, enrolled: true, canSetup: false } },
    new Response('Too Many Requests', { status: 429 })
  );
  render(<Security brand="Demo" login back="/dashboard" />);
  const input = (await screen.findByLabelText(
    'Six-digit authenticator code'
  )) as HTMLInputElement;
  fireEvent.change(input, { target: { value: '123456' } });
  fireEvent.click(screen.getByText('Verify code'));
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Wait a minute'
  );
  expect(input.value).toBe('');
  expect(actions).toEqual(['status', 'verify']);
});

const settings = {
  ok: true,
  status: {
    ...status,
    allowed: true,
    enrolled: true,
    fresh: true,
    canSetup: false,
  },
};
it('requires a new proof after acknowledging rotated codes without replaying the change', async () => {
  const codes = Array.from({ length: 10 }, (_, i) => 'b'.repeat(23) + i);
  const actions = responses(
    settings,
    { ok: true, codes },
    { ok: true, status: { ...status, enrolled: true, canSetup: false } }
  );
  render(<Security brand="Demo" login={false} back="/dashboard" />);
  fireEvent.click(await screen.findByText('Replace recovery codes'));
  fireEvent.click(screen.getByText('Replace recovery codes'));
  await screen.findByText(codes[0] ?? 'missing');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Continue'));
  await screen.findByLabelText('Six-digit authenticator code');
  expect(screen.queryByText(codes[0] ?? 'missing')).toBeNull();
  expect(screen.queryByText('Add passkey')).toBeNull();
  expect(actions).toEqual(['status', 'rotate', 'status']);
});
it('does not leave stale settings visible after a successful change and failed status read', async () => {
  const actions = responses(
    settings,
    { ok: true },
    new Response(null, { status: 503 }),
    { ok: true, status: { ...status, enrolled: true, canSetup: false } }
  );
  render(<Security brand="Demo" login={false} back="/dashboard" />);
  fireEvent.click(await screen.findByText('Forget all browsers'));
  fireEvent.click(screen.getByText('Forget all browsers'));
  await screen.findByRole('alert');
  expect(screen.queryByText('Continue')).toBeNull();
  expect(screen.queryByText('Replace recovery codes')).toBeNull();
  fireEvent.click(screen.getByText('Check session again'));
  await screen.findByLabelText('Six-digit authenticator code');
  expect(actions).toEqual(['status', 'forget', 'status', 'status']);
});

function delayedResponse() {
  let finish: (response: Response) => void = () => {
    throw Error('Missing request');
  };
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  return { pending, finish };
}
it('ignores a late initial status after pagehide', async () => {
  const { pending, finish } = delayedResponse();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => pending)
  );
  render(<Security brand="Demo" login={false} back="/dashboard" />);
  fireEvent(window, new Event('pagehide'));
  await act(async () => {
    finish(Response.json(settings));
    await pending;
  });
  expect(screen.queryByText('Add passkey')).toBeNull();
});
it('does not re-display rotated codes after leaving the page', async () => {
  const { pending, finish } = delayedResponse();
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json(settings))
    .mockReturnValueOnce(pending);
  vi.stubGlobal('fetch', call);
  render(<Security brand="Demo" login={false} back="/dashboard" />);
  fireEvent.click(await screen.findByText('Replace recovery codes'));
  fireEvent.click(screen.getByText('Replace recovery codes'));
  expect(call).toHaveBeenCalledTimes(2);
  fireEvent(window, new Event('pagehide'));
  const codes = Array.from({ length: 10 }, (_, i) => 'c'.repeat(23) + i);
  await act(async () => {
    finish(Response.json({ ok: true, codes }));
    await pending;
  });
  expect(screen.queryByText('Save your recovery codes')).toBeNull();
  expect(screen.queryByText(codes[0] ?? 'missing')).toBeNull();
  expect(call).toHaveBeenCalledTimes(2);
});
it('never sends typed authenticator digits when requesting a passkey', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        status: { ...status, enrolled: true, canSetup: false, hasKey: true },
      })
    )
    .mockResolvedValueOnce(Response.json({ ok: false }));
  vi.stubGlobal('fetch', call);
  render(<Security brand="Demo" login back="/dashboard" />);
  fireEvent.change(
    await screen.findByLabelText('Six-digit authenticator code'),
    { target: { value: '123456' } }
  );
  fireEvent.click(screen.getByText('Use a passkey'));
  await screen.findByRole('alert');
  expect(JSON.parse(call.mock.calls[1]?.[1].body)).toEqual({
    action: 'authenticate',
    browserId: status.browserId,
  });
});

it.each([
  ['Turn off two-step verification', 'removes all passkeys and recovery codes'],
  ['Replace recovery codes', 'will stop working immediately'],
  ['Remove passkey', 'no longer work for this account'],
])(
  'explains %s before confirmation and sends nothing on cancel',
  async (label, notice) => {
    const actions = responses({
      ok: true,
      status: {
        ...settings.status,
        staff: false,
        hasKey: true,
        keys: [
          { id: 'one', label: 'Device A' },
          { id: 'two', label: 'Device B' },
        ],
      },
    });
    render(<Security brand="Demo" login={false} back="/dashboard" />);
    const choices = await screen.findAllByText(label);
    const choice = choices.at(-1);
    if (!choice) throw Error('Missing security action');
    fireEvent.click(choice);
    expect(screen.getByText(new RegExp(notice))).toBeTruthy();
    if (label === 'Remove passkey') {
      expect(screen.getByText('Device B')).toBeTruthy();
      expect(screen.queryByText('Device A')).toBeNull();
    }
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByText(new RegExp(notice))).toBeNull();
    expect(actions).toEqual(['status']);
  }
);

it.each([
  { ok: false, error: 'signin' },
  { ok: false, error: 'denied' },
  new Response(null, { status: 401 }),
])('clears setup if the signed browser changes (%#)', async (failure) => {
  responses(
    { ok: true, status },
    {
      ok: true,
      uri: 'otpauth://totp/demo',
      manualKey: 'SYNTHETIC',
      setupId: 'a'.repeat(64),
    },
    failure
  );
  render(<Security brand="Demo" login back="/dashboard" />);
  fireEvent.click(await screen.findByText('Set up authenticator'));
  fireEvent.change(
    await screen.findByLabelText('Six-digit authenticator code'),
    { target: { value: '123456' } }
  );
  fireEvent.click(screen.getByText('Verify code'));
  await screen.findByText('Sign in again to continue.');
  expect(screen.queryByText('SYNTHETIC')).toBeNull();
  expect(screen.queryByLabelText('Six-digit authenticator code')).toBeNull();
  expect(document.querySelector('canvas')).toBeNull();
  const calls: [string, RequestInit][] = asMock(fetch).mock.calls.slice(1);
  expect(calls.map(([, options]) => JSON.parse(String(options?.body)))).toEqual(
    [
      { action: 'setup', browserId: status.browserId },
      { action: 'enroll', browserId: status.browserId, code: '123456' },
    ]
  );
});
