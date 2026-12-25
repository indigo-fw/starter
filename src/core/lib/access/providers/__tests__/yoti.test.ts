import { createYotiProvider, interpretYotiResult } from '../yoti';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
const yotiProvider = createYotiProvider({
  level: 4,
  thresholds: { estimation: 25, document: 18, digitalId: 19 },
});
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('YOTI_API_TOKEN', 'synthetic-token');
  vi.stubEnv('YOTI_SDK_ID', 'synthetic-sdk');
  vi.stubEnv('MOCK_YOTI', '');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
const input = {
  userId: '0b6b3c6e-1d5e-4f43-9d0e-8f8d6d3f2a11',
  attemptId: '5b1e5c0e-2f4a-4c55-8a8e-0c5d2b7f9a10',
  callbackUrl: 'https://app.example.test/api/age-verification/yoti/callback',
};

it('creates a session with the configured thresholds and our callback, never following redirects', async () => {
  fetchMock.mockResolvedValue(
    json({
      session_id: 'yoti-session',
      session_url: 'https://age.yoti.com/s/1',
    })
  );
  const session = await yotiProvider.createSession(input);
  expect(session).toMatchObject({
    sessionId: 'yoti-session',
    sessionUrl: 'https://age.yoti.com/s/1',
  });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://age.yoti.com/api/v1/sessions');
  expect(init.redirect).toBe('error');
  expect(init.headers).toMatchObject({
    Authorization: 'Bearer synthetic-token',
    'Yoti-SDK-Id': 'synthetic-sdk',
  });
  const body = JSON.parse(String(init.body));
  expect(body).toMatchObject({
    type: 'OVER',
    reference_id: input.userId,
    callback: { url: input.callbackUrl, auto: true },
    age_estimation: { threshold: 25 },
    doc_scan: { threshold: 18 },
    digital_id: { threshold: 19, age_estimation_threshold: 25 },
  });
});

it('refuses to call Yoti without credentials and reports provider errors without the body', async () => {
  vi.stubEnv('YOTI_API_TOKEN', '');
  await expect(yotiProvider.createSession(input)).rejects.toMatchObject({
    code: 'BAD_GATEWAY',
  });
  expect(fetchMock).not.toHaveBeenCalled();
  vi.stubEnv('YOTI_API_TOKEN', 'synthetic-token');
  fetchMock.mockResolvedValue(new Response('secret detail', { status: 500 }));
  const error = await yotiProvider
    .createSession(input)
    .catch((e: unknown) => e);
  expect(error).toMatchObject({ code: 'BAD_GATEWAY' });
  expect(String((error as Error).message)).not.toContain('secret detail');
});

it('rejects an oversized response body', async () => {
  fetchMock.mockResolvedValue(
    new Response('x'.repeat(300 * 1024), { status: 200 })
  );
  await expect(yotiProvider.getResult('yoti-session')).rejects.toMatchObject({
    code: 'BAD_GATEWAY',
  });
});

it('falls back to the session endpoint and reads a gone session as expired', async () => {
  fetchMock
    .mockResolvedValueOnce(new Response('', { status: 404 }))
    .mockResolvedValueOnce(new Response('', { status: 410 }));
  expect(await yotiProvider.getResult('a/b')).toEqual({
    status: 'expired',
    method: null,
  });
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    'https://age.yoti.com/api/v1/sessions/a%2Fb/result'
  );
  expect(fetchMock.mock.calls[1]?.[0]).toBe(
    'https://age.yoti.com/api/v1/sessions/a%2Fb'
  );
});

it.each([
  [
    {
      state: 'COMPLETED',
      checks: [
        {
          type: 'AGE_ESTIMATION',
          report: { recommendation: { value: 'APPROVE' } },
        },
      ],
    },
    'complete',
    'AGE_ESTIMATION',
  ],
  [{ status: 'COMPLETE', method: 'DIGITAL_ID' }, 'complete', 'DIGITAL_ID'],
  [
    {
      state: 'COMPLETED',
      checks: [
        { type: 'DOC_SCAN', report: { recommendation: { value: 'REJECT' } } },
      ],
    },
    'fail',
    null,
  ],
  [{ state: 'ONGOING' }, 'in_progress', null],
  [{ state: 'CREATED' }, 'pending', null],
  [{ state: 'EXPIRED' }, 'expired', null],
  [{ state: 'FAILED' }, 'fail', null],
  [
    {
      state: 'ONGOING',
      checks: [
        {
          type: 'AGE_ESTIMATION',
          report: { recommendation: { value: 'APPROVE' } },
        },
      ],
    },
    'complete',
    'AGE_ESTIMATION',
  ],
] as const)(
  'interprets a Yoti result as one decision (%#)',
  (data, status, method) => {
    expect(interpretYotiResult(data)).toEqual({ status, method });
  }
);

it('builds a resume link without leaking the API token', () => {
  const url = yotiProvider.resumeUrl('yoti-session');
  expect(url).toBe(
    'https://age.yoti.com/?sessionId=yoti-session&sdkId=synthetic-sdk'.replace(
      '/?',
      '?'
    )
  );
  expect(url).not.toContain('synthetic-token');
});

function mockInstallation(address: string) {
  vi.stubEnv('MOCK_YOTI', 'true');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('YOTI_API_TOKEN', '');
  vi.stubEnv('YOTI_SDK_ID', '');
  vi.stubEnv('BETTER_AUTH_URL', address);
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
}
async function refused() {
  for (const run of [
    () => yotiProvider.createSession(input),
    () => yotiProvider.getResult('mock-yoti-x'),
  ])
    await expect(run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(fetchMock).not.toHaveBeenCalled();
}
it.each(['http://localhost:3030', 'https://staging.shop.example'])(
  'serves synthetic sessions in a production build on %s',
  async (address) => {
    mockInstallation(address);
    const session = await yotiProvider.createSession(input);
    expect(session.sessionId).toBe('mock-yoti-' + input.attemptId);
    expect(await yotiProvider.getResult(session.sessionId)).toEqual({
      status: 'complete',
      method: 'AGE_ESTIMATION',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  }
);

it.each(['https://shop.example', '', 'not an address'])(
  'refuses synthetic sessions when the address is %s',
  async (address) => {
    mockInstallation(address);
    await refused();
  }
);

it('refuses synthetic sessions beside real credentials', async () => {
  mockInstallation('https://staging.shop.example');
  vi.stubEnv('YOTI_API_TOKEN', 'synthetic-token');
  vi.stubEnv('YOTI_SDK_ID', 'synthetic-sdk');
  await refused();
});

it('takes the granted level from the deployment and refuses unusable options', () => {
  const thresholds = { estimation: 21, document: 18, digitalId: 18 };
  expect(createYotiProvider({ level: 2, thresholds }).level).toBe(2);
  expect(() => createYotiProvider({ level: 0, thresholds })).toThrow();
  expect(() =>
    createYotiProvider({ level: 4, thresholds: { ...thresholds, document: 0 } })
  ).toThrow();
  expect(() =>
    createYotiProvider({
      level: 4,
      thresholds: { ...thresholds, estimation: Number.NaN },
    })
  ).toThrow();
});
