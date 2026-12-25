import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import { sourceVerificationEnvironment } from './module-profile';
import { renderModuleServerInitializers } from './module-server-init';
import {
  readProjectIntegrations,
  validateProjectIntegrations,
} from './project-integrations';
import type { ModuleRegistryEntry } from './registry';
import { type SnapshotFile, assertSnapshotPath } from './source-snapshot';
import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';

const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[$A-Z_a-z][$\w]*$/);
const path = z
  .string()
  .min(3)
  .max(512)
  .regex(/^@\/[A-Za-z0-9_$/.-]+$/)
  .refine((value) =>
    value
      .slice(2)
      .split('/')
      .every((part) => !!part && part !== '.' && part !== '..')
  );
const text = z.string().max(4000);
const reference = z.object({ name: identifier, from: path }).strict();
const fields = {
  id: z
    .string()
    .max(80)
    .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/),
  category: z.enum(['primitive', 'product']),
  microphoneRoutes: z.array(z.string().min(1).max(512)).max(128).optional(),
  routers: z.array(reference.extend({ key: identifier }).strict()).max(256),
  schema: z.array(path).max(256),
  databaseMigrations: z
    .array(
      z
        .object({
          id: z
            .string()
            .max(80)
            .regex(/^[0-9]{4}_[a-z][a-z0-9_]*$/),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          bytes: z
            .number()
            .int()
            .min(1)
            .max(2 * 1024 * 1024),
        })
        .strict()
    )
    .max(64)
    .optional(),
  serverInit: z.array(z.union([path, reference])).max(256),
  jobs: z
    .array(
      reference
        .extend({
          workerGroup: z.enum(['generation', 'background']).optional(),
        })
        .strict()
    )
    .max(256),
  layoutWidgets: z
    .array(
      reference
        .extend({
          consentCategory: z.string().min(1).max(100).optional(),
          slot: z.enum(['layout', 'header']).optional(),
        })
        .strict()
    )
    .max(256),
  seed: z
    .array(
      reference
        .extend({ label: text, hasDataCheck: identifier.optional() })
        .strict()
    )
    .max(256),
  pageWidgets: z
    .array(reference.extend({ slot: z.string().min(1).max(128) }).strict())
    .max(256),
  navItems: z
    .array(
      z
        .object({
          groupId: z.string().min(1).max(128),
          name: text,
          href: z.string().min(1).max(512),
          icon: identifier,
        })
        .strict()
    )
    .max(256),
  dashboardWidgets: z
    .array(
      reference
        .extend({
          id: z.string().min(1).max(128),
          label: text,
          colSpan: z.number().int(),
          minSpan: z.number().int(),
          maxSpan: z.number().int(),
          defaultVisible: z.boolean(),
        })
        .strict()
    )
    .max(256)
    .optional(),
  sitemapFetchers: z.array(reference).max(256).optional(),
  contentSlots: z
    .array(reference.extend({ slot: z.string().min(1).max(128) }).strict())
    .max(256)
    .optional(),
  overridableSchema: z
    .array(
      z.object({ name: z.string().min(1).max(128), modulePath: path }).strict()
    )
    .max(256)
    .optional(),
  projectFiles: z.array(z.string().min(1).max(512)).max(1024),
  mcpTools: z.array(reference).max(256).optional(),
  mcpInit: z.array(path).max(256).optional(),
} satisfies { [Key in keyof ModuleConfig]-?: z.ZodType<ModuleConfig[Key]> };
const configuration = z
  .object(fields)
  .strict() satisfies z.ZodType<ModuleConfig>;
const configurations = z.array(configuration).max(128);
const capture = z
  .object({ installed: configurations, available: configurations })
  .strict();
export type EffectiveModuleConfiguration = z.infer<typeof configuration>;

