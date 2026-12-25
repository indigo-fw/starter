// @vitest-environment node
import {
  restoreFilePath,
  verifyLocalRestoreBundle,
} from '../indigo/local-postgres-restore';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'indigo-synthetic-backup-'));
  roots.push(root);
  mkdirSync(join(root, 'files'));
  const dump = Buffer.from('synthetic custom-format placeholder'),
    schema = Buffer.from('synthetic schema'),
    blob = Buffer.from('synthetic private bytes');
  writeFileSync(join(root, 'database.dump'), dump);
  writeFileSync(join(root, 'schema.sql'), schema);
  writeFileSync(join(root, 'files', 'media.bin'), blob);
  const manifest = {
    formatVersion: 1,
    kind: 'synthetic-local-postgres-backup',
    fixtureId: 'unit-fixture',
    dump: { path: 'database.dump', bytes: dump.length, sha256: sha(dump) },
    schemaSha256: sha(schema),
    files: [{ path: 'media.bin', bytes: blob.length, sha256: sha(blob) }],
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  writeFileSync(join(root, 'manifest.json'), bytes);
  return { root, expected: sha(bytes) };
}
describe('portable backup paths', () => {
  it('resolves a relative object key within its root', () => {
    expect(restoreFilePath(resolve('synthetic-backup'), 'media/item.bin')).toBe(
      resolve('synthetic-backup', 'media', 'item.bin')
    );
  });
  it.each([
    '../outside',
    '/outside',
    'a/../b',
    'a\\b',
    'C:/outside',
    'file:stream',
    'a//b',
    'CON',
    'nul.txt',
    'dir/end.',
    'dir/end ',
    'a\0b',
  ])('refuses escaping or aliased key %s', (path) => {
    expect(() => restoreFilePath(resolve('synthetic-backup'), path)).toThrow();
  });
});
describe('trusted backup identity', () => {
  it('validates the exact manifest and full private-file set', () => {
    const f = fixture();
    expect(verifyLocalRestoreBundle(f.root, f.expected).files).toHaveLength(1);
  });
  it('refuses changed database bytes', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'database.dump'), 'different database');
    expect(() => verifyLocalRestoreBundle(f.root, f.expected)).toThrow();
  });
  it('refuses changed private bytes', () => {
    const f = fixture();
    writeFileSync(
      join(f.root, 'files', 'media.bin'),
      'different private bytes'
    );
    expect(() => verifyLocalRestoreBundle(f.root, f.expected)).toThrow();
  });
  it('refuses an extra private file', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'files', 'extra.bin'), 'extra');
    expect(() => verifyLocalRestoreBundle(f.root, f.expected)).toThrow();
  });
  it('refuses a changed schema capture', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'schema.sql'), 'different schema');
    expect(() => verifyLocalRestoreBundle(f.root, f.expected)).toThrow();
  });
  it('refuses a forged co-located manifest even when its new database hash matches', () => {
    const f = fixture(),
      dump = Buffer.from('forged database'),
      manifest = JSON.parse(
        readFileSync(join(f.root, 'manifest.json'), 'utf8')
      ) as { dump: { bytes: number; sha256: string } };
    writeFileSync(join(f.root, 'database.dump'), dump);
    manifest.dump = { bytes: dump.length, sha256: sha(dump) };
    writeFileSync(join(f.root, 'manifest.json'), JSON.stringify(manifest));
    expect(() => verifyLocalRestoreBundle(f.root, f.expected)).toThrow(
      'Backup manifest identity changed'
    );
  });
});
