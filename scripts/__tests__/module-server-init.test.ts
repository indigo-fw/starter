// @vitest-environment node
import type { ModuleServerInitializer } from '../../src/core/lib/module/module-config';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  moduleServerInitializerLabel,
  readModuleServerInitializerPaths,
  renderModuleServerInitializers,
} from '../indigo/module-server-init';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const modules = (serverInit: ModuleServerInitializer[]) => [
  { id: 'core-docs', serverInit },
];
it('preserves legacy import output and makes named calls explicit in declaration order', () => {
  expect(
    renderModuleServerInitializers(modules(['@/config/deps/legacy']))
  ).toBe(
    "  try { await import('@/config/deps/legacy'); } catch (e) { console.error('[module:deps] init failed:', e); throw e; }"
  );
  const result = renderModuleServerInitializers(
    modules([
      '@/config/deps/legacy',
      { from: '@/config/deps/delayed', name: 'initialize' },
      '@/config/deps/after',
    ])
  );
  expect(result).toContain(
    "const { initialize: initialize1 } = await import('@/config/deps/delayed'); await initialize1();"
  );
  expect(result.indexOf('legacy')).toBeLessThan(result.indexOf('delayed'));
  expect(result.indexOf('delayed')).toBeLessThan(result.indexOf('after'));
  expect(
    moduleServerInitializerLabel({
      from: '@/config/deps/delayed',
      name: 'initialize',
    })
  ).toBe('delayed:initialize');
  expect(moduleServerInitializerLabel('@/core-docs/register')).toBe('register');
});
it.each([
  { from: '@/config/deps/x', name: 'bad();' },
  { from: '@/config/deps/x', name: 'constructor' },
  { from: '@/config/deps/x', name: '__proto__' },
  { from: '@/config/deps/x', name: '' },
  { from: '@/config/deps/x', name: 'a'.repeat(129) },
  { from: '@/config/deps/x', name: 'init', extra: true },
  { from: '@/config/deps/x' },
  { from: '@/config/../escape', name: 'init' },
  { from: '@/config//x', name: 'init' },
  { from: "@/config/a'bad", name: 'init' },
  { from: '@/config/a\nbad', name: 'init' },
  { from: 'https://example.invalid/init', name: 'init' },
  null,
])('refuses malformed startup metadata before rendering: %j', (value) => {
  const invalid: unknown = value;
  // @ts-expect-error Runtime config can be malformed JavaScript; validation must not rely on static types.
  expect(() => renderModuleServerInitializers(modules([invalid]))).toThrow(
    'Invalid module server initializer'
  );
});
it('doctor reads literal paths without interpreting names, comments, or string contents as code', () => {
  expect(
    readModuleServerInitializerPaths(`const m = { serverInit: [
    '@/config/deps/legacy',
    { from: "@/config/deps/delayed", name: 'initialize' },
    // '@/config/deps/unused'
  ] };`)
  ).toEqual(['@/config/deps/legacy', '@/config/deps/delayed']);
});

function fixture(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'indigo-module-init-'));
  try {
    run(root);
  } finally {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-module-init-')
    )
      throw new Error('Unexpected module initializer fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
function file(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
function sync(root: string, ...args: string[]) {
  return spawnSync(
    'bun',
    [
      '--no-env-file',
      '--no-install',
      'run',
      resolve('scripts/sync-modules.ts'),
      ...args,
    ],
    {
      cwd: root,
      env: sourceVerificationEnvironment(process.env),
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    }
  );
}
function setup(
  root: string,
  options: {
    reject?: boolean;
    legacyReject?: boolean;
    exportBody?: string;
  } = {}
) {
  cpSync(resolve('src/core/database'), join(root, 'src/core/database'), {
    recursive: true,
  });
  file(
    root,
    'tsconfig.json',
    JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
  );
  file(
    root,
    'indigo.config.ts',
    `export default [{ id: 'core-docs', routers: [], schema: [], jobs: [{name:'startWorker',from:'@/config/deps/worker'}], layoutWidgets:[],seed:[],pageWidgets:[],navItems:[],projectFiles:[],serverInit:[
    '@/config/deps/legacy', {from:'@/config/deps/delayed',name:'initialize'}, '@/config/deps/after'
  ] }];`
  );
  const events = `const state = globalThis as unknown as { events: string[]; initialized?: boolean };`;
  file(
    root,
    'src/config/deps/legacy.ts',
    `export {}; ${events} state.events.push('legacy:import'); ${options.legacyReject ? "throw new Error('synthetic import failure');" : ''}`
  );
  file(
    root,
    'src/config/deps/delayed.ts',
    `${events} state.events.push('delayed:import'); ${options.exportBody ?? `export async function initialize() { state.events.push('delayed:start'); await new Promise(resolve => setTimeout(resolve, 5)); ${options.reject ? "throw new Error('synthetic initialization failure');" : ''} state.initialized = true; state.events.push('delayed:end'); }`}`
  );
  file(
    root,
    'src/config/deps/after.ts',
    `export {}; ${events} if (!state.initialized) throw new Error('initialization was not awaited'); state.events.push('after:import');`
  );
  file(
    root,
    'src/config/deps/worker.ts',
    `${events} state.events.push('worker:import'); export function startWorker() { state.events.push('worker:start'); }`
  );
  file(
    root,
    'src/core/lib/module/database-readiness.ts',
    `${events} export async function requireModuleDatabaseReady(..._args: unknown[]) { state.events.push('database:ready'); }`
  );
  file(
    root,
    'src/core/lib/infra/worker-selection.ts',
    `export const WorkerGroup = {ALL:'all'} as const; export type ModuleWorkerSelection = 'all'; export function assertModuleWorkerSelection(..._args:unknown[]) {} export function shouldStartModuleWorker(..._args:unknown[]) { return true; }`
  );
  const result = sync(root);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}
function execute(root: string, twice = false) {
  file(
    root,
    'driver.ts',
    `import {initModuleDeps,startModuleWorkers} from './src/generated/module-server';
    const state = {events:[] as string[]}; Object.assign(globalThis,state);
    try { await initModuleDeps(); ${twice ? 'await initModuleDeps();' : ''} await startModuleWorkers(); console.log(JSON.stringify({events:state.events})); }
    catch(error) { console.log(JSON.stringify({events:state.events,error:error instanceof Error?error.message:String(error)})); process.exitCode=1; }`
  );
  return spawnSync(
    'bun',
    ['--no-env-file', '--no-install', 'run', join(root, 'driver.ts')],
    {
      cwd: root,
      env: sourceVerificationEnvironment(process.env),
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    }
  );
}
it('executes the actual sync output and awaits asynchronous setup before later imports and workers', () =>
  fixture((root) => {
    setup(root);
    const result = execute(root);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      events: [
        'database:ready',
        'legacy:import',
        'delayed:import',
        'delayed:start',
        'delayed:end',
        'after:import',
        'database:ready',
        'worker:import',
        'worker:start',
      ],
    });
  }));