export function parseEffectiveModuleConfigurations(
  value: unknown
): EffectiveModuleConfiguration[] {
  const result = configurations.parse(value),
    ids = new Set<string>();
  for (const entry of result) {
    if (ids.has(entry.id))
      throw new Error('Duplicate effective module configuration');
    ids.add(entry.id);
    for (const file of entry.projectFiles) assertSnapshotPath(file);
  }
  renderModuleServerInitializers(result);
  return result;
}

/** Freeze the declarative result without retaining imports into omitted modules. */
export function renderEffectiveModuleConfiguration(input: {
  configurations: readonly ModuleConfig[];
  selected: readonly string[];
  registry: readonly ModuleRegistryEntry[];
  communityVerification?: boolean;
}): string {
  const configs = parseEffectiveModuleConfigurations(input.configurations);
  const known = new Map(input.registry.map((entry) => [entry.id, entry]));
  const selected = new Set(input.selected),
    byId = new Map(configs.map((config) => [config.id, config]));
  if (selected.size !== input.selected.length || selected.size > 128)
    throw new Error('Invalid selected module identities');
  for (const id of byId.keys())
    if (!known.has(id))
      throw new Error('Unknown effective module configuration');
  const result: EffectiveModuleConfiguration[] = [],
    done = new Set<string>(),
    visiting = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    if (visiting.has(id))
      throw new Error('Cyclic effective module startup dependency');
    const config = byId.get(id),
      entry = known.get(id);
    if (!config || !entry || !selected.has(id))
      throw new Error(
        'Selected module configuration or dependency is unavailable'
      );
    visiting.add(id);
    for (const dependency of entry.requires ?? []) visit(dependency);
    visiting.delete(id);
    done.add(id);
    result.push(config);
  }
  // Respect the owner's order wherever dependency ordering does not constrain it.
  for (const config of configs) if (selected.has(config.id)) visit(config.id);
  for (const id of selected) visit(id);
  function check(value: unknown): void {
    if (typeof value === 'string') {
      const moduleId = value.match(/^@\/(core-[a-z0-9-]+)(?:\/|$)/)?.[1];
      if (moduleId && !selected.has(moduleId))
        throw new Error('Effective configuration references an omitted module');
    } else if (Array.isArray(value)) for (const item of value) check(item);
    else if (value && typeof value === 'object')
      for (const item of Object.values(value)) check(item);
  }
  for (const config of result) check(config);
  if (input.communityVerification && !selected.has('core-chat'))
    throw new Error('Community verification requires selected chat');
  const communityImport = input.communityVerification
    ? 'import { withChatCommunity, withCommunityIntentGuard } from "./src/core-chat/lib/community/module";\n'
    : '';
  const exported = input.communityVerification
    ? "modules.map(m => m.id === 'core-chat' ? withCommunityIntentGuard(withChatCommunity(m)) : m)"
    : 'modules';
  return (
    communityImport +
    "import type { ModuleConfig } from '@/core/lib/module/module-config';\n\nconst modules: ModuleConfig[] = " +
    JSON.stringify(result, null, 2) +
    ';\n\nexport default ' +
    exported +
    ';\n'
  );
}

