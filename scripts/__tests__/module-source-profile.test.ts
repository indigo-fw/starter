// @vitest-environment node
import {
  type ProfileModule,
  assertFreeModulePaths,
  checkProfileJson,
  freeToPaidImports,
  profileJsonPins,
  profileSourceFiles,
  resolveSourceProfile,
  sourceVerificationEnvironment,
} from '../indigo/module-profile';
import type { ModuleRegistryEntry } from '../indigo/registry';
import type { SnapshotFile } from '../indigo/source-snapshot';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';

const registry: ModuleRegistryEntry[] = [
  {
    id: 'core-base',
    repo: 'local',
    description: 'Synthetic module fixture',
    category: 'primitive',
    importName: 'base',
    free: true,
    required: true,
  },
  {
    id: 'core-chat',
    repo: 'local',
    description: 'Synthetic module fixture',
    category: 'product',
    importName: 'chat',
    requires: ['core-base'],
  },
  {
    id: 'core-scenes',
    repo: 'local',
    description: 'Synthetic module fixture',
    category: 'product',
    importName: 'scenes',
    requires: ['core-chat'],
  },
  {
    id: 'core-calendar',
    repo: 'local',
    description: 'Synthetic module fixture',
    category: 'product',
    importName: 'calendar',
  },
];
const manifests: ProfileModule[] = registry.map((entry) => ({
  id: entry.id,
  projectFiles:
    entry.id === 'core-scenes'
      ? ['app/scenes/page.tsx']
      : entry.id === 'core-chat'
        ? ['config/deps/chat.ts']
        : [],
}));
function file(path: string): SnapshotFile {
  return { path, content: Buffer.from('SYNTHETIC ' + path), executable: false };
}
it('requires explicit access to every paid dependency and includes required primitives', () => {
  expect(() =>
    resolveSourceProfile(
      {
        name: 'scenes',
        modules: ['core-scenes'],
        availablePaidModules: ['core-scenes'],
      },
      registry,
      manifests
    )
  ).toThrow('Paid module unavailable to profile: core-chat');
  const result = resolveSourceProfile(
    {
      name: 'scenes',
      modules: ['core-scenes'],
      availablePaidModules: ['core-chat', 'core-scenes'],
    },
    registry,
    manifests
  );
  expect(result.modules).toEqual(['core-base', 'core-chat', 'core-scenes']);
  expect(result.omittedModules).toEqual(['core-calendar']);
});
it('physically excludes omitted code, docs, tests, assets and scaffolded project files', () => {
  const resolved = resolveSourceProfile(
    { name: 'free', modules: [], availablePaidModules: [] },
    registry,
    manifests
  );
  const paths = [
    'src/core/lib/identity/uuid.ts',
    'src/core-base/index.ts',
    'src/core-chat/index.ts',
    'src/core-chat/docs/en/index.mdx',
    'src/core-chat/__tests__/billing.test.ts',
    'src/core-chat/_templates/avatar.png',
    'src/core-scenes/register.ts',
    'src/app/scenes/page.tsx',
    'src/config/deps/chat.ts',
    'src/generated/module-routers.ts',
    'src/generated/procedure-docs.ts',
    'indigo.config.ts',
  ];
  expect(
    profileSourceFiles(paths.map(file), resolved).map((row) => row.path)
  ).toEqual(paths.slice(0, 2));
});
it('retains selected module wrappers and does not bring chat into the independent calendar', () => {
  const resolved = resolveSourceProfile(
    {
      name: 'calendar',
      modules: ['core-calendar'],
      availablePaidModules: ['core-calendar'],
    },
    registry,
    manifests
  );
  expect(resolved.modules).toEqual(['core-base', 'core-calendar']);
  expect(
    profileSourceFiles(
      ['src/core-calendar/lib/claim.ts', 'src/core-chat/index.ts'].map(file),
      resolved
    ).map((row) => row.path)
  ).toEqual(['src/core-calendar/lib/claim.ts']);
});
it('rejects missing source, unknown modules, cycles and conflicting file ownership', () => {
  const profile = {
    name: 'chat',
    modules: ['core-chat'],
    availablePaidModules: ['core-chat', 'core-scenes'],
  };
  expect(() =>
    resolveSourceProfile(
      profile,
      registry,
      manifests.filter((row) => row.id !== 'core-chat')
    )
  ).toThrow('source unavailable');
  expect(() =>
    resolveSourceProfile(
      { ...profile, modules: ['core-unknown'] },
      registry,
      manifests
    )
  ).toThrow('source unavailable');
  expect(() =>
    resolveSourceProfile(
      profile,
      registry.map((entry) =>
        entry.id === 'core-chat'
          ? { ...entry, requires: ['core-scenes'] }
          : entry
      ),
      manifests
    )
  ).toThrow('Cyclic');
  expect(() =>
    resolveSourceProfile(
      profile,
      registry,
      manifests.map((entry) =>
        entry.id === 'core-base'
          ? { ...entry, projectFiles: ['CONFIG/deps/chat.ts'] }
          : entry
      )
    )
  ).toThrow('Conflicting');
});
it.each([
  '../escape.ts',
  'src/core-chat/lib/secret.ts',
  'core/private.ts',
  'app/../../escape.ts',
])('rejects unsafe project ownership: %s', (path) => {
  expect(() =>
    resolveSourceProfile(
      { name: 'free', modules: [], availablePaidModules: [] },
      registry,
      manifests.map((entry) =>
        entry.id === 'core-chat' ? { ...entry, projectFiles: [path] } : entry
      )
    )
  ).toThrow();
});
it.each([
  'src/core-unknown/secret.ts',
  'src/Core-chat/secret.ts',
  'src/CORE-CHAT/secret.ts',
  '../outside.ts',
  '.env.local',
])('fails closed on unclassified or unsafe source: %s', (path) => {
  const resolved = resolveSourceProfile(
    { name: 'free', modules: [], availablePaidModules: [] },
    registry,
    manifests
  );
  expect(() => profileSourceFiles([file(path)], resolved)).toThrow();
});
it('rejects duplicate registry identities and invalid profile names without mutating input', () => {
  const profile = { name: 'free', modules: [], availablePaidModules: [] };
  expect(() =>
    resolveSourceProfile(
      profile,
      [...registry, registry[0]].filter(
        (row): row is ModuleRegistryEntry => row !== undefined
      ),
      manifests
    )
  ).toThrow('Duplicate');
  expect(() =>
    resolveSourceProfile(
      { ...profile, name: '../profile' },
      registry,
      manifests
    )
  ).toThrow('profile name');
  const before = JSON.stringify({ profile, registry, manifests });
  resolveSourceProfile(profile, registry, manifests);
  expect(JSON.stringify({ profile, registry, manifests })).toBe(before);
});

