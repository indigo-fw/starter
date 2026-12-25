import type { AuthenticatedPostgresArchive } from '../../migration/authenticated-postgres-archive';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/** Disposable native test input only. Never accepts source/customer databases or emits plaintext files. */
export function encryptedPostgresArchiveFixture(
  databaseUrl: string,
  directory: string,
  tables: string[]
): AuthenticatedPostgresArchive {
  const url = new URL(databaseUrl),
    bin = process.env.POSTGRES_TEST_BIN;
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname) ||
    !bin ||
    !isAbsolute(bin)
  )
    throw new Error(
      'Explicit native binaries and a disposable local database required'
    );
  const exe = (name: string) =>
    join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
  const raw = spawnSync(
    exe('pg_dump'),
    ['--format=custom', '--compress=0', '--no-owner', '--no-acl'],
    {
      windowsHide: true,
      env: {
        NODE_ENV: 'test',
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        PGHOST: url.hostname,
        PGPORT: url.port,
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGDATABASE: url.pathname.slice(1),
        PGOPTIONS: '-c TimeZone=UTC',
      },
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  if (raw.status !== 0 || raw.stderr.length)
    throw new Error('Synthetic archive creation failed');
  const key = randomBytes(32),
    iv = randomBytes(12),
    aad = 'synthetic-postgres-archive-v1',
    cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([cipher.update(raw.stdout), cipher.final()]),
    archive = join(directory, 'archive.aesgcm'),
    keyFile = join(directory, 'separate.key'),
    decoder = exe('pg_restore'),
    sha = (bytes: Uint8Array) =>
      createHash('sha256').update(bytes).digest('hex');
  mkdirSync(directory, { recursive: false });
  try {
    writeFileSync(archive, encrypted, { flag: 'wx', mode: 0o600 });
    writeFileSync(keyFile, key, { flag: 'wx', mode: 0o600 });
  } finally {
    key.fill(0);
  }
  return {
    archive,
    keyFile,
    decoder,
    ciphertextSha256: sha(encrypted),
    ciphertextBytes: encrypted.length,
    plaintextSha256: sha(raw.stdout),
    plaintextBytes: raw.stdout.length,
    decoderSha256: sha(readFileSync(decoder)),
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    aad,
    tables,
  };
}
