// @vitest-environment node
import { createPostgresClient, utcPostgresUrl } from '../infra/postgres';
import postgres from 'postgres';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  client: {
    synthetic: true,
    options: {
      parsers: {} as Record<number, (value: string) => unknown>,
      serializers: {} as Record<number, (value: unknown) => unknown>,
    },
  },
}));
vi.mock('postgres', () => ({ default: vi.fn(() => state.client) }));
beforeEach(() => {
  vi.clearAllMocks();
  state.client.options.parsers = {};
  state.client.options.serializers = {};
});
it('pins startup UTC and preserves pool/schema/transport options without mutating the caller', () => {
  const connection = Object.freeze({
    timezone: 'Europe/Budapest',
    TimeZone: 'Pacific/Honolulu',
    search_path: 'synthetic,public',
    application_name: 'synthetic-utc',
  });
  const options = Object.freeze({
    max: 2,
    connect_timeout: 3,
    prepare: false,
    connection,
  });
  const url =
    'postgres://synthetic:synthetic@localhost/indigo_test_utc?timezone=Europe%2FBudapest&TIMEZONE=Pacific%2FHonolulu&sslmode=require';
  expect(createPostgresClient(url, options)).toBe(state.client);
  expect(postgres).toHaveBeenCalledExactlyOnceWith(
    'postgres://synthetic:synthetic@localhost/indigo_test_utc?sslmode=require&TimeZone=UTC',
    {
      max: 2,
      connect_timeout: 3,
      prepare: false,
      connection: {
        search_path: 'synthetic,public',
        application_name: 'synthetic-utc',
        TimeZone: 'UTC',
      },
    }
  );
  expect(state.client.options.parsers[1114]?.('2026-10-22 06:34:00')).toEqual(
    new Date('2026-10-22T06:34:00Z')
  );
  expect(
    state.client.options.serializers[1114]?.('2026-10-22 06:34:00.123456')
  ).toBe('2026-10-22 06:34:00.123456');
  expect(connection.timezone).toBe('Europe/Budapest');
  expect(connection.TimeZone).toBe('Pacific/Honolulu');
});
it.each([
  'postgres://user:p%40ss@host1:5432,host2:5433/db',
  'postgres://user@localhost/db',
  'postgres://user@localhost/db?application_name=hello+world#fragment',
])('preserves supported URI syntax: %s', (url) => {
  const result = utcPostgresUrl(url);
  expect(result.split('?')[0]).toBe(url.split('?')[0]);
  expect(result).toContain('TimeZone=UTC');
  if (url.includes('#fragment')) expect(result).toMatch(/#fragment$/);
});
it('leaves unrelated connection settings and encoded credentials intact', () => {
  const uri =
    'postgres://user:p%3F%23%40@host/db?options=-c%20search_path%3Dsynthetic%2Cpublic&application_name=a%26b';
  const result = utcPostgresUrl(uri),
    query = new URLSearchParams(result.slice(result.indexOf('?') + 1));
  expect(result).toContain('p%3F%23%40@');
  expect(query.get('options')).toBe('-c search_path=synthetic,public');
  expect(query.get('application_name')).toBe('a&b');
});
it('fails missing configuration instead of falling back to a different database', () => {
  expect(() => createPostgresClient('')).toThrow(
    'Database configuration is required'
  );
  expect(() => createPostgresClient(undefined)).toThrow(
    'Database configuration is required'
  );
  expect(postgres).not.toHaveBeenCalled();
});

it('preserves explicit timestamp codecs and the caller custom-type options', () => {
  const parse = (value: string) => value;
  const serialize = (value: unknown) => String(value);
  state.client.options.parsers[1114] = parse;
  state.client.options.serializers[1114] = serialize;
  const types = { precise: { to: 1114, from: [1114], parse, serialize } };
  createPostgresClient('postgres://localhost/indigo_test_utc', { types });
  expect(state.client.options.parsers[1114]).toBe(parse);
  expect(state.client.options.serializers[1114]).toBe(serialize);
  expect(postgres).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ types })
  );
});