it('does not forward credentials, endpoints or runtime injection to verification children', () => {
  const source = {
    Path: 'synthetic executable path',
    SystemRoot: 'synthetic system root',
    TEMP: 'synthetic temporary root',
    DATABASE_URL: 'PRIVATE',
    AWS_ACCESS_KEY_ID: 'PRIVATE',
    AWS_SECRET_ACCESS_KEY: 'PRIVATE',
    NODE_OPTIONS: '--import PRIVATE',
    BUN_OPTIONS: 'PRIVATE',
    CUSTOM_PROVIDER_ENDPOINT: 'PRIVATE',
  };
  expect(sourceVerificationEnvironment(source)).toEqual({
    Path: source.Path,
    SystemRoot: source.SystemRoot,
    TEMP: source.TEMP,
    NODE_ENV: 'test',
  });
  expect(source.DATABASE_URL).toBe('PRIVATE');
});

it('refuses paid or unclassified physical release paths even when their import graph is unused', () => {
  expect(() =>
    assertFreeModulePaths(
      ['src/core-base/index.ts', 'src/core/lib/example.ts'],
      registry,
      manifests
    )
  ).not.toThrow();
  for (const path of [
    'src/core-chat/docs/en/index.mdx',
    'src/CORE-CHAT/unused.png',
    'src/app/scenes/page.tsx',
    'src/config/deps/chat.ts',
    'src/core-unknown/hidden.ts',
  ])
    expect(() => assertFreeModulePaths([path], registry, manifests)).toThrow(
      'Public starter contains'
    );
});