/** Evaluate captured code in a fresh process: no live-file races, import cache, .env, or registration imports. */
export function readEffectiveModuleConfigurations(
  root: string,
  files: readonly SnapshotFile[],
  registry: readonly ModuleRegistryEntry[]
) {
  const directory = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-effective-config-'))
  );
  const link = join(directory, 'node_modules');
  try {
    const paths = new Set<string>();
    let bytes = 0;
    if (files.length > 20000)
      throw new Error('Captured configuration source exceeds limits');
    for (const file of files) {
      assertSnapshotPath(file.path);
      const canonical = file.path.toLowerCase();
      if (paths.has(canonical))
        throw new Error('Duplicate captured configuration source');
      paths.add(canonical);
      bytes += file.content.length;
      if (file.content.length > 64 * 1024 * 1024 || bytes > 512 * 1024 * 1024)
        throw new Error('Captured configuration source exceeds limits');
      if (
        file.path.startsWith('node_modules/') ||
        file.path === '.indigo-effective-config-reader.mjs'
      )
        throw new Error('Reserved configuration capture path');
      const target = join(directory, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content, { flag: 'wx' });
    }
    if (!paths.has('indigo.config.ts'))
      throw new Error('Captured project module configuration is missing');
    const available = registry.filter((entry) =>
      paths.has('src/' + entry.id + '/module.config.ts')
    );
    symlinkSync(
      realpathSync(join(root, 'node_modules')),
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const reader = join(directory, '.indigo-effective-config-reader.mjs');
    writeFileSync(
      reader,
      `
const installed=(await import('./indigo.config.ts')).default;
const available=[];
for(const id of ${JSON.stringify(available.map((entry) => entry.id))}){
  const config=(await import('./src/'+id+'/module.config.ts')).default;
  if(config.id!==id)throw new Error('Module manifest identity mismatch');available.push(config);
}
const output={installed,available};let nodes=0;const stack=new WeakSet();
function jsonData(value,depth=0){
  if(++nodes>100000||depth>32)throw new Error('Module metadata exceeds capture limits');
  if(value===null||typeof value==='boolean')return;
  if(typeof value==='string'&&value.length<=65536)return;
  if(typeof value==='number'&&Number.isFinite(value))return;
  if(typeof value!=='object'||stack.has(value))throw new Error('Module configuration must contain only JSON data');
  if(!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)throw new Error('Module configuration must use plain data objects');
  stack.add(value);
  for(const key of Reflect.ownKeys(value)){
    if(Array.isArray(value)&&key==='length')continue;
    const descriptor=Object.getOwnPropertyDescriptor(value,key);
    if(typeof key!=='string'||!descriptor||!descriptor.enumerable||!('value' in descriptor))throw new Error('Module configuration cannot have accessors or hidden properties');
    jsonData(descriptor.value,depth+1);
  }
  if(Array.isArray(value))for(let i=0;i<value.length;i++)if(!Object.hasOwn(value,i))throw new Error('Sparse module configuration arrays are unavailable');
  stack.delete(value);
}
jsonData(output);process.stdout.write(JSON.stringify(output));
`,
      { flag: 'wx' }
    );
    // The CLI can be launched with a pinned Bun outside PATH. Vitest runs under Node.
    const child = spawnSync(
      process.versions.bun ? process.execPath : 'bun',
      ['--no-env-file', '--no-install', 'run', reader],
      {
        cwd: directory,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }
    );
    if (child.error || child.status !== 0)
      throw new Error(
        `Captured module configuration evaluation failed (exit ${child.status ?? 'unavailable'}, signal ${child.signal ?? 'none'})`,
        { cause: child.error }
      );
    const result = capture.parse(JSON.parse(child.stdout) as unknown);
    const installed = parseEffectiveModuleConfigurations(result.installed),
      defaults = parseEffectiveModuleConfigurations(result.available);
    const configurations = [
      ...installed,
      ...defaults.filter(
        (entry) => !installed.some((actual) => actual.id === entry.id)
      ),
    ];
    const manifests = configurations.map((entry) => ({
      id: entry.id,
      projectFiles: [
        ...new Set([
          ...entry.projectFiles,
          ...(defaults.find((base) => base.id === entry.id)?.projectFiles ??
            []),
        ]),
      ],
    }));
    const integrations = readProjectIntegrations(directory);
    validateProjectIntegrations(integrations, manifests, directory);
    return {
      installed,
      available: defaults,
      configurations,
      manifests,
      integrations,
    };
  } finally {
    const target = resolve(directory);
    if (
      dirname(target) !== realpathSync(tmpdir()) ||
      !basename(target).startsWith('indigo-effective-config-') ||
      lstatSync(target).isSymbolicLink()
    )
      throw new Error('Unexpected configuration capture cleanup path');
    try {
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink())
        unlinkSync(link);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  }
}
