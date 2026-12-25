import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import {
  parseLocalPreviewSourceProfile,
  prepareInstalledPreviewProfile,
  readLocalPreviewSourceProfile,
} from '../indigo/local-preview-profile';
// @vitest-environment node
import {
  assertPreviewRuntimeProfile,
  prepareLocalPreviewProfile,
  selectLocalPreviewProfile,
} from '../indigo/local-preview-profile';
import type { ModuleRegistryEntry } from '../indigo/registry';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const registry: ModuleRegistryEntry[] = [
  {
    id: 'core-base',
    category: 'primitive',
    required: true,
    free: true,
    repo: 'base',
    importName: 'base',
    description: 'base',
  },
  {
    id: 'core-chat',
    category: 'product',
    requires: ['core-base'],
    repo: 'chat',
    importName: 'chat',
    description: 'chat',
  },
];
const manifests = [
  { id: 'core-base', projectFiles: ['app/base/page.tsx'] },
  { id: 'core-chat', projectFiles: ['app/chat/page.tsx'] },
];
const files = [
  'src/core-base/module.config.ts',
  'src/core-chat/module.config.ts',
  'src/app/base/page.tsx',
  'src/app/chat/page.tsx',
  'src/generated/routers.ts',
  'indigo.config.ts',
  'drizzle/0000_initial.sql',
  'public/mark.svg',
].map((path) => ({ path, content: Buffer.from(path), executable: false }));
const free = { name: 'free', modules: [], availablePaidModules: [] };

describe('profiles derived from the installed application', () => {
  const configs: ModuleConfig[] = manifests.map(({ id, projectFiles }) => ({
    id,
    category: 'primitive',
    routers: [],
    schema: [],
    serverInit: [],
    jobs: [],
    layoutWidgets: [],
    pageWidgets: [],
    seed: [],
    navItems: [],
    projectFiles,
  }));
  const base = configs[0];
  const chat = configs[1];
  if (!base || !chat) throw new Error('Missing profile test configuration');
  const input = {
    files,
    name: 'installed',
    registry,
    manifests,
    integrations: [],
    configurations: configs,
  };
  it('excludes available but uninstalled module code and wrappers', () => {
    const selected = prepareInstalledPreviewProfile({
      ...input,
      installed: [base],
      omittedModules: [],
    });
    expect(selected.profile.modules).toEqual(['core-base']);
    expect(selected.profile.omittedModules).toEqual(['core-chat']);
    expect(selected.files.some((file) => file.path.includes('core-chat'))).toBe(
      false
    );
    expect(
      selected.files.some((file) => file.path === 'src/app/chat/page.tsx')
    ).toBe(false);
  });
  it('preserves installed custom startup declarations and physically omits selected modules', () => {
    const customized = {
      ...base,
      serverInit: [
        { from: '@/config/custom-startup', name: 'initializeCustom' },
      ],
    };
    const selected = prepareInstalledPreviewProfile({
      ...input,
      installed: [customized, chat],
      configurations: [customized, chat],
      omittedModules: ['core-chat'],
    });
    expect(selected.profile.modules).toEqual(['core-base']);
    expect(
      selected.files
        .find((file) => file.path === 'indigo.config.ts')
        ?.content.toString()
    ).toContain('initializeCustom');
    expect(
      selected.files.some((file) => file.path === 'src/app/chat/page.tsx')
    ).toBe(false);
    expect(
      selected.files
        .find((file) => file.path === 'drizzle/0000_initial.sql')
        ?.content.toString()
    ).toBe('drizzle/0000_initial.sql');
  });
  it('refuses a required module that is absent from the installed configuration', () => {
    expect(() =>
      prepareInstalledPreviewProfile({
        ...input,
        installed: [chat],
        omittedModules: [],
      })
    ).toThrow('cannot add a module');
  });
  it('refuses omitted modules required by a retained module', () => {
    expect(() =>
      prepareInstalledPreviewProfile({
        ...input,
        installed: configs,
        omittedModules: ['core-base'],
      })
    ).toThrow('retain an omitted dependency');
  });
  it('refuses duplicate installed identities and unknown, duplicate or unsafe omissions', () => {
    expect(() =>
      prepareInstalledPreviewProfile({
        ...input,
        installed: [base, base],
        omittedModules: [],
      })
    ).toThrow('unique');
    for (const omittedModules of [
      ['core-unknown'],
      ['core-chat', 'core-chat'],
      ['../core-chat'],
    ])
      expect(() =>
        prepareInstalledPreviewProfile({
          ...input,
          installed: configs,
          omittedModules,
        })
      ).toThrow();
  });
});
describe('production preview physical source profiles', () => {
  it('removes paid source, owned wrappers and stale generated glue before snapshotting, preserving runtime data', () => {
    const before = files.map((file) => ({
      ...file,
      content: Buffer.from(file.content),
    }));
    const result = prepareLocalPreviewProfile({
      files,
      profile: free,
      registry,
      manifests,
      integrations: [],
    });
    expect(result.profile).toEqual({
      name: 'free',
      modules: ['core-base'],
      omittedModules: ['core-chat'],
      omittedProjectFiles: ['src/app/chat/page.tsx'],
    });
    expect(result.files.map((file) => file.path)).toEqual([
      'src/core-base/module.config.ts',
      'src/app/base/page.tsx',
      'drizzle/0000_initial.sql',
      'public/mark.svg',
      'indigo.config.ts',
    ]);
    expect(result.files.at(-1)?.content.toString()).toContain(
      'export default [m0]'
    );
    expect(result.files.at(-1)?.content.toString()).not.toContain('core-chat');
    expect(files).toEqual(before);
  });
  it('includes declared paid modules only with explicit paid build access', () => {
    const result = prepareLocalPreviewProfile({
      files,
      profile: {
        name: 'chat',
        modules: ['core-chat'],
        availablePaidModules: ['core-chat'],
      },
      registry,
      manifests,
      integrations: [],
    });
    expect(result.profile.modules).toEqual(['core-base', 'core-chat']);
    expect(result.profile.omittedModules).toEqual([]);
    expect(
      result.files.some((file) => file.path === 'src/app/chat/page.tsx')
    ).toBe(true);
  });
  it('refuses paid requests without build access', () => {
    expect(() =>
      prepareLocalPreviewProfile({
        files,
        profile: { ...free, modules: ['core-chat'] },
        registry,
        manifests,
        integrations: [],
      })
    ).toThrow('Paid module unavailable');
  });
  it('refuses missing required private integration modules before compiling or creating a database', () => {
    expect(() =>
      prepareLocalPreviewProfile({
        files,
        profile: free,
        registry,
        manifests,
        integrations: [
          {
            id: 'private-chat',
            requires: ['core-chat'],
            projectFiles: ['config/chat.ts'],
          },
        ],
      })
    ).toThrow();
  });
  it('refuses unclassified physical module source', () => {
    expect(() =>
      prepareLocalPreviewProfile({
        files: [
          ...files,
          {
            path: 'src/core-unknown/index.ts',
            content: Buffer.from('export {}'),
            executable: false,
          },
        ],
        profile: free,
        registry,
        manifests,
        integrations: [],
      })
    ).toThrow('Unclassified module source');
  });
  it('does not let retained compiler metadata claim a different physical profile', () => {
    const result = prepareLocalPreviewProfile({
      files,
      profile: free,
      registry,
      manifests,
      integrations: [],
    });
    expect(() =>
      assertPreviewRuntimeProfile(result.profile, {
        ...result.profile,
        name: 'chat',
      })
    ).toThrow('physically selected');
    expect(() =>
      assertPreviewRuntimeProfile(result.profile, {
        ...result.profile,
        modules: ['core-base', 'core-chat'],
      })
    ).toThrow('physically selected');
    expect(() =>
      assertPreviewRuntimeProfile(
        result.profile,
        structuredClone(result.profile)
      )
    ).not.toThrow();
    expect(() =>
      assertPreviewRuntimeProfile(null, result.profile)
    ).not.toThrow();
    expect(() =>
      assertPreviewRuntimeProfile(result.profile, undefined)
    ).not.toThrow();
  });
  it('preserves the existing unselected preview without reading module files', async () => {
    const result = await selectLocalPreviewProfile(
      'nonexistent-root',
      files,
      undefined
    );
    expect(result.files).toBe(files);
    expect(result.profile).toBeNull();
  });
});

