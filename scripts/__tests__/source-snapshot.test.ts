// @vitest-environment node
import {
  type SourceSnapshot,
  assertSnapshotPath,
  materializeSnapshot,
  planSnapshot,
  readPinnedSnapshot,
} from '../indigo/source-snapshot';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asMock } from '@/test-utils';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
const revision = 'a'.repeat(40);
const oid = 'b'.repeat(40);
let root: string;
let source: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'indigo-source-test-')));
  source = join(root, 'source');
  mkdirSync(source);
  asMock(execFileSync).mockReset();
});

afterEach(() => {
  const absolute = resolve(root);
  if (
    dirname(absolute) !== realpathSync(tmpdir()) ||
    !absolute.includes('indigo-source-test-')
  ) {
    throw new Error('Refusing cleanup outside fixture root.');
  }
  rmSync(absolute, { recursive: true, force: true });
});

function fixture(): SourceSnapshot {
  return {
    sourceRoot: source,
    revision,
    prefix: '',
    files: [
      {
        path: 'package.json',
        executable: false,
        content: Buffer.from('{"scripts":{"prepare":"must-not-run"}}'),
      },
      {
        path: 'src/example.ts',
        executable: false,
        content: Buffer.from('export const example = 1;\n'),
      },
    ],
  };
}

function mockGit(
  path = 'example.ts',
  content = Buffer.from('source'),
  mode = '100644'
): void {
  asMock(execFileSync)
    .mockReturnValueOnce(Buffer.from(source))
    .mockReturnValueOnce(Buffer.from(revision))
    .mockReturnValueOnce(
      Buffer.from(`${mode} blob ${oid} ${content.length}\t${path}\0`)
    )
    .mockReturnValueOnce(
      Buffer.concat([
        Buffer.from(`${oid} blob ${content.length}\n`),
        content,
        Buffer.from('\n'),
      ])
    );
}

