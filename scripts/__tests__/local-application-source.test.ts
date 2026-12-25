// @vitest-environment node
import { collectLocalApplicationSource } from '../indigo/local-application-preview';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [],
  links: string[] = [];
function fixture() {
  const root = realpathSync(
    mkdtempSync(path.join(realpathSync(tmpdir()), 'indigo-application-source-'))
  );
  roots.push(root);
  function put(relative: string, text = 'export const source = true;') {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  }
  return { root, put };
}
afterEach(() => {
  for (const link of links.splice(0)) unlinkSync(link);
  for (const root of roots.splice(0)) {
    const actual = realpathSync(root);
    if (
      actual !== root ||
      path.dirname(actual) !== realpathSync(tmpdir()) ||
      !path.basename(actual).startsWith('indigo-application-source-') ||
      lstatSync(actual).isSymbolicLink()
    )
      throw new Error('Unsafe source fixture cleanup');
    rmSync(actual, { recursive: true });
  }
});

it('keeps discovery and upload-serving source routes while excluding real uploaded/private data', () => {
  const f = fixture();
  const source = [
    'src/app/.well-known/oauth-authorization-server/route.ts',
    'src/app/.well-known/oauth-protected-resource/route.ts',
    'src/app/api/uploads/[...path]/route.ts',
    'src/app/page.tsx',
    'src/core/uploads/types.ts',
  ];
  for (const file of source) f.put(file);
  const privateFiles = [
    '.env',
    'src/.env.local',
    'src/.secrets/token.json',
    'public/uploads/customer.jpg',
    'uploads/customer.jpg',
    '.private-storage/customer.txt',
    'node_modules/local-secret/index.js',
  ];
  for (const file of privateFiles) f.put(file, 'PRIVATE-FIXTURE-MARKER');
  const captured = collectLocalApplicationSource(f.root);
  expect(captured.map((file) => file.path).sort()).toEqual(source.sort());
  expect(
    captured.some((file) => file.content.includes('PRIVATE-FIXTURE-MARKER'))
  ).toBe(false);
  for (const file of privateFiles)
    expect(readFileSync(path.join(f.root, file), 'utf8')).toBe(
      'PRIVATE-FIXTURE-MARKER'
    );
});

