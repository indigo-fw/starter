// @vitest-environment node
import { legacyUuid, uuidV5 } from '../legacy-uuid';
import { describe, expect, it } from 'vitest';

import {
  legacyUuid as coreLegacyUuid,
  uuidV5 as coreUuidV5,
} from '@/core/lib/identity/legacy-uuid';

const DNS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

describe('UUIDv5 legacy identity', () => {
  it('matches the standard DNS namespace vector', () => {
    expect(uuidV5(DNS, 'www.widgets.com')).toBe(
      '21f7f8de-8051-5b89-8680-0195ef798b6a'
    );
  });
  it('uses the frozen canonical name, independent of namespace case', () => {
    const result = legacyUuid(DNS, 'alpha', 'conversation', '123');
    expect(result).toBe(uuidV5(DNS, 'v1:alpha:conversation:123'));
    expect(result).toBe(
      legacyUuid(DNS.toUpperCase(), 'alpha', 'conversation', '123')
    );
  });
  it('separates source, entity and adjacent BIGINTs', () => {
    expect(
      new Set([
        legacyUuid(DNS, 'alpha', 'user', '123'),
        legacyUuid(DNS, 'partner', 'user', '123'),
        legacyUuid(DNS, 'alpha', 'conversation', '123'),
        legacyUuid(DNS, 'alpha', 'user', '9007199254740992'),
        legacyUuid(DNS, 'alpha', 'user', '9007199254740993'),
      ]).size
    ).toBe(5);
  });
  it('supports the unsigned BIGINT maximum exactly', () => {
    expect(legacyUuid(DNS, 'source', 'entity', '18446744073709551615')).toMatch(
      /^[a-f0-9-]{14}5[a-f0-9-]{21}$/
    );
  });
  it.each([
    '',
    '01',
    '-1',
    '+1',
    ' 1',
    '1 ',
    '1.0',
    '1e2',
    '18446744073709551616',
    '999999999999999999999',
  ])('rejects ambiguous or overflowing ID %j', (id) => {
    expect(() => legacyUuid(DNS, 'source', 'entity', id)).toThrow(TypeError);
  });
  it.each(['Source', 'a:b', '', 'a/b', 'a'.repeat(65)])(
    'rejects ambiguous labels %j',
    (label) => {
      expect(() => legacyUuid(DNS, label, 'entity', '1')).toThrow(TypeError);
      expect(() => legacyUuid(DNS, 'source', label, '1')).toThrow(TypeError);
    }
  );
  it('rejects invalid namespace and unbounded name', () => {
    expect(() => uuidV5('not-uuid', 'name')).toThrow(TypeError);
    expect(() => uuidV5(DNS, '')).toThrow(TypeError);
    expect(() => uuidV5(DNS, 'a'.repeat(4097))).toThrow(TypeError);
  });
});

it('retains the exact compatibility exports after moving identity into free core', () => {
  expect(legacyUuid).toBe(coreLegacyUuid);
  expect(uuidV5).toBe(coreUuidV5);
});