describe('safe source planning', () => {
  it('plans without creating files or running source scripts', () => {
    const target = join(root, 'snapshot');
    const plan = planSnapshot(fixture(), target);
    expect(plan.manifest.files).toHaveLength(2);
    expect(existsSync(target)).toBe(false);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('writes verified content and provenance without any subprocess', () => {
    const target = join(root, 'snapshot');
    const plan = planSnapshot(fixture(), target);
    materializeSnapshot(plan);
    expect(readFileSync(join(target, 'src/example.ts'), 'utf8')).toContain(
      'example = 1'
    );
    expect(
      JSON.parse(
        readFileSync(join(target, 'indigo-source-manifest.json'), 'utf8')
      )
    ).toEqual(plan.manifest);
    expect(existsSync(join(target, '.indigo-source-incomplete'))).toBe(false);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('refuses to overwrite an existing consumer or its Git/config files', () => {
    const target = join(root, 'consumer');
    mkdirSync(target);
    writeFileSync(join(target, 'AGENTS.md'), 'owner instructions');
    expect(() => planSnapshot(fixture(), target)).toThrow('already exists');
    expect(readFileSync(join(target, 'AGENTS.md'), 'utf8')).toBe(
      'owner instructions'
    );
  });

  it('rejects source overlap and missing destination parent', () => {
    expect(() => planSnapshot(fixture(), join(source, 'export'))).toThrow(
      'overlap'
    );
    expect(() => planSnapshot(fixture(), root)).toThrow('overlap');
    expect(() =>
      planSnapshot(fixture(), join(root, 'missing', 'export'))
    ).toThrow('parent');
  });

  it('rejects symlinked destination ancestors', () => {
    const link = join(root, 'link');
    symlinkSync(source, link, 'junction');
    expect(() => planSnapshot(fixture(), join(link, 'export'))).toThrow(
      'symlink'
    );
  });

  it.each([
    '../escape',
    'C:/escape',
    'a\\b',
    '.git/config',
    'src/CON.txt',
    'src/trailing.',
    'src/file:stream',
    '.env',
    '.env.production',
    'private.pem',
    'settings.local.json',
  ])('rejects unsafe/reserved source path %s', (path) => {
    expect(() => assertSnapshotPath(path)).toThrow();
  });

  it('permits explicit environment examples', () => {
    expect(() => assertSnapshotPath('.env.example')).not.toThrow();
  });

  it('rejects case-insensitive and file/directory collisions before writing', () => {
    const snapshot = fixture();
    snapshot.files.push({
      path: 'PACKAGE.json',
      executable: false,
      content: Buffer.from('x'),
    });
    expect(() => planSnapshot(snapshot, join(root, 'snapshot'))).toThrow(
      'collision'
    );
    snapshot.files.pop();
    snapshot.files.push({
      path: 'src',
      executable: false,
      content: Buffer.from('x'),
    });
    expect(() => planSnapshot(snapshot, join(root, 'snapshot'))).toThrow(
      'File/directory'
    );
  });

  it('detects stale plans and destinations created between plan and apply', () => {
    const target = join(root, 'snapshot');
    const snapshot = fixture();
    const plan = planSnapshot(snapshot, target);
    snapshot.files.push({
      path: 'changed.ts',
      executable: false,
      content: Buffer.from('changed'),
    });
    expect(() => materializeSnapshot(plan)).toThrow('changed after planning');
    expect(existsSync(target)).toBe(false);
    snapshot.files.pop();
    mkdirSync(target);
    expect(() => materializeSnapshot(plan)).toThrow('already exists');
  });
});

describe('snapshot fidelity and Git isolation', () => {
  it('does not permit writing to another repository metadata directory', () => {
    const metadata = join(root, '.git');
    mkdirSync(metadata);
    expect(() =>
      planSnapshot(fixture(), join(metadata, 'objects-copy'))
    ).toThrow('Git metadata');
  });

  it('preserves binary bytes without decoding or executing files', () => {
    const snapshot = fixture();
    const binary = Buffer.from([0, 255, 13, 10, 128, 0]);
    snapshot.files.push({
      path: 'assets/image.bin',
      executable: false,
      content: binary,
    });
    const target = join(root, 'snapshot');
    materializeSnapshot(planSnapshot(snapshot, target));
    expect(readFileSync(join(target, 'assets/image.bin'))).toEqual(binary);
  });
});

describe('pinned Git source reads', () => {
  it('requires a full commit before invoking Git', () => {
    expect(() => readPinnedSnapshot(source, 'main')).toThrow('complete');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('reads committed blobs using only non-mutating Git commands', () => {
    mockGit();
    const result = readPinnedSnapshot(source, revision);
    expect(result.files[0]?.content.toString()).toBe('source');
    const calls: unknown[][] = asMock(execFileSync).mock.calls;
    expect(calls).toHaveLength(4);
    expect(calls.map((call) => call[1])).toEqual([
      expect.arrayContaining(['rev-parse', '--show-toplevel']),
      expect.arrayContaining(['rev-parse', '--verify', `${revision}^{commit}`]),
      expect.arrayContaining(['ls-tree', revision]),
      expect.arrayContaining(['cat-file', '--batch']),
    ]);
    expect(calls.every((call) => call[0] === 'git')).toBe(true);
  });

  it('supports explicit module prefixes without exporting framework internals', () => {
    mockGit('src/core-chat/module.config.ts');
    const result = readPinnedSnapshot(source, revision, 'src/core-chat');
    expect(result.files[0]?.path).toBe('module.config.ts');
  });

  it('refuses private framework root exports', () => {
    mockGit('AGENTS.dev.md');
    expect(() => readPinnedSnapshot(source, revision)).toThrow(
      'private framework'
    );
    expect(execFileSync).toHaveBeenCalledTimes(3);
  });

  it('refuses symlinks and unresolved LFS blobs', () => {
    mockGit('link', Buffer.from('target'), '120000');
    expect(() => readPinnedSnapshot(source, revision)).toThrow(
      'unsupported entry'
    );
    asMock(execFileSync).mockReset();
    mockGit(
      'asset.png',
      Buffer.from('version https://git-lfs.github.com/spec/v1\n')
    );
    expect(() => readPinnedSnapshot(source, revision)).toThrow('LFS pointer');
  });

  it('rejects incomplete object responses', () => {
    mockGit();
    asMock(execFileSync).mockReset();
    asMock(execFileSync)
      .mockReturnValueOnce(Buffer.from(source))
      .mockReturnValueOnce(Buffer.from(revision))
      .mockReturnValueOnce(Buffer.from(`100644 blob ${oid} 8\tx.ts\0`))
      .mockReturnValueOnce(Buffer.from(`${oid} blob 8\nshort`));
    expect(() => readPinnedSnapshot(source, revision)).toThrow(
      'Incomplete Git blob'
    );
  });
});

it.each([
  '.volume.json',
  'config/.VOLUME.JSON',
  'data/.publication-stage-fixture/open/manifest.json',
  'data/.volume-stage-fixture',
  'data/.revocation-stage-fixture',
])('never exports private publication marker or staging paths: %s', (p) => {
  expect(() => assertSnapshotPath(p)).toThrow(/Private publication/);
});