it('parses only bounded known profile fields and unique module identities', () => {
  expect(parseLocalPreviewSourceProfile(free)).toEqual(free);
  for (const value of [
    { ...free, extra: true },
    { ...free, name: '../free' },
    { ...free, modules: ['core-chat', 'core-chat'] },
    { ...free, availablePaidModules: ['core-chat', 'core-chat'] },
    { ...free, modules: ['../core-chat'] },
    { ...free, modules: Array.from({ length: 129 }, () => 'core-chat') },
    null,
  ])
    expect(() => parseLocalPreviewSourceProfile(value)).toThrow();
});
it('reads an exact hash-pinned profile and refuses changed, oversized and redirected files', () => {
  const root = mkdtempSync(join(tmpdir(), 'indigo-preview-profile-')),
    file = join(root, 'profile.json'),
    bytes = Buffer.from(JSON.stringify(free)),
    hash = createHash('sha256').update(bytes).digest('hex');
  try {
    writeFileSync(file, bytes);
    expect(readLocalPreviewSourceProfile(file, hash)).toEqual(free);
    expect(() => readLocalPreviewSourceProfile(file, '0'.repeat(64))).toThrow(
      'hash mismatch'
    );
    expect(() => readLocalPreviewSourceProfile('relative.json', hash)).toThrow(
      'absolute'
    );
    const redirected = join(root, 'redirect');
    symlinkSync(
      root,
      redirected,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    expect(() =>
      readLocalPreviewSourceProfile(join(redirected, 'profile.json'), hash)
    ).toThrow('Invalid preview');
    unlinkSync(redirected);
    writeFileSync(file, Buffer.alloc(32769));
    expect(() => readLocalPreviewSourceProfile(file, hash)).toThrow(
      'Invalid preview'
    );
    writeFileSync(file, Buffer.from('{"name":"free"}'));
    expect(() => readLocalPreviewSourceProfile(file, hash)).toThrow(
      'hash mismatch'
    );
  } finally {
    const redirected = join(root, 'redirect');
    if (existsSync(redirected) && lstatSync(redirected).isSymbolicLink())
      unlinkSync(redirected);
    expect(realpathSync(root)).toBe(resolve(root));
    expect(
      resolve(root).startsWith(
        realpathSync(tmpdir()) + sep + 'indigo-preview-profile-'
      )
    ).toBe(true);
    rmSync(root, { recursive: true });
  }
});