it('finds free-to-paid imports through aliases, relative paths and owned project wrappers', () => {
  const path = 'src/core-base/__tests__/boundary.test.ts';
  const code =
    "import type {Secret} from '@/core-chat/types'; export {x} from '../../core-scenes/index'; const p=import('@/config/deps/chat'); type T=import('@/core-calendar/types').Value;";
  const input = { ...file(path), content: Buffer.from(code) };
  expect(freeToPaidImports([input], registry, manifests)).toEqual([
    { file: path, dependency: 'core-chat' },
    { file: path, dependency: 'core-scenes' },
    { file: path, dependency: 'core-calendar' },
  ]);
  expect(
    freeToPaidImports(
      [
        {
          ...file('src/core-chat/lib/adapter.ts'),
          content: Buffer.from("import {x} from '@/core-scenes/service'"),
        },
      ],
      registry,
      manifests
    )
  ).toEqual([]);
  expect(
    freeToPaidImports(
      [
        {
          ...file(path),
          content: Buffer.from(
            "const catalog='@/core-chat/types'; // import {x} from '@/core-chat/types'"
          ),
        },
      ],
      registry,
      manifests
    )
  ).toEqual([]);
});

it('counts files without an owner as free, except the generated ones and private code outside src', () => {
  const at = (path: string) => ({
    ...file(path),
    content: Buffer.from("await import('@/core-chat/lib/health')"),
  });
  const base = 'src/app/api/health/route.ts';
  expect(
    freeToPaidImports(
      [
        at(base),
        at('src/generated/module-server.ts'),
        at('src/config/deps/chat.ts'),
        at('migration/import.ts'),
      ],
      registry,
      manifests
    )
  ).toEqual([{ file: base, dependency: 'core-chat' }]);
});

it('copies only explicitly fingerprinted JSON inputs alongside extra TypeScript', () => {
  const bytes = Buffer.from('{"version":1}');
  const pin = {
    name: 'rules.snapshot.json',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const read = (files: unknown[]) =>
    profileJsonPins(Buffer.from(JSON.stringify({ version: 1, files })));
  expect(read([pin])).toEqual([pin]);
  expect(() => checkProfileJson(pin, bytes)).not.toThrow();
  for (const name of [
    '../other.json',
    'sub/config.json',
    'indigo-profile.json',
    'rules.env',
    '.env.json',
    'a\\b.json',
    'file..json',
  ]) {
    expect(() => read([{ ...pin, name }])).toThrow();
  }
  expect(() => read([pin, pin])).toThrow();
  expect(() => read([{ ...pin, bytes: 1048577 }])).toThrow();
  expect(() => checkProfileJson(pin, Buffer.from('{"version":2}'))).toThrow(
    'reviewed'
  );
  expect(() => checkProfileJson({ ...pin, bytes: 1 }, bytes)).toThrow(
    'reviewed'
  );
  const bad = Buffer.from('bad');
  expect(() =>
    checkProfileJson(
      {
        ...pin,
        bytes: 3,
        sha256: createHash('sha256').update(bad).digest('hex'),
      },
      bad
    )
  ).toThrow();
});

it('omits email files belonging to excluded modules from source and public packages', () => {
  const mail = 'emails/sk/answer.html';
  const configs = manifests.map((m) =>
    m.id === 'core-chat' ? { ...m, projectFiles: [mail] } : m
  );
  const free = resolveSourceProfile(
    { name: 'free', modules: [], availablePaidModules: [] },
    registry,
    configs
  );
  expect(free.omittedProjectFiles).toContain(mail);
  expect(
    profileSourceFiles([file(mail), file('emails/sk/welcome.html')], free).map(
      (f) => f.path
    )
  ).toEqual(['emails/sk/welcome.html']);
  expect(() => assertFreeModulePaths([mail], registry, configs)).toThrow(
    'Public starter'
  );
  const paid = resolveSourceProfile(
    {
      name: 'paid',
      modules: ['core-chat'],
      availablePaidModules: ['core-chat'],
    },
    registry,
    configs
  );
  expect(profileSourceFiles([file(mail)], paid)).toHaveLength(1);
});
