// @vitest-environment node
import { GET as adminExport } from '../[userId]/route';
import { GET as ownExport, POST as settingsExport } from '../route';
import { TRPCError } from '@trpc/server';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  session: null as {
    user: { id: string; role: string; banned?: boolean };
  } | null,
  revoked: false,
  recent: vi.fn(),
  getSession: vi.fn(),
  export: vi.fn(),
}));
vi.mock('@/core/lib/auth/session-policy', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/core/lib/auth/session-policy')>();
  return { ...original, requireRecentSession: state.recent };
});
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: state.getSession } },
}));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/core/lib/analytics/gdpr', () => ({ exportUserData: state.export }));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ error: vi.fn() }),
}));
const owner = '09966ec0-a417-48e9-a1ac-9b4dfc6bb9cc',
  other = '012beaf1-186d-4e42-b24d-50c52991cbbd';
const request = new Request('http://localhost/api/gdpr-export?userId=' + other);
beforeEach(() => {
  state.session = null;
  state.revoked = false;
  state.recent.mockReset().mockResolvedValue(undefined);
  state.getSession
    .mockReset()
    .mockImplementation(
      async (options: { query?: { disableCookieCache?: boolean } }) =>
        state.revoked && options.query?.disableCookieCache
          ? null
          : state.session
            ? { ...state.session, session: { id: 'active', userId: owner } }
            : null
    );
  state.export
    .mockReset()
    .mockResolvedValue({ user: { id: owner }, chat: { messages: [] } });
});
it('requires a session on both export routes', async () => {
  expect((await ownExport(request)).status).toBe(401);
  expect(
    (await adminExport(request, { params: Promise.resolve({ userId: other }) }))
      .status
  ).toBe(401);
  expect(state.export).not.toHaveBeenCalled();
});
it('exports only the signed-in account and ignores a requested query-string owner', async () => {
  state.session = { user: { id: owner, role: 'user' } };
  const response = await ownExport(request);
  expect(response.status).toBe(200);
  expect(state.export).toHaveBeenCalledWith({}, owner);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-disposition')).toContain(owner);
  expect(await response.json()).toMatchObject({ user: { id: owner } });
});
it('rejects an ordinary user on the staff target-account route', async () => {
  state.session = { user: { id: owner, role: 'user' } };
  expect(
    (await adminExport(request, { params: Promise.resolve({ userId: other }) }))
      .status
  ).toBe(403);
  expect(state.export).not.toHaveBeenCalled();
});
it('lets authorized staff export a validated target account', async () => {
  state.session = { user: { id: owner, role: 'superadmin' } };
  expect(
    (await adminExport(request, { params: Promise.resolve({ userId: other }) }))
      .status
  ).toBe(200);
  expect(state.export).toHaveBeenCalledWith({}, other);
});
it('rejects malformed target IDs before database export', async () => {
  state.session = { user: { id: owner, role: 'superadmin' } };
  expect(
    (
      await adminExport(request, {
        params: Promise.resolve({ userId: 'invalid' }),
      })
    ).status
  ).toBe(400);
  expect(state.export).not.toHaveBeenCalled();
});
it('does not disclose module errors or send a successful partial export', async () => {
  state.session = { user: { id: owner, role: 'user' } };
  state.export.mockRejectedValueOnce(new Error('PRIVATE_STORAGE_SECRET'));
  const response = await ownExport(request);
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('PRIVATE_STORAGE_SECRET');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
});
it('reports a missing account as a redacted 404', async () => {
  state.session = { user: { id: owner, role: 'user' } };
  state.export.mockRejectedValueOnce(
    new TRPCError({ code: 'NOT_FOUND', message: 'PRIVATE_DETAIL' })
  );
  const response = await ownExport(request);
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain('PRIVATE_DETAIL');
});

it('rejects revoked database sessions even when a signed cookie remains cached', async () => {
  state.session = { user: { id: owner, role: 'superadmin' } };
  state.revoked = true;
  expect((await ownExport(request)).status).toBe(401);
  expect(
    (await adminExport(request, { params: Promise.resolve({ userId: other }) }))
      .status
  ).toBe(401);
  expect(state.export).not.toHaveBeenCalled();
});
it('rejects a banned account on both private export routes', async () => {
  state.session = { user: { id: owner, role: 'superadmin', banned: true } };
  expect((await ownExport(request)).status).toBe(401);
  expect(
    (await adminExport(request, { params: Promise.resolve({ userId: other }) }))
      .status
  ).toBe(401);
  expect(state.export).not.toHaveBeenCalled();
});

it('offers a private ZIP only for the actual session owner while keeping JSON as the default', async () => {
  state.session = { user: { id: owner, role: 'user' } };
  const response = await ownExport(
    new Request('http://localhost/api/gdpr-export?format=zip&userId=' + other)
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/zip');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-disposition')).toContain(owner + '.zip');
  expect(state.export).toHaveBeenCalledWith({}, owner);
  expect(state.getSession).toHaveBeenCalledTimes(2);
  expect((await response.arrayBuffer()).byteLength).toBe(
    Number(response.headers.get('content-length'))
  );
});
it('refuses a session revoked during archive preparation and never exposes the completed ZIP', async () => {
  state.getSession
    .mockResolvedValueOnce({
      user: { id: owner, role: 'user' },
      session: { id: 'active', userId: owner },
    })
    .mockResolvedValueOnce(null);
  const response = await ownExport(
    new Request('http://localhost/api/gdpr-export?format=zip')
  );
  expect(response.status).toBe(401);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(await response.text()).not.toContain('PK');
});

