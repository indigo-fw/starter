import { StrictMode } from 'react';

import { AttributionCapture } from '../components/AttributionCapture';
import { MemberInvites } from '../components/MemberInvites';
import { marketingExtras } from '../lib/attribution-sanitizer';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  marketing: true,
  stored: undefined as boolean | undefined,
  browser: 'browser',
  acting: false,
  refreshing: false,
  owner: 'session',
  pending: false,
  email: 'guest@example.test',
  claim: vi.fn(),
  capture: vi.fn(),
  invite: vi.fn(),
  issue: vi.fn(),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    isPending: state.pending,
    isRefetching: state.refreshing,
    data: {
      user: { id: state.owner, email: state.email },
      session: {
        id: state.browser,
        userId: state.owner,
        impersonatedBy: state.acting ? 'staff' : null,
      },
    },
  }),
}));
vi.mock('@/core/lib/consent/context', () => ({
  useConsentSafe: () => ({
    hasConsented: true,
    permitsNow: () => state.stored ?? state.marketing,
    consent: { marketing: state.marketing },
  }),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (s: string) => s,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    auth: {
      captureAttribution: { useMutation: () => ({ mutate: state.capture }) },
    },
    affiliates: {
      inviteOverview: { useQuery: state.invite },
      issueInvite: { useMutation: () => ({ mutate: state.issue }) },
      claimInvite: { useMutation: () => ({ mutate: state.claim }) },
    },
  },
}));
const code = 'abcdefghijklmnop12345678';
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  document.cookie = 'indigo_attribution=; path=/; max-age=0';
  window.history.replaceState({}, '', '/');
  state.marketing = true;
  state.email = 'guest@example.test';
  state.browser = 'browser';
  state.acting = false;
  state.refreshing = false;
  state.owner = 'session';
  state.stored = undefined;
  state.pending = false;
});
it('preserves pending signup through guest upgrade and clears the code after claim', async () => {
  state.marketing = false;
  window.history.replaceState({}, '', '/?invite=' + code);
  const view = render(<AttributionCapture />);
  expect(document.cookie).not.toContain(code);
  state.marketing = true;
  state.claim
    .mockImplementationOnce((_, options) =>
      options.onSuccess({ pending: true })
    )
    .mockImplementationOnce((_, options) =>
      options.onSuccess({ pending: false })
    );
  view.rerender(<AttributionCapture />);
  await waitFor(() => expect(state.claim).toHaveBeenCalledOnce());
  expect(document.cookie).toContain(code);
  window.history.replaceState({}, '', '/');
  state.email = 'member@example.test';
  view.rerender(<AttributionCapture />);
  await waitFor(() => expect(state.claim).toHaveBeenCalledTimes(2));
  expect(state.capture).not.toHaveBeenCalled();
  expect(document.cookie).not.toContain(code);
});
it.each(['ref', 'fpr', 'click_id', 'binomid'])(
  'preserves paid %s precedence without forwarding the invite code',
  async (key) => {
    window.history.replaceState(
      {},
      '',
      '/?invite=' + code + '&' + key + '=partner'
    );
    render(<AttributionCapture />);
    await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
    expect(state.claim).not.toHaveBeenCalled();
    expect(JSON.stringify(state.capture.mock.calls)).not.toContain(code);
    expect(JSON.stringify(state.capture.mock.calls)).toContain('partner');
  }
);
it('requires explicit confirmation to rotate and hides stale details on error', () => {
  state.invite.mockReturnValue({
    data: {
      owner: state.owner,
      code,
      rules: { minimumCents: 500, monthlyCap: 10 },
    },
  });
  const view = render(<MemberInvites />);
  fireEvent.click(screen.getByText('New link'));
  expect(state.issue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Replace link'));
  expect(state.issue).toHaveBeenCalledWith({
    owner: state.owner,
    previous: code,
  });
  state.invite.mockReturnValue({
    data: { owner: state.owner, code },
    error: Error('session'),
  });
  view.rerender(<MemberInvites />);
  expect(view.container.textContent).toBe('');
});

it('drops callback secrets and private routes and bounds the cookie without losing a paid referral', async () => {
  window.history.replaceState(
    {},
    '',
    '/de/reset-password/secret?token=private&ref=primary&utm_campaign=' +
      '%C3%A9'.repeat(500) +
      '&utm_term=' +
      '%C3%A9'.repeat(500)
  );
  render(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  expect(document.cookie.length).toBeLessThan(4000);
  expect(document.cookie).toContain('primary');
  expect(document.cookie).not.toMatch(/secret|token|private|password/);
  expect(state.capture).toHaveBeenCalledWith(
    expect.objectContaining({ refCode: 'primary' }),
    expect.anything()
  );
});
it('filters old cookies before submission and clears them after consent withdrawal', async () => {
  document.cookie =
    'indigo_attribution=' +
    encodeURIComponent(
      JSON.stringify({
        utm_source: 'campaign',
        referrer: 'https://external.test/private?token=secret',
        landing_page: '/de/tools/secret?access=private',
        extraToken: 'secret',
      })
    ) +
    '; path=/';
  const view = render(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  expect(state.capture).toHaveBeenCalledWith(
    expect.objectContaining({
      extra: { referrer: 'https://external.test', landing_page: '/de/tools' },
    }),
    expect.anything()
  );
  state.marketing = false;
  view.rerender(<AttributionCapture />);
  expect(document.cookie).not.toContain('indigo_attribution');
});

it('captures a consented network click with its own offer and all three UTM labels on first touch', async () => {
  state.marketing = false;
  window.history.replaceState(
    {},
    '',
    '/?click_id=sample&offer_id=321&utm_source=42&utm_medium=affiliate&utm_campaign=network&token=secret'
  );
  const view = render(<AttributionCapture />);
  expect(document.cookie).not.toContain('321');
  expect(state.capture).not.toHaveBeenCalled();
  state.marketing = true;
  view.rerender(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  expect(state.capture).toHaveBeenCalledWith(
    expect.objectContaining({
      utmSource: '42',
      utmMedium: 'affiliate',
      utmCampaign: 'network',
      extra: expect.objectContaining({ click_id: 'sample', offer_id: '321' }),
    }),
    expect.anything()
  );
  expect(document.cookie).not.toMatch(/secret|token/);
  window.history.replaceState({}, '', '/?click_id=other&offer_id=123');
  view.unmount();
  render(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(2));
  expect(decodeURIComponent(document.cookie)).not.toContain('"offer_id":"123"');
  expect(JSON.stringify(state.capture.mock.calls.at(-1))).toContain('321');
});
it.each([
  'offer_id=123',
  'ref=another&click_id=x&offer_id=123',
  'click_id=x&binomid=another&offer_id=123',
  'click_id=x&binomid=&binomid=another&offer_id=123',
  'click_id=x%20y&offer_id=123',
  'click_id=x%01y&offer_id=123',
  'click_id=x&fpr=&fpr=another&offer_id=123',
  'click_id=x&ref=&ref=another&offer_id=123',
  'fpr=first&click_id=x&offer_id=123',
  'click_id=x&offer_id=123&offer_id=456',
  'click_id=x&click_id=y&offer_id=123',
  'click_id=x&offer_id=callback',
  'click_id=' + 'a'.repeat(256) + '&offer_id=123',
])(
  'does not attach a standalone, ambiguous or invalid offer for case %#',
  async (query) => {
    window.history.replaceState({}, '', '/?' + query);
    render(<AttributionCapture />);
    if (document.cookie.includes('indigo_attribution'))
      await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
    expect(document.cookie).not.toContain('offer_id');
    expect(JSON.stringify(state.capture.mock.calls)).not.toContain('offer_id');
  }
);
it.each([
  ['a search visit', { utm_source: 'search' }, 'click_id=late', 'late'],
  ['a search visit', { utm_source: 'search' }, 'invite=' + code, code],
  ['a partner', { click_id: 'early' }, 'click_id=late', 'early'],
  ['an invitation', { invite: code }, 'ref=late', code],
  ['a search visit', { utm_source: 'search' }, 'utm_source=late', 'search'],
])('after %s %j the link %s leaves %s', async (_name, stored, query, kept) => {
  state.pending = true;
  document.cookie =
    'indigo_attribution=' +
    encodeURIComponent(JSON.stringify(stored)) +
    '; path=/';
  window.history.replaceState({}, '', '/?' + query);
  render(<AttributionCapture />);
  await waitFor(() => expect(document.cookie).toContain(kept));
  if (kept !== 'late') expect(document.cookie).not.toContain('late');
  else expect(document.cookie).not.toContain('search');
});
it('revalidates untrusted stored extras before persistence', () => {
  expect(marketingExtras({ offer_id: '123' })).toEqual({});
  expect(marketingExtras({ offer_id: 'a123', click_id: 'x' })).toEqual({
    click_id: 'x',
  });
  expect(marketingExtras({ offer_id: '1'.repeat(51), click_id: 'x' })).toEqual({
    click_id: 'x',
  });
  expect(
    marketingExtras({ offer_id: '123', click_id: 'x', fpr: 'partner' })
  ).not.toHaveProperty('offer_id');
  expect(
    marketingExtras({ offer_id: '123', click_id: 'x', callback: 'secret' })
  ).toEqual({ offer_id: '123', click_id: 'x' });
});

it('retries only unacknowledged writes, then clears the exact cookie after confirmation', async () => {
  window.history.replaceState({}, '', '/?utm_source=first');
  render(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  const first = state.capture.mock.calls[0]?.[1];
  expect(state.capture.mock.calls[0]?.[0].owner).toBe('session');
  first.onSuccess({ success: false });
  expect(document.cookie).toContain('first');
  fireEvent.focus(window);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(2));
  first.onSuccess({ success: true });
  expect(document.cookie).toContain('first');
  state.capture.mock.calls[1]?.[1].onError();
  fireEvent.focus(window);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(3));
  expect(state.capture).toHaveBeenCalledTimes(3);
  state.capture.mock.calls[2]?.[1].onSuccess({ success: true });
  expect(document.cookie).not.toContain('indigo_attribution');
});
it('does not send a pending guest claim to the next signed-in account', async () => {
  window.history.replaceState({}, '', '/?invite=' + code);
  const view = render(<AttributionCapture />);
  await waitFor(() => expect(state.claim).toHaveBeenCalledOnce());
  expect(state.claim.mock.calls[0]?.[0]).toEqual({ owner: 'session', code });
  state.claim.mock.calls[0]?.[1].onSuccess({ pending: true });
  state.owner = 'different';
  view.rerender(<AttributionCapture />);
  expect(state.claim).toHaveBeenCalledTimes(1);
  expect(document.cookie).not.toContain(code);
});
it('rechecks consent on focus, including when a stale server grant has been withdrawn elsewhere', async () => {
  state.stored = false;
  window.history.replaceState({}, '', '/?utm_source=first');
  const view = render(<AttributionCapture />);
  expect(state.capture).not.toHaveBeenCalled();
  expect(document.cookie).not.toContain('first');
  state.stored = true;
  state.pending = true;
  view.rerender(<AttributionCapture />);
  expect(state.capture).not.toHaveBeenCalled();
  state.pending = false;
  view.rerender(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  expect(state.capture).toHaveBeenCalledTimes(1);
  state.capture.mock.calls[0]?.[1].onError();
  state.stored = false;
  fireEvent.focus(window);
  expect(state.capture).toHaveBeenCalledTimes(1);
  expect(document.cookie).not.toContain('first');
});
it('does not discard a consented cookie before hydration finishes', async () => {
  state.marketing = false;
  state.stored = true;
  document.cookie =
    'indigo_attribution=' +
    encodeURIComponent(JSON.stringify({ utm_source: 'saved' })) +
    '; path=/';
  const view = render(<AttributionCapture />);
  expect(state.capture).not.toHaveBeenCalled();
  state.marketing = true;
  view.rerender(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  expect(state.capture.mock.calls[0]?.[0].utmSource).toBe('saved');
});

it('hides cached links and clears confirmation when the session changes', () => {
  const data = {
    owner: state.owner,
    code,
    rules: { minimumCents: 500, monthlyCap: 0 },
  };
  state.invite.mockReturnValue({ data, isFetchedAfterMount: false });
  const view = render(<MemberInvites />);
  expect(view.container.textContent).toBe('');
  state.invite.mockReturnValue({ data, isFetchedAfterMount: true });
  view.rerender(<MemberInvites />);
  fireEvent.click(screen.getByText('New link'));
  expect(screen.getByText('Replace link')).toBeTruthy();
  state.owner = 'another';
  view.rerender(<MemberInvites />);
  expect(view.container.textContent).toBe('');
  expect(state.invite.mock.calls.at(-1)?.[0]).toEqual({ owner: 'another' });
  state.invite.mockReturnValue({
    data: { ...data, owner: 'another', code: null },
    isFetchedAfterMount: true,
  });
  view.rerender(<MemberInvites />);
  fireEvent.click(screen.getByText('Create invite link'));
  expect(state.issue).toHaveBeenCalledWith({
    owner: 'another',
    previous: null,
  });
  state.pending = true;
  view.rerender(<MemberInvites />);
  expect(view.container.textContent).toBe('');
  state.pending = false;
  state.owner = 'session';
  state.invite.mockReturnValue({ data, isFetchedAfterMount: true });
  view.rerender(<MemberInvites />);
  expect(screen.queryByText('Replace link')).toBeNull();
  expect(screen.getByText('New link')).toBeTruthy();
});

it('drops an unsubmitted link replacement across logins to the same account', () => {
  state.invite.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      owner: state.owner,
      code,
      rules: { minimumCents: 500, monthlyCap: 0 },
    },
  });
  const view = render(<MemberInvites />);
  fireEvent.click(screen.getByText('New link'));
  expect(screen.getByText('Replace link')).toBeTruthy();
  state.browser = 'other-browser';
  view.rerender(<MemberInvites />);
  expect(screen.queryByText('Replace link')).toBeNull();
  expect(screen.getByText('New link')).toBeTruthy();
  state.browser = '';
  view.rerender(<MemberInvites />);
  expect(view.container.textContent).toBe('');
  expect(state.issue).not.toHaveBeenCalled();
});

it.each(['binomid', 'fpr', 'ref'])(
  'never forwards an offer mixed with %s in an older cookie',
  async (key) => {
    const stored = {
      click_id: 'sample',
      offer_id: '123',
      utm_campaign: 'kept',
      [key]: 'other',
    };
    document.cookie =
      'indigo_attribution=' +
      encodeURIComponent(JSON.stringify(stored)) +
      '; path=/';
    render(<AttributionCapture />);
    await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
    const input = state.capture.mock.calls[0]?.[0];
    expect(input?.utmCampaign).toBe('kept');
    expect(input?.extra).not.toHaveProperty('offer_id');
    expect(state.claim).not.toHaveBeenCalled();
  }
);

it.each(['url', 'cookie'])(
  'drops private campaign values from a %s before dispatch and preserves valid partner attribution',
  async (source) => {
    const values = {
      ref: 'partner',
      utm_source: 'private@example.test',
      utm_campaign: 'https://example.test/secret?token=hidden',
      utm_medium: 'affiliate',
      utm_term: 'redirect%3Dsecret',
      utm_content: 'internal\nsecret',
    };
    if (source === 'cookie')
      document.cookie =
        'indigo_attribution=' +
        encodeURIComponent(JSON.stringify(values)) +
        '; path=/';
    else
      window.history.replaceState(
        {},
        '',
        '/?' + new URLSearchParams(values).toString()
      );
    render(<AttributionCapture />);
    await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
    const input = state.capture.mock.calls[0]?.[0];
    expect(input).toMatchObject({ refCode: 'partner', utmMedium: 'affiliate' });
    expect(JSON.stringify(input)).not.toMatch(/secret|private|hidden/);
    if (source === 'url')
      expect(document.cookie).not.toMatch(/secret|private|hidden/);
  }
);
it('keeps a safe label intact across a multi-byte cookie boundary', async () => {
  const label = 'a'.repeat(254) + '🌺';
  window.history.replaceState(
    {},
    '',
    '/?ref=partner&utm_source=' + encodeURIComponent(label)
  );
  render(<AttributionCapture />);
  await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(1));
  expect(state.capture).toHaveBeenCalledOnce();
  expect(state.capture.mock.calls[0]?.[0]).toMatchObject({
    refCode: 'partner',
    utmSource: label.slice(0, 254),
  });
});

it.each(['pending', 'retry'])(
  'does not claim a %s invite for a different account after reload',
  async (reason) => {
    window.history.replaceState({}, '', '/?invite=' + code);
    const original = render(<AttributionCapture />);
    await waitFor(() => expect(state.claim).toHaveBeenCalledOnce());
    if (reason === 'pending')
      state.claim.mock.calls[0]?.[1].onSuccess({ pending: true });
    else state.claim.mock.calls[0]?.[1].onError();
    expect(document.cookie).toContain(code);
    expect(document.cookie).not.toMatch(/session|guest|example|browser/);
    original.unmount();
    window.history.replaceState({}, '', '/');
    state.owner = 'different';
    render(<AttributionCapture />);
    await waitFor(() => expect(document.cookie).not.toContain(code));
    expect(state.claim).toHaveBeenCalledTimes(1);
    expect(state.capture).not.toHaveBeenCalled();
  }
);
it('resumes a pending invite after guest conversion and reload for the same owner only', async () => {
  window.history.replaceState({}, '', '/?invite=' + code);
  const view = render(<AttributionCapture />);
  await waitFor(() => expect(state.claim).toHaveBeenCalledOnce());
  state.claim.mock.calls[0]?.[1].onSuccess({ pending: true });
  view.unmount();
  window.history.replaceState({}, '', '/');
  state.email = 'new@example.test';
  render(<AttributionCapture />);
  await waitFor(() => expect(state.claim).toHaveBeenCalledTimes(2));
  state.claim.mock.calls[1]?.[1].onSuccess({ pending: false });
  expect(document.cookie).not.toContain(code);
});

it('does not lose an invite to the Strict Mode effect restart', async () => {
  window.history.replaceState({}, '', '/?invite=' + code);
  render(
    <StrictMode>
      <AttributionCapture />
    </StrictMode>
  );
  await waitFor(() => expect(state.claim).toHaveBeenCalledOnce());
  expect(state.claim.mock.calls[0]?.[0]).toEqual({ owner: state.owner, code });
  fireEvent.focus(window);
  expect(state.claim).toHaveBeenCalledOnce();
});
it('does not submit after marketing consent is withdrawn while binding a claim', async () => {
  window.history.replaceState({}, '', '/?invite=' + code);
  render(<AttributionCapture />);
  expect(document.cookie).toContain(code);
  state.stored = false;
  await waitFor(() => expect(document.cookie).not.toContain(code));
  expect(state.claim).not.toHaveBeenCalled();
});
it.each([
  'ref=affiliate',
  'fpr=referral',
  'click_id=network&offer_id=321',
  'binomid=abc',
  'utm_source=public',
])(
  'keeps an interrupted %s with its first account through reloads',
  async (query) => {
    window.history.replaceState({}, '', '/?' + query);
    const first = render(
      <StrictMode>
        <AttributionCapture />
      </StrictMode>
    );
    await waitFor(() => expect(state.capture).toHaveBeenCalledOnce());
    state.capture.mock.calls[0]?.[1].onError();
    const saved = decodeURIComponent(document.cookie);
    expect(saved).toMatch(/"touchOwner":"[a-f0-9]{64}"/);
    expect(saved).not.toMatch(/session|guest@/);
    window.history.replaceState({}, '', '/');
    first.unmount();
    const same = render(<AttributionCapture />);
    await waitFor(() => expect(state.capture).toHaveBeenCalledTimes(2));
    expect(state.capture.mock.calls[1]?.[0]).toEqual(
      state.capture.mock.calls[0]?.[0]
    );
    expect(JSON.stringify(state.capture.mock.calls[1]?.[0])).not.toContain(
      'touchOwner'
    );
    state.capture.mock.calls[1]?.[1].onError();
    same.unmount();
    state.owner = 'other';
    render(<AttributionCapture />);
    await waitFor(() =>
      expect(document.cookie).not.toContain('indigo_attribution')
    );
    expect(state.capture).toHaveBeenCalledTimes(2);
    expect(state.claim).not.toHaveBeenCalled();
  }
);
it('does not send a campaign after consent changes while identifying the owner', async () => {
  window.history.replaceState({}, '', '/?ref=partner');
  render(<AttributionCapture />);
  expect(document.cookie).toContain('partner');
  state.stored = false;
  await waitFor(() => expect(document.cookie).not.toContain('partner'));
  expect(state.capture).not.toHaveBeenCalled();
});

const eligible = {
  owner: 'session',
  code,
  rules: { minimumCents: 500, monthlyCap: 10 },
};
it('advertises only a current eligible program without rendering a code or issuing one', () => {
  const props = { compactAction: <span>Rewards</span> };
  state.invite.mockReturnValue({ data: eligible, isFetchedAfterMount: true });
  const view = render(<MemberInvites {...props} />);
  expect(screen.getByText('Rewards')).toBeTruthy();
  expect(view.container.innerHTML).not.toContain(code);
  expect(screen.queryByRole('button')).toBeNull();
  for (const stale of [
    { isFetchedAfterMount: false },
    { isFetching: true },
    { isPlaceholderData: true },
    { isPaused: true },
    { data: null },
    { data: { ...eligible, owner: 'foreign' } },
  ]) {
    state.invite.mockReturnValue({ data: eligible, ...stale });
    view.rerender(<MemberInvites {...props} />);
    expect(view.container.innerHTML).toBe('');
  }
  expect(state.issue).not.toHaveBeenCalled();
});
it('only shares the current clean link on request and treats cancellation as normal', async () => {
  const share = vi
    .fn()
    .mockRejectedValueOnce(new DOMException('cancel', 'AbortError'))
    .mockRejectedValueOnce(new Error('private reason'));
  vi.stubGlobal('navigator', { share });
  window.history.replaceState({}, '', '/rewards?private=1#hidden');
  const props = {
    share: {
      text: 'Try it',
      links: (url: string) => <a href={url}>Destination</a>,
    },
  };
  state.invite.mockReturnValue({ data: eligible, isFetchedAfterMount: true });
  const view = render(<MemberInvites {...props} />);
  const button = screen.getByRole('button', { name: 'Share invite link' });
  expect(share).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() =>
    expect(share).toHaveBeenCalledWith({
      text: 'Try it',
      url: location.origin + '/?invite=' + code,
    })
  );
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByRole('status')).toBeTruthy();
  expect(view.container.textContent).not.toContain('private reason');
  fireEvent.click(screen.getByText('New link'));
  expect(screen.queryByText('Destination')).toBeNull();
  expect(screen.queryByText('Share invite link')).toBeNull();
  fireEvent.click(screen.getByText('Keep current link'));
  expect(screen.getByText('Destination')).toBeTruthy();
  state.refreshing = true;
  view.rerender(<MemberInvites {...props} />);
  expect(view.container.innerHTML).toBe('');
  state.refreshing = false;
  state.acting = true;
  view.rerender(<MemberInvites {...props} />);
  expect(view.container.innerHTML).toBe('');
  expect(state.issue).not.toHaveBeenCalled();
});
it('hides revoked, paused, malformed and refreshing links and never requires the native sheet', () => {
  const props = {
    share: {
      text: 'Try it',
      links: (url: string) => <a href={url}>Destination</a>,
    },
  };
  state.invite.mockReturnValue({ data: eligible });
  const view = render(<MemberInvites {...props} />);
  expect(screen.queryByText('Share invite link')).toBeNull();
  expect(screen.getByText('Destination')).toBeTruthy();
  for (const stale of [
    { isFetching: true },
    { isPlaceholderData: true },
    { isPaused: true },
    { error: Error('revoked') },
    { data: { ...eligible, code: code + '&x=1' } },
  ]) {
    state.invite.mockReturnValue({ data: eligible, ...stale });
    view.rerender(<MemberInvites {...props} />);
    expect(screen.queryByText('Destination')).toBeNull();
    expect(view.container.innerHTML).not.toContain(code);
  }
});