it('refuses a redirected discovery route directory', () => {
  const f = fixture();
  f.put('src/app/page.tsx');
  f.put('elsewhere/route.ts');
  const link = path.join(f.root, 'src/app/.well-known');
  symlinkSync(
    path.join(f.root, 'elsewhere'),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  links.push(link);
  expect(() => collectLocalApplicationSource(f.root)).toThrow(
    'refuses symlinks'
  );
});

it('requires an explicit canonical root', () => {
  expect(() => collectLocalApplicationSource('.')).toThrow(
    'absolute and canonical'
  );
});

it('retains the per-file payload limit before reading an oversized source file', () => {
  const f = fixture();
  const file = f.put('src/large.ts', '');
  truncateSync(file, 32 * 1024 * 1024 + 1);
  expect(() => collectLocalApplicationSource(f.root)).toThrow(
    'source file exceeds size limit'
  );
  expect(existsSync(file)).toBe(true);
});

it('retains every supported root lockfile as dependency evidence', () => {
  const f = fixture();
  const names = [
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
  ];
  for (const name of names) f.put(name, 'synthetic lock');
  expect(
    collectLocalApplicationSource(f.root)
      .map((file) => file.path)
      .sort()
  ).toEqual([...names].sort());
});

it('omits only root documentation receipts when capturing a compiled runtime', () => {
  const f = fixture();
  const kept = [
    'docs/operator-notes.md',
    'docs/en/project-guide.mdx',
    'docs/en/example.json',
    'docs/section.json/article.md',
    'src/core-docs/docs/en/example.json',
    'drizzle/meta/_journal.json',
  ];
  for (const file of kept) f.put(file);
  const receipt = f.put('docs/rehearsal-receipt.json', 'engineering receipt');
  const paths = (files: ReturnType<typeof collectLocalApplicationSource>) =>
    files.map((file) => file.path).sort();
  expect(paths(collectLocalApplicationSource(f.root))).toEqual(
    [...kept, 'docs/rehearsal-receipt.json'].sort()
  );
  expect(
    paths(collectLocalApplicationSource(f.root, { compiledRuntime: true }))
  ).toEqual([...kept].sort());
  expect(readFileSync(receipt, 'utf8')).toBe('engineering receipt');
});

it('keeps capture bounds and symlink refusal when skipping root documentation receipts', () => {
  const f = fixture();
  const receipt = f.put('docs/large-receipt.json', '');
  truncateSync(receipt, 32 * 1024 * 1024 + 1);
  const source = f.put('src/root.ts');
  expect(
    collectLocalApplicationSource(f.root, { compiledRuntime: true }).map(
      (file) => file.path
    )
  ).toEqual(['src/root.ts']);
  expect(() => collectLocalApplicationSource(f.root)).toThrow(
    'source file exceeds size limit'
  );
  truncateSync(source, 32 * 1024 * 1024 + 1);
  expect(() =>
    collectLocalApplicationSource(f.root, { compiledRuntime: true })
  ).toThrow('source file exceeds size limit');
  truncateSync(source, 0);
  f.put('external/file.json');
  const link = path.join(f.root, 'docs/redirected.json');
  symlinkSync(
    path.join(f.root, 'external'),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  links.push(link);
  expect(() =>
    collectLocalApplicationSource(f.root, { compiledRuntime: true })
  ).toThrow('refuses symlinks');
});

it('omits only Drizzle Kit schema snapshots in both preview modes, retaining executable history', () => {
  const f = fixture();
  const kept = [
    'drizzle/0101_change.sql',
    'drizzle/meta/_journal.json',
    'drizzle/meta/0101_other.json',
    'drizzle/meta/other/0101_snapshot.json',
    'content/0101_snapshot.json',
  ];
  for (const file of kept) f.put(file);
  const snapshot = f.put('drizzle/meta/0101_snapshot.json', '');
  truncateSync(snapshot, 32 * 1024 * 1024 + 1);
  for (const compiledRuntime of [false, true]) {
    expect(
      collectLocalApplicationSource(f.root, { compiledRuntime })
        .map((file) => file.path)
        .sort()
    ).toEqual([...kept].sort());
  }
  f.put('external/file.json');
  const link = path.join(f.root, 'drizzle/meta/0102_snapshot.json');
  symlinkSync(
    path.join(f.root, 'external'),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  links.push(link);
  expect(() => collectLocalApplicationSource(f.root)).toThrow(
    'refuses symlinks'
  );
});

it('leaves archived engineering receipts on disk without excluding localized data or accepting redirects', () => {
  const f = fixture();
  const kept = [
    'docs/archive/guide.mdx',
    'docs/archive/en/article.json',
    'docs/archived/data.json',
    'src/core/docs/archive/input.json',
    'docs/en/article.json',
  ];
  for (const name of kept) f.put(name);
  const saved = f.put('docs/archive/old-run.json', 'old run');
  for (const compiledRuntime of [false, true]) {
    expect(
      collectLocalApplicationSource(f.root, { compiledRuntime })
        .map((file) => file.path)
        .sort()
    ).toEqual([...kept].sort());
  }
  expect(readFileSync(saved, 'utf8')).toBe('old run');
  f.put('external/file.json');
  const link = path.join(f.root, 'docs/archive/symlink.json');
  symlinkSync(
    path.join(f.root, 'external'),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  links.push(link);
  for (const compiledRuntime of [false, true]) {
    expect(() =>
      collectLocalApplicationSource(f.root, { compiledRuntime })
    ).toThrow('refuses symlinks');
  }
});