it('does not mistake the dynamic import cache for completion of a named initializer', () =>
  fixture((root) => {
    setup(root);
    const result = execute(root, true);
    expect(result.status, result.stderr).toBe(0);
    const { events } = JSON.parse(result.stdout) as { events: string[] };
    expect(events.filter((value) => value === 'delayed:import')).toHaveLength(
      1
    );
    expect(events.filter((value) => value === 'delayed:end')).toHaveLength(2);
    expect(events.indexOf('worker:start')).toBeGreaterThan(
      events.lastIndexOf('delayed:end')
    );
  }));
it.each([
  { reject: true },
  { legacyReject: true },
  { exportBody: 'export const initialize = 4;' },
  { exportBody: 'export const wrongName = 4;' },
])(
  'propagates startup failure and prevents later imports and worker starts: %j',
  (options) =>
    fixture((root) => {
      setup(root, options);
      const result = execute(root);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      const body = JSON.parse(result.stdout) as {
        events: string[];
        error: string;
      };
      expect(body.error).toBeTruthy();
      expect(body.events).not.toContain('after:import');
      expect(body.events).not.toContain('worker:import');
      expect(body.events).not.toContain('worker:start');
    })
);
it.each([
  { body: 'export const wrongName = 4;', code: 2339 },
  { body: 'export const initialize = 4;', code: 2349 },
  {
    body: 'export function initialize(required: string) { return required; }',
    code: 2554,
  },
])(
  'keeps named initializer signatures statically checked: %j',
  ({ body, code }) =>
    fixture((root) => {
      file(root, 'init.ts', body);
      const rendered = renderModuleServerInitializers(
        modules([{ from: '@/init', name: 'initialize' }])
      ).replace("'@/init'", "'./init'");
      file(
        root,
        'check.ts',
        `export async function initializeModules() { ${rendered} }`
      );
      const program = ts.createProgram([join(root, 'check.ts')], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      });
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(
        diagnostics.some((item) => item.code === code),
        diagnostics
          .map((item) =>
            ts.flattenDiagnosticMessageText(item.messageText, '\n')
          )
          .join('\n')
      ).toBe(true);
    })
);
it('rejects bad initializer metadata before changing existing generated files', () =>
  fixture((root) => {
    file(
      root,
      'indigo.config.ts',
      `export default [{id:'core-docs',projectFiles:[],serverInit:[{from:'@/config/deps/x',name:'bad();'}]}];`
    );
    file(root, 'src/generated/module-server.ts', 'existing startup');
    file(root, 'src/generated/module-routers.ts', 'existing routers');
    const result = sync(root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Invalid module server initializer export');
    expect(
      readFileSync(join(root, 'src/generated/module-server.ts'), 'utf8')
    ).toBe('existing startup');
    expect(
      readFileSync(join(root, 'src/generated/module-routers.ts'), 'utf8')
    ).toBe('existing routers');
    expect(existsSync(join(root, 'src/generated/module-database.ts'))).toBe(
      false
    );
  }));

it('checks generated wiring, worker declarations and procedure docs without writing', () => {
  fixture((root) => {
    setup(root);
    const check = () => sync(root, '--check');
    const before = check();
    expect(before.status, before.stderr).toBe(0);
    const out = 'src/generated/';
    for (const name of [
      'module-worker-definitions.ts',
      'procedure-docs.ts',
      'module-server.ts',
    ])
      file(root, out + name, 'synthetic drift\n');
    const drift = check();
    expect(drift.status).toBe(1);
    for (const name of [
      'module-worker-definitions.ts',
      'procedure-docs.ts',
      'module-server.ts',
    ]) {
      expect(drift.stderr).toContain(name);
      expect(readFileSync(join(root, out, name), 'utf8')).toBe(
        'synthetic drift\n'
      );
    }
    const generated = resolve(root, out);
    if (
      dirname(generated) !== resolve(root, 'src') ||
      basename(generated) !== 'generated'
    )
      throw Error('Invalid synthetic output');
    rmSync(generated, { recursive: true });
    const missing = check();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('module-database.ts');
    expect(existsSync(generated)).toBe(false);
  });
}, 90_000);
