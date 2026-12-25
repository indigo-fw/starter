import { brevoContacts, emailOctopusContacts } from '../contacts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const request = vi.fn<typeof fetch>();
const calls = () =>
  request.mock.calls.map(
    ([url, init]) => `${init?.method} ${String(url).replace(/^.*\/v3/, '')}`
  );
const member = {
  email: 'member@example.test',
  attributes: { LANGUAGE: 'en' },
  tags: ['registration'],
};
beforeEach(() => {
  vi.stubGlobal('fetch', request);
  request.mockImplementation(async () =>
    Response.json({ attributes: [{ name: 'LANGUAGE' }] })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
const brevo = () =>
  brevoContacts({ apiKey: 'synthetic', listId: 7 }, { LANGUAGE: 'text' });

it('puts only a joining member on the Brevo list', async () => {
  const list = brevo();
  await list.save({ ...member, list: 'join' });
  await list.save({ ...member, list: 'keep' });
  await list.save({ ...member, list: 'leave' });
  const path = '/contacts/member%40example.test';
  expect(calls()).toEqual([
    'GET /contacts/attributes',
    'POST /contacts',
    `PUT ${path}`,
    `PUT ${path}`,
    'POST /contacts/lists/7/contacts/remove',
  ]);
  const [, , keep] = request.mock.calls;
  expect(String(keep?.[1]?.body)).not.toContain('listIds');
});

it('creates a missing attribute once and joins even when that fails', async () => {
  request.mockImplementationOnce(async () => new Response('', { status: 500 }));
  await expect(brevo().save({ ...member, list: 'join' })).rejects.toThrow(
    'HTTP 500'
  );
  expect(calls()).toEqual(['GET /contacts/attributes', 'POST /contacts']);
});

it('forgets a contact and accepts that it is gone already', async () => {
  request.mockImplementation(async () => new Response('', { status: 404 }));
  await brevo().forget(member.email);
  const octopus = emailOctopusContacts({ apiKey: 'synthetic', listId: 'l' });
  await octopus.forget(' Member@Example.test ');
  expect(String(request.mock.calls[1]?.[0])).toBe(
    'https://api.emailoctopus.com/lists/l/contacts/2073cf7886684faaf76ab030218de3a7'
  );
});

it('never repeats the address in an error', async () => {
  request.mockImplementation(
    async () => new Response(member.email, { status: 400 })
  );
  const octopus = emailOctopusContacts({ apiKey: 'synthetic', listId: 'l' });
  const failure = await octopus
    .save({ ...member, list: 'join' })
    .catch((error: Error) => error.message);
  expect(failure).toBe('EmailOctopus refused the request: HTTP 400');
});

it('moves a contact to a new address without adding anybody', async () => {
  const octopus = emailOctopusContacts({ apiKey: 'synthetic', listId: 'l' });
  const answer = (status: number, body = '') =>
    request.mockImplementationOnce(async () => new Response(body, { status }));
  const moves = async () => {
    await brevo().move(member.email, 'new@example.test');
    await octopus.move(member.email, 'new@example.test');
    const sent = request.mock.calls.map(([, init]) => [
      init?.method,
      init?.body ? JSON.parse(String(init.body)) : null,
    ]);
    request.mockClear();
    return sent;
  };
  const brevoBody = { attributes: { EMAIL: 'new@example.test' } };
  const octopusBody = { email_address: 'new@example.test' };
  const both = [
    ['PUT', brevoBody],
    ['PUT', octopusBody],
  ];
  answer(200);
  answer(200);
  expect(await moves()).toEqual(both);
  // Neither service knew the person.
  answer(404);
  answer(404);
  expect(await moves()).toEqual(both);
  // The new address was a contact already, so only the old one goes away.
  answer(400, '{"code":"duplicate_parameter"}');
  answer(200);
  answer(409);
  answer(200);
  expect(await moves()).toEqual([
    ['PUT', brevoBody],
    ['DELETE', null],
    ['PUT', octopusBody],
    ['DELETE', null],
  ]);
  answer(400, '{"code":"invalid_parameter"}');
  await expect(brevo().move(member.email, 'new@example.test')).rejects.toThrow(
    'HTTP 400'
  );
});
