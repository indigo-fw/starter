import { createPostgresClient } from '../infra/postgres';
import {
  type AuthenticatedPostgresArchive,
  readAuthenticatedPostgresArchive,
} from '../migration/authenticated-postgres-archive';
import {
  PostgresCopyGroups,
  PostgresCopySelection,
} from '../migration/postgres-copy';
import { encryptedPostgresArchiveFixture } from './fixtures/postgres-archive';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

let client: ReturnType<typeof createPostgresClient>,
  input: AuthenticatedPostgresArchive;
const scratch = resolve('.agent-tmp', 'native-archive-' + randomUUID()),
  tables = ['public.archive_fixture'];
const parser = () =>
  new PostgresCopySelection(
    {
      tables,
      maximumSqlBytes: 1024 * 1024,
      maximumRowBytes: 65536,
      maximumRowsPerTable: 100,
      maximumSelectedRows: 10,
      maximumSelectedBytes: 65536,
    },
    (_table, row) => row.id === '9223372036854775807'
  );
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(url.href, { max: 1, onnotice: () => {} });
  mkdirSync(resolve('.agent-tmp'), { recursive: true });
  if (realpathSync(resolve('.agent-tmp')) !== resolve('.agent-tmp'))
    throw new Error('Canonical synthetic root required');
  mkdirSync(scratch, { recursive: false });
  await client.unsafe(
    'CREATE TABLE archive_fixture(id bigint PRIMARY KEY,payload text NOT NULL)'
  );
  await client.unsafe(
    'CREATE TABLE z_archive_tail(id integer PRIMARY KEY,payload text NOT NULL)'
  );
  await client.unsafe(
    'INSERT INTO archive_fixture(id,payload) VALUES($1,$2),($3,$4)',
    [
      '1',
      'synthetic skipped',
      '9223372036854775807',
      'Synthetic Žofia🙂\tnewline\n\\N',
    ]
  );
  await client.unsafe(
    "INSERT INTO z_archive_tail VALUES(1,repeat('synthetic-tail',600000))"
  );
  input = encryptedPostgresArchiveFixture(
    url.href,
    join(scratch, 'backup'),
    tables
  );
});
afterAll(async () => {
  try {
    await client?.end({ timeout: 5 });
  } finally {
    if (existsSync(scratch)) {
      if (
        !scratch.startsWith(resolve('.agent-tmp') + sep) ||
        realpathSync(scratch) !== scratch
      )
        throw new Error('Unsafe synthetic archive cleanup');
      rmSync(scratch, { recursive: true });
    }
  }
});
it('authenticates the entire native archive while selecting lossless immutable rows without a plaintext file', async () => {
  const value = await readAuthenticatedPostgresArchive(input, parser());
  expect(value).toMatchObject({
    authenticatedDecoded: true,
    plaintextBytes: input.plaintextBytes,
  });
  expect(value.data.tables['public.archive_fixture']).toEqual([
    { id: '9223372036854775807', payload: 'Synthetic Žofia🙂\tnewline\n\\N' },
  ]);
  expect(value.data.counts).toEqual({ 'public.archive_fixture': 2 });
  expect(readdirSync(join(scratch, 'backup')).sort()).toEqual([
    'archive.aesgcm',
    'separate.key',
  ]);
});

const grouped = (maximumSelectedRows = 10) =>
  new PostgresCopyGroups(
    {
      tables,
      maximumSqlBytes: 1024 * 1024,
      maximumRowBytes: 65536,
      maximumRowsPerTable: 100,
      maximumSelectedRows,
      maximumSelectedBytes: 65536,
    },
    ['first', 'second'],
    (_table, row) => (row.id === '1' ? ['first'] : ['first', 'second'])
  );

it('authenticates once for multiple complete selections without persisting decoded rows', async () => {
  const selection = grouped();
  const finish = vi.spyOn(selection, 'finish');
  const value = await readAuthenticatedPostgresArchive(input, selection);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(value.authenticatedDecoded).toBe(true);
  expect(value.plaintextBytes).toBe(input.plaintextBytes);
  expect(value.data.selectedRows).toBe(3);
  expect(value.data.counts['public.archive_fixture']).toBe(2);
  expect(
    value.data.groups.first?.tables['public.archive_fixture']
  ).toHaveLength(2);
  expect(value.data.groups.second?.tables['public.archive_fixture']).toEqual([
    { id: '9223372036854775807', payload: 'Synthetic Žofia🙂\tnewline\n\\N' },
  ]);
  expect(readdirSync(join(scratch, 'backup')).sort()).toEqual([
    'archive.aesgcm',
    'separate.key',
  ]);
});

