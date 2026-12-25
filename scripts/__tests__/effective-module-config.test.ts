// @vitest-environment node
import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import {
  parseEffectiveModuleConfigurations,
  readEffectiveModuleConfigurations,
  renderEffectiveModuleConfiguration,
} from '../indigo/effective-module-config';
import { prepareLocalPreviewProfile } from '../indigo/local-preview-profile';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import type { ModuleRegistryEntry } from '../indigo/registry';
import type { SnapshotFile } from '../indigo/source-snapshot';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const registry: ModuleRegistryEntry[] = [
  {
    id: 'core-base',
    category: 'primitive',
    repo: 'base',
    importName: 'base',
    description: 'base',
    free: true,
    required: true,
  },
  {
    id: 'core-chat',
    category: 'product',
    repo: 'chat',
    importName: 'chat',
    description: 'chat',
    requires: ['core-base'],
  },
  {
    id: 'core-other',
    category: 'product',
    repo: 'other',
    importName: 'other',
    description: 'other',
    requires: ['core-base'],
  },
];
function config(id: string, change: Partial<ModuleConfig> = {}): ModuleConfig {
  return {
    id,
    category: 'product',
    routers: [],
    schema: [],
    serverInit: [],
    jobs: [],
    layoutWidgets: [],
    seed: [],
    pageWidgets: [],
    navItems: [],
    projectFiles: [],
    ...change,
  };
}
const base = config('core-base', {
  category: 'primitive',
  serverInit: ['@/config/base'],
});
const variant = config('core-chat', {
  routers: [
    {
      key: 'community',
      name: 'communityRouter',
      from: '@/core-chat/community/router',
    },
  ],
  schema: ['@/core-chat/schema/community'],
  serverInit: [
    '@/config/chat',
    { from: '@/config/community/startup', name: 'initializeCommunity' },
  ],
  databaseMigrations: [
    { id: '0001_community', sha256: 'a'.repeat(64), bytes: 123 },
  ],
  jobs: [
    {
      from: '@/core-chat/worker',
      name: 'startCommunityWorker',
      workerGroup: 'generation',
    },
  ],
  microphoneRoutes: ['/chat/[id]'],
});
function evaluate(source: string) {
  const directory = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-effective-evaluate-'))
  );
  try {
    writeFileSync(join(directory, 'config.ts'), source);
    const child = spawnSync(
      'bun',
      [
        '--no-env-file',
        '--no-install',
        '-e',
        "import config from './config'; process.stdout.write(JSON.stringify(config))",
      ],
      {
        cwd: directory,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(child.status, child.stderr).toBe(0);
    return JSON.parse(child.stdout) as unknown;
  } finally {
    if (
      dirname(directory) !== realpathSync(tmpdir()) ||
      !basename(directory).startsWith('indigo-effective-evaluate-')
    )
      throw new Error('Unexpected evaluation cleanup path');
    rmSync(directory, { recursive: true, force: true });
  }
}
it('preserves effective routers, schema, safeguards, awaited setup and workers without reimporting defaults', () => {
  const output = renderEffectiveModuleConfiguration({
    configurations: [variant, base],
    selected: ['core-chat', 'core-base'],
    registry,
  });
  expect(evaluate(output)).toEqual([base, variant]);
  expect(output).not.toContain('/module.config');
  expect(output).toContain('initializeCommunity');
  expect(output).toContain('0001_community');
});
it('keeps an owner order where dependencies do not constrain it', () => {
  const other = config('core-other');
  expect(
    evaluate(
      renderEffectiveModuleConfiguration({
        configurations: [other, variant, base],
        selected: ['core-base', 'core-chat', 'core-other'],
        registry,
      })
    )
  ).toEqual([base, other, variant]);
});
it('removes all omitted paid metadata while retaining selected overrides in a pruned profile', () => {
  const output = renderEffectiveModuleConfiguration({
    configurations: [
      config('core-other', { serverInit: ['@/core-other/secret'] }),
      variant,
      base,
    ],
    selected: ['core-chat', 'core-base'],
    registry,
  });
  expect(output).not.toContain('core-other');
  expect(evaluate(output)).toEqual([base, variant]);
  const free = renderEffectiveModuleConfiguration({
    configurations: [variant, base],
    selected: ['core-base'],
    registry,
  });
  expect(free).not.toContain('core-chat');
  expect(free).not.toContain('initializeCommunity');
  expect(evaluate(free)).toEqual([base]);
});
it('refuses retained declarations pointing at an omitted paid module', () => {
  expect(() =>
    renderEffectiveModuleConfiguration({
      configurations: [
        config('core-base', { serverInit: ['@/core-chat/register'] }),
      ],
      selected: ['core-base'],
      registry,
    })
  ).toThrow('omitted module');
});
it('refuses missing, duplicate and cyclic configuration dependencies rather than falling back to defaults', () => {
  expect(() =>
    renderEffectiveModuleConfiguration({
      configurations: [variant],
      selected: ['core-chat'],
      registry,
    })
  ).toThrow('unavailable');
  expect(() =>
    renderEffectiveModuleConfiguration({
      configurations: [base, base],
      selected: ['core-base'],
      registry,
    })
  ).toThrow('Duplicate');
  expect(() =>
    renderEffectiveModuleConfiguration({
      configurations: [base, variant],
      selected: ['core-base', 'core-chat'],
      registry: registry.map((entry) =>
        entry.id === 'core-base' ? { ...entry, requires: ['core-chat'] } : entry
      ),
    })
  ).toThrow('Cyclic');
});
it.each([
  { secret: 'must not serialize unknown settings' },
  { jobs: [{ name: 'start', from: 'https://example.invalid/worker' }] },
  { serverInit: [{ from: '@/config/start', name: 'bad();' }] },
  { schema: ['@/config/../escape'] },
  { databaseMigrations: [{ id: '0001_x', sha256: 'bad', bytes: 1 }] },
  { projectFiles: ['../outside.ts'] },
])('refuses invalid effective data: %j', (change) =>
  expect(() =>
    parseEffectiveModuleConfigurations([{ ...base, ...change }])
  ).toThrow()
);
function snapshot(
  rootExport: string,
  extra: SnapshotFile[] = []
): SnapshotFile[] {
  return [
    {
      path: 'indigo.config.ts',
      content: Buffer.from(rootExport),
      executable: false,
    },
    {
      path: 'src/core-base/module.config.ts',
      content: Buffer.from('export default ' + JSON.stringify(base)),
      executable: false,
    },
    {
      path: 'src/core-chat/module.config.ts',
      content: Buffer.from(
        'export default ' + JSON.stringify(config('core-chat'))
      ),
      executable: false,
    },
    {
      path: 'tsconfig.json',
      content: Buffer.from(
        JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
      ),
      executable: false,
    },
    ...extra,
  ];
}
it('reads the captured root overrides and baseline metadata in a fresh process without importing startup code', () => {
  const root = process.cwd();
  const capture = readEffectiveModuleConfigurations(
    root,
    snapshot(
      "import base from './src/core-base/module.config'; import chat from './src/core-chat/module.config'; export default [base,{...chat,serverInit:[{from:'@/config/start',name:'initialize'}]}]",
      [
        {
          path: 'src/config/start.ts',
          content: Buffer.from(
            "throw new Error('Startup was executed while reading metadata')"
          ),
          executable: false,
        },
      ]
    ),
    registry
  );
  expect(capture.installed[1]?.serverInit).toEqual([
    { from: '@/config/start', name: 'initialize' },
  ]);
  expect(capture.available[1]?.serverInit).toEqual([]);
});
it('uses the snapshot rather than live source or a previous module import cache', () => {
  const first = snapshot(
    'export default [' +
      JSON.stringify({
        ...base,
        navItems: [
          { groupId: 'test', name: 'captured-one', href: '/one', icon: 'Home' },
        ],
      }) +
      ']'
  );
  const second = snapshot(
    'export default [' +
      JSON.stringify({
        ...base,
        navItems: [
          { groupId: 'test', name: 'captured-two', href: '/two', icon: 'Home' },
        ],
      }) +
      ']'
  );
  expect(
    readEffectiveModuleConfigurations(process.cwd(), first, registry)
      .installed[0]?.navItems[0]?.name
  ).toBe('captured-one');
  expect(
    readEffectiveModuleConfigurations(process.cwd(), second, registry)
      .installed[0]?.navItems[0]?.name
  ).toBe('captured-two');
});
it('does not inherit application secrets or runtime injection into configuration evaluation', () => {
  const previous = process.env.EFFECTIVE_CONFIG_SYNTHETIC_SECRET;
  process.env.EFFECTIVE_CONFIG_SYNTHETIC_SECRET = 'synthetic marker';
  try {
    const files = snapshot(
      "import base from './src/core-base/module.config'; if(process.env.EFFECTIVE_CONFIG_SYNTHETIC_SECRET)throw new Error('inherited secret');export default [base]"
    );
    expect(
      readEffectiveModuleConfigurations(process.cwd(), files, registry)
        .installed
    ).toEqual([base]);
  } finally {
    if (previous === undefined)
      delete process.env.EFFECTIVE_CONFIG_SYNTHETIC_SECRET;
    else process.env.EFFECTIVE_CONFIG_SYNTHETIC_SECRET = previous;
  }
});
it.each([
  'export default [{...base,hiddenFunction:()=>{}}]',
  'export default [{...base,get schema(){return []}}]',
  'export default [{...base,big:1n}]',
  'export default [{...base,extra:undefined}]',
  'const value={...base};value.self=value;export default [value]',
  'export default [{...base,serverInit:new Array(2)}]',
])('rejects lossy runtime metadata before serialization: %s', (body) => {
  expect(() =>
    readEffectiveModuleConfigurations(
      process.cwd(),
      snapshot("import base from './src/core-base/module.config';" + body),
      registry
    )
  ).toThrow('evaluation failed');
});
it('passes effective configuration through physical source selection while preserving the paid access gate', () => {
  const files = snapshot('export default []');
  const manifests = [base, variant];
  const args = {
    files,
    registry,
    manifests,
    integrations: [],
    configurations: [variant, base],
  };
  const selected = prepareLocalPreviewProfile({
    ...args,
    profile: {
      name: 'paid',
      modules: ['core-chat'],
      availablePaidModules: ['core-chat'],
    },
  });
  expect(evaluate(selected.files.at(-1)?.content.toString() ?? '')).toEqual([
    base,
    variant,
  ]);
  expect(() =>
    prepareLocalPreviewProfile({
      ...args,
      profile: {
        name: 'free',
        modules: ['core-chat'],
        availablePaidModules: [],
      },
    })
  ).toThrow('Paid module unavailable');
});

it('validates captured integration files and non-code asset bytes instead of the live root', () => {
  const asset = Buffer.from('captured asset'),
    hash = createHash('sha256').update(asset).digest('hex');
  const integration = {
    id: 'private-base',
    requires: ['core-base'],
    projectFiles: ['config/private.ts'],
    projectAssets: [
      { path: 'config/private.txt', sha256: hash, bytes: asset.length },
    ],
  };
  const extra: SnapshotFile[] = [
    {
      path: 'indigo.project.json',
      content: Buffer.from(
        JSON.stringify({ formatVersion: 1, integrations: [integration] })
      ),
      executable: false,
    },
    {
      path: 'src/config/private.ts',
      content: Buffer.from('export const captured = true;'),
      executable: false,
    },
    { path: 'src/config/private.txt', content: asset, executable: false },
  ];
  const captured = readEffectiveModuleConfigurations(
    process.cwd(),
    snapshot(
      "import base from './src/core-base/module.config';export default [base]",
      extra
    ),
    registry
  );
  expect(captured.integrations).toEqual([integration]);
  expect(() =>
    readEffectiveModuleConfigurations(
      process.cwd(),
      snapshot(
        "import base from './src/core-base/module.config';export default [base]",
        extra.map((file) =>
          file.path.endsWith('.txt')
            ? { ...file, content: Buffer.from('tampered asset') }
            : file
        )
      ),
      registry
    )
  ).toThrow('hash mismatch');
});
it('retains original paid wrapper ownership when an effective config removes its projectFiles declaration', () => {
  const files = snapshot(
    "import base from './src/core-base/module.config';import chat from './src/core-chat/module.config';export default [base,{...chat,projectFiles:[]}]"
  );
  const baseline = files.find(
    (file) => file.path === 'src/core-chat/module.config.ts'
  );
  if (!baseline) throw new Error('Missing synthetic baseline');
  baseline.content = Buffer.from(
    'export default ' +
      JSON.stringify(
        config('core-chat', { projectFiles: ['app/private-chat.tsx'] })
      )
  );
  files.push({
    path: 'src/app/private-chat.tsx',
    content: Buffer.from('export const paid = true;'),
    executable: false,
  });
  const captured = readEffectiveModuleConfigurations(
    process.cwd(),
    files,
    registry
  );
  expect(
    captured.manifests.find((module) => module.id === 'core-chat')?.projectFiles
  ).toContain('app/private-chat.tsx');
  const free = prepareLocalPreviewProfile({
    files,
    profile: { name: 'free', modules: [], availablePaidModules: [] },
    registry,
    manifests: captured.manifests,
    integrations: captured.integrations,
    configurations: captured.configurations,
  });
  expect(
    free.files.some((file) => file.path === 'src/app/private-chat.tsx')
  ).toBe(false);
});

it('exports the complete module contract even when a selected profile omits every optional field', () => {
  const rendered = renderEffectiveModuleConfiguration({
    configurations: [base],
    selected: ['core-base'],
    registry,
  });
  const text =
    rendered.replace(
      /^import type[^\n]+\n/,
      'interface ModuleConfig { id: string; microphoneRoutes?: string[]; [key: string]: unknown }\n'
    ) +
    "\nimport selectedModules from './config'; for (const module of selectedModules) { module.microphoneRoutes?.map(route => route.toLowerCase()); }\n";
  const directory = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-effective-types-'))
  );
  try {
    const path = join(directory, 'config.ts');
    writeFileSync(path, text);
    const program = ts.createProgram([path], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    });
    expect(
      ts
        .getPreEmitDiagnostics(program)
        .map((item) => ts.flattenDiagnosticMessageText(item.messageText, '\n'))
    ).toEqual([]);
  } finally {
    if (
      dirname(directory) !== realpathSync(tmpdir()) ||
      !basename(directory).startsWith('indigo-effective-types-')
    )
      throw new Error('Unexpected type fixture cleanup path');
    rmSync(directory, { recursive: true, force: true });
  }
});

