// @vitest-environment node
import { sourceFiles, unresolvedImports } from '../indigo/import-check';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';

const FOLDERS = ['src', 'scripts', 'emails', 'e2e'];

it('finds imports without a file, also with a wrong case, and leaves text alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'indigo-import-check-'));
  const put = (path: string, text = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  try {
    put('src/lib/there.ts');
    put('src/lib/style.css');
    put('src/lib/folder/index.tsx');
    put(
      'src/core-x/_templates/app/page.tsx',
      "import './client'; import './other';"
    );
    put('src/core-x/_templates/app/other.tsx');
    put('src/app/client.tsx');
    put(
      'src/a.ts',
      `import '@/lib/there'; import './lib/style.css'; export * from './lib/folder';
       import type { X } from 'package'; import './lib/there.js'; import '@/generated/any';
       import type { Y } from '@/lib/gone'; const p = import('./lib/There');
       type Z = import('../src/Lib/there').Z; require('./missing');
       // import './comment'
       const text = "import './text'";`
    );
    const files = sourceFiles(root, FOLDERS);
    expect(files).toHaveLength(6);
    expect(unresolvedImports(root, files)).toEqual([
      'src/a.ts -> @/lib/gone',
      'src/a.ts -> ./lib/There',
      'src/a.ts -> ../src/Lib/there',
      'src/a.ts -> ./missing',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves every import of this checkout', () => {
  expect(
    unresolvedImports(process.cwd(), sourceFiles(process.cwd(), FOLDERS))
  ).toEqual([]);
}, 30000);

// A project that consumes framework files byte for byte checks that they still work there.
it.skipIf(!process.env.INDIGO_REVIEW_ROOT)(
  'resolves every import of the reviewed framework checkout',
  () => {
    const root = process.env.INDIGO_REVIEW_ROOT!;
    expect(unresolvedImports(root, sourceFiles(root, FOLDERS))).toEqual([]);
  },
  30000
);

/** Everything the core needs from the project around it. A new name is a new contract. */
const CORE_IMPORTS = new Set([
  '@/config/monitoring',
  '@/config/site',
  '@/generated/module-mcp',
  '@/generated/procedure-docs',
  '@/lib/app-url-runtime',
  '@/lib/auth',
  '@/lib/auth-client',
  '@/lib/constants',
  '@/lib/translations',
  '@/lib/translations-server',
  '@/lib/trpc/client',
  '@/lib/trpc/server',
  '@/lib/utils',
  '@/server/db',
  '@/server/routers/_app',
  '@/server/trpc',
]);
it('keeps the core on its list of project imports', () => {
  const extra = sourceFiles(process.cwd(), ['src/core'])
    .filter((path) => !path.includes('/__tests__/'))
    .flatMap((path) =>
      [
        ...readFileSync(path, 'utf8').matchAll(
          /(?:\bfrom|\bimport\(?)\s*'(@\/[^']+)'/g
        ),
      ]
        .map((match) => match[1]!)
        .filter(
          (name) =>
            !/^@\/(?:core|server\/db\/schema)(?:\/|$)/.test(name) &&
            !CORE_IMPORTS.has(name)
        )
        .map((name) => path + ' -> ' + name)
    );
  expect(extra).toEqual([]);
});