it('rechecks authenticated file bytes without running the parser again and ignores caller reference mutation', async () => {
  const selected = parser();
  const finish = vi.spyOn(selected, 'finish');
  const mutable = { ...input };
  const value = await readAuthenticatedPostgresArchive(mutable, selected);
  mutable.archive = join(scratch, 'not-the-authenticated-archive');
  mutable.keyFile = join(scratch, 'not-the-authenticated-key');
  mutable.decoderSha256 = 'f'.repeat(64);
  await value.verifyUnchanged();
  expect(finish).toHaveBeenCalledTimes(1);
  expect(Object.isFrozen(value)).toBe(true);
});

it.each(['archive', 'keyFile'] as const)(
  'refuses same-length changed %s bytes during cached evidence continuity checks',
  async (field) => {
    const value = await readAuthenticatedPostgresArchive(input, parser());
    const original = readFileSync(input[field]);
    const changed = Buffer.from(original);
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    try {
      writeFileSync(input[field], changed);
      await expect(value.verifyUnchanged()).rejects.toThrow('decoding refused');
    } finally {
      writeFileSync(input[field], original);
    }
    await expect(value.verifyUnchanged()).resolves.toBeUndefined();
  }
);

it('withholds all groups when the authenticated tail is corrupt', async () => {
  const original = readFileSync(input.archive),
    changed = Buffer.from(original);
  changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
  const selection = grouped(),
    finish = vi.spyOn(selection, 'finish');
  try {
    writeFileSync(input.archive, changed);
    await expect(
      readAuthenticatedPostgresArchive(
        {
          ...input,
          ciphertextSha256: createHash('sha256').update(changed).digest('hex'),
        },
        selection
      )
    ).rejects.toThrow('decoding refused');
    expect(finish).not.toHaveBeenCalled();
  } finally {
    writeFileSync(input.archive, original);
  }
});

it('refuses a combined group budget overflow and closes the decoder', async () => {
  await expect(
    readAuthenticatedPostgresArchive(input, grouped(1))
  ).rejects.toThrow('decoding refused');
  await expect(
    readAuthenticatedPostgresArchive(input, grouped())
  ).resolves.toMatchObject({ authenticatedDecoded: true });
});
it.each([
  'key',
  'tail',
  'plain-hash',
  'cipher-hash',
  'decoder-hash',
  'size',
  'tag',
  'aad',
] as const)(
  'refuses %s changes before returning selected plaintext',
  async (kind) => {
    const changed = { ...input },
      file = kind === 'key' ? input.keyFile : input.archive,
      original = readFileSync(file),
      selection = parser(),
      finish = vi.spyOn(selection, 'finish');
    try {
      if (kind === 'key') {
        const bytes = Buffer.from(original);
        bytes[0] = (bytes[0] ?? 0) ^ 1;
        writeFileSync(file, bytes);
      }
      if (kind === 'tail') {
        const bytes = Buffer.from(original);
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
        writeFileSync(file, bytes);
        changed.ciphertextSha256 = createHash('sha256')
          .update(bytes)
          .digest('hex');
      }
      if (kind === 'plain-hash') changed.plaintextSha256 = 'a'.repeat(64);
      if (kind === 'cipher-hash') changed.ciphertextSha256 = 'a'.repeat(64);
      if (kind === 'decoder-hash') changed.decoderSha256 = 'a'.repeat(64);
      if (kind === 'size') changed.plaintextBytes++;
      if (kind === 'tag') changed.tag = '0'.repeat(32);
      if (kind === 'aad') changed.aad = 'synthetic wrong AAD';
      await expect(
        readAuthenticatedPostgresArchive(changed, selection)
      ).rejects.toThrow('decoding refused');
      expect(finish).not.toHaveBeenCalled();
    } finally {
      if (kind === 'key' || kind === 'tail') writeFileSync(file, original);
    }
  }
);
it('refuses an unfulfilled parser contract and closes the native decoder on failure', async () => {
  const selection = new PostgresCopySelection(
    {
      tables: ['public.missing'],
      maximumSqlBytes: 1024 * 1024,
      maximumRowBytes: 65536,
      maximumRowsPerTable: 100,
      maximumSelectedRows: 10,
      maximumSelectedBytes: 65536,
    },
    () => true
  );
  await expect(
    readAuthenticatedPostgresArchive(input, selection)
  ).rejects.toThrow('decoding refused');
});
it('cancels and reaps a native decode that exceeds the reviewed deadline', async () => {
  await expect(
    readAuthenticatedPostgresArchive({ ...input, maximumDecodeMs: 1 }, parser())
  ).rejects.toThrow('decoding refused');
  expect(
    (
      await client.unsafe('SELECT count(*)::integer total FROM archive_fixture')
    )[0]?.total
  ).toBe(2);
});