it('adds explicit community verification only to selected chat without rewriting module data', () => {
  const label = 'export default modules;';
  const chat = {
    ...variant,
    pageWidgets: [
      { slot: label, name: 'CommunityLink', from: '@/core-chat/widget' },
    ],
  };
  const input = {
    configurations: [chat, base],
    selected: ['core-chat', 'core-base'],
    registry,
    communityVerification: true,
  };
  const rendered = renderEffectiveModuleConfiguration(input);
  expect(rendered).toContain(JSON.stringify(label));
  expect(rendered).toContain(
    "export default modules.map(m => m.id === 'core-chat' ? withCommunityIntentGuard(withChatCommunity(m)) : m)"
  );
  expect(() =>
    renderEffectiveModuleConfiguration({ ...input, selected: ['core-base'] })
  ).toThrow('requires selected chat');
  expect(
    renderEffectiveModuleConfiguration({
      ...input,
      communityVerification: false,
    })
  ).not.toContain('withChatCommunity');
});

it('reuses the launching Bun for configuration capture when PATH has no Bun', () => {
  const script = `
   import {readEffectiveModuleConfigurations} from './scripts/indigo/effective-module-config.ts';
   const files=[{path:'indigo.config.ts',content:Buffer.from('export default []'),executable:false}];
   process.env.PATH='';
   const result=readEffectiveModuleConfigurations(process.cwd(),files,[]);
   process.stdout.write(JSON.stringify(result.installed));
 `;
  const child = spawnSync(
    'bun',
    ['--no-env-file', '--no-install', '-e', script],
    {
      cwd: process.cwd(),
      env: sourceVerificationEnvironment(process.env),
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    }
  );
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toBe('[]');
}, 35000);
