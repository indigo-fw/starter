import { POST } from '../route';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  form: vi.fn(),
  values: vi.fn(),
  email: vi.fn(),
  limit: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    query: { cmsForms: { findFirst: mocks.form } },
    insert: () => ({ values: mocks.values }),
  },
}));
vi.mock('@/server/db/schema', () => ({
  cmsForms: { id: 'id' },
  cmsFormSubmissions: {},
}));
vi.mock('@/core/lib/email', () => ({ enqueueEmail: mocks.email }));
vi.mock('@/core/lib/infra/redis', () => ({ getRequestRedis: () => null }));
vi.mock('@/core/lib/infra/rate-limit', () => ({
  checkRateLimit: mocks.limit,
}));

const FORM = '9c92ec62-a25a-4fff-88c8-72493eba4afa';
const send = (body: string, id = FORM) =>
  POST(
    new Request('http://localhost/api/forms/' + id + '/submit', {
      method: 'POST',
      body,
    }),
    { params: Promise.resolve({ id }) }
  );

describe('form submission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.form.mockResolvedValue({
      id: FORM,
      name: 'Contact',
      active: true,
      honeypotField: 'website',
      recipientEmail: 'staff@example.invalid',
      successMessage: 'Thank you!',
      fields: [
        { id: 'name', label: 'Name', type: 'text', required: true },
        { id: 'agree', label: 'Agree', type: 'checkbox' },
      ],
    });
  });

  it('keeps and mails only the declared fields', async () => {
    const response = await send(
      JSON.stringify({ name: '<b>Ann</b>', agree: true, extra: 'x' })
    );
    expect(response.status).toBe(200);
    expect(mocks.values).toHaveBeenCalledWith(
      expect.objectContaining({ data: { name: '<b>Ann</b>', agree: true } })
    );
    const { html } = mocks.email.mock.calls[0]![0] as { html: string };
    expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
    expect(html).not.toContain('extra');
  });

  it('refuses a body larger than a form can need', async () => {
    const response = await send(JSON.stringify({ name: 'x'.repeat(70_000) }));
    expect(response.status).toBe(413);
    expect(mocks.values).not.toHaveBeenCalled();
  });

  it.each([
    ['a long answer', { name: 'x'.repeat(5001) }],
    ['a nested answer', { name: { deep: 1 } }],
    ['a missing answer', { agree: true }],
    ['an inherited name', JSON.parse('{"__proto__":{"name":"Ann"}}')],
  ])('refuses %s', async (_name, body) => {
    expect((await send(JSON.stringify(body))).status).toBe(400);
    expect(mocks.values).not.toHaveBeenCalled();
  });

  it.each(['null', '[]', '"text"', '{'])(
    'refuses the body %s',
    async (body) => {
      expect((await send(body)).status).toBe(400);
    }
  );

  it('answers a bot as usual and keeps nothing', async () => {
    const response = await send(
      JSON.stringify({ name: 'Bot', website: 'http://x' })
    );
    expect(response.status).toBe(200);
    expect(mocks.values).not.toHaveBeenCalled();
    expect(mocks.email).not.toHaveBeenCalled();
  });

  it('answers 404 for an address that is no form id', async () => {
    expect((await send('{}', 'nothing')).status).toBe(404);
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.form).not.toHaveBeenCalled();
  });

  it('stops too many submissions', async () => {
    mocks.limit.mockResolvedValue({ allowed: false });
    expect((await send(JSON.stringify({ name: 'Ann' }))).status).toBe(429);
    expect(mocks.values).not.toHaveBeenCalled();
  });
});
