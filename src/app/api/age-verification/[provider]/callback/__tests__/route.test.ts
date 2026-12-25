import { GET } from '../route';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('@/core/lib/access/age-verification', () => ({
  handleAgeVerificationCallback: state.handle,
  ageVerificationConfig: () => ({ resultPath: '/age-verification' }),
}));
vi.mock('@/lib/app-url-runtime', () => ({
  getServerAppUrl: () => 'https://app.example.test',
}));

function call(provider: string, query = 'sessionId=abc') {
  return GET(
    new Request(
      'https://app.example.test/api/age-verification/' +
        provider +
        '/callback?' +
        query
    ),
    { params: Promise.resolve({ provider }) }
  );
}
beforeEach(() => state.handle.mockReset());

it('redirects to the result page with the handler outcome and passes only the query', async () => {
  state.handle.mockResolvedValue('success');
  const response = await call('yoti');
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(
    'https://app.example.test/age-verification?status=success'
  );
  const [provider, params] = state.handle.mock.calls[0] ?? [];
  expect(provider).toBe('yoti');
  expect((params as URLSearchParams).get('sessionId')).toBe('abc');
});

it('sends a throttled callback back to the status page without an outcome', async () => {
  state.handle.mockResolvedValue('throttled');
  const response = await call('yoti');
  expect(response.headers.get('location')).toBe(
    'https://app.example.test/age-verification'
  );
});

it('rejects a malformed provider id without calling the handler', async () => {
  const response = await call('Bad Provider!');
  expect(state.handle).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toBe(
    'https://app.example.test/age-verification?status=error'
  );
});