it('holds per-account admission until download cleanup without blocking the existing JSON export', async () => {
  state.session = { user: { id: owner, role: 'user' } };
  const zip = () =>
    ownExport(new Request('http://localhost/api/gdpr-export?format=zip'));
  const first = await zip();
  expect(first.status).toBe(200);
  expect((await zip()).status).toBe(429);
  expect((await ownExport(request)).status).toBe(200);
  await first.arrayBuffer();
  const next = await zip();
  expect(next.status).toBe(200);
  await next.arrayBuffer();
});

it('refuses private exports on a stale proof and only redirects a browser to settings for explicit retry', async () => {
  const { RecentSessionRequired } =
    await import('@/core/lib/auth/session-policy');
  state.session = { user: { id: owner, role: 'superadmin' } };
  state.recent.mockRejectedValue(new RecentSessionRequired());
  expect((await ownExport(request)).status).toBe(403);
  expect(
    (await adminExport(request, { params: Promise.resolve({ userId: other }) }))
      .status
  ).toBe(403);
  const challenge = await ownExport(
    new Request(
      'http://localhost/api/gdpr-export?format=zip&returnTo=//evil.invalid',
      { headers: { 'sec-fetch-mode': 'navigate' } }
    )
  );
  expect(challenge.status).toBe(303);
  expect(challenge.headers.get('location')).toBe(
    '/user/security?verify=1&returnTo=%2Faccount%2Fsettings'
  );
  expect(challenge.headers.get('cache-control')).toBe('private, no-store');
  expect(state.export).not.toHaveBeenCalled();
});
it.each(['', '?format=zip'])(
  'rejects same-owner session substitution during preparation %s',
  async (format) => {
    const browser = (id: string) => ({
      user: { id: owner, role: 'user' },
      session: { id, userId: owner },
    });
    state.getSession
      .mockResolvedValueOnce(browser('original'))
      .mockResolvedValueOnce(browser('different'));
    const r = await ownExport(
      new Request('http://localhost/api/gdpr-export' + format)
    );
    expect(r.status).toBe(401);
    expect(r.headers.get('content-disposition')).toBeNull();
    expect(await r.text()).not.toContain(owner);
  }
);
it('refuses a staff export if access was lost during preparation', async () => {
  state.session = { user: { id: owner, role: 'superadmin' } };
  state.export.mockImplementationOnce(async () => {
    state.session = { user: { id: owner, role: 'user' } };
    return { private: other };
  });
  const r = await adminExport(request, {
    params: Promise.resolve({ userId: other }),
  });
  expect(r.status).toBe(401);
  expect(await r.text()).not.toContain(other);
});

function settingsRequest(body: string, format = '', site = 'same-origin') {
  return new Request('http://localhost/api/gdpr-export' + format, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': site,
      'sec-fetch-mode': 'navigate',
    },
    body,
  });
}
it.each(['', '?format=zip'])(
  'binds settings download %s to the displayed login before any exporter runs',
  async (format) => {
    state.session = { user: { id: owner, role: 'user' } };
    const denied = await settingsExport(
      settingsRequest('browserId=previous', format)
    );
    expect(denied.status).toBe(401);
    expect(denied.headers.get('cache-control')).toBe('private, no-store');
    expect(state.export).not.toHaveBeenCalled();
    expect(state.recent).not.toHaveBeenCalled();
    const ok = await settingsExport(
      settingsRequest('browserId=active', format)
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-disposition')).toContain(
      owner + (format ? '.zip' : '.json')
    );
    await ok.arrayBuffer();
    expect(state.export).toHaveBeenCalledWith({}, owner);
  }
);
it('refuses missing, ambiguous, oversized and cross-site settings downloads', async () => {
  for (const r of [
    settingsRequest(''),
    settingsRequest('browserId=active&browserId=other'),
    settingsRequest('browserId=active&userId=' + other),
    settingsRequest('browserId=active', '', 'same-site'),
    settingsRequest('browserId=' + 'a'.repeat(1025)),
    new Request(request.url, { method: 'POST', body: 'browserId=active' }),
  ]) {
    const response = await settingsExport(r);
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  }
  expect(state.getSession).not.toHaveBeenCalled();
  expect(state.export).not.toHaveBeenCalled();
});

it('supports a same-origin form without Fetch Metadata and sends stale proofs back to verification without replay', async () => {
  const { RecentSessionRequired } =
    await import('@/core/lib/auth/session-policy');
  state.session = { user: { id: owner, role: 'user' } };
  state.recent.mockRejectedValue(new RecentSessionRequired());
  const form = settingsRequest('browserId=active', '?format=zip');
  form.headers.delete('sec-fetch-site');
  form.headers.set('origin', 'https://site.example');
  form.headers.set('host', 'other.example');
  expect((await settingsExport(form.clone())).status).toBe(403);
  form.headers.set('host', 'site.example');
  const response = await settingsExport(form);
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(
    '/user/security?verify=1&returnTo=%2Faccount%2Fsettings'
  );
  expect(state.export).not.toHaveBeenCalled();
});
