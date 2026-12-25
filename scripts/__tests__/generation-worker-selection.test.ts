// @vitest-environment node
import {
  type ModuleWorkerDefinition,
  WorkerGroup,
  assertGenerationRedisUrl,
  assertModuleWorkerSelection,
  requireWorkerRedisReady,
  shouldStartModuleWorker,
} from '../../src/core/lib/infra/worker-selection';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  renderModuleWorkerDefinitions,
  renderModuleWorkerStartup,
} from '../indigo/module-workers';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';

const modules = [
  {
    id: 'core-chat',
    jobs: [
      {
        name: 'startGenerationWorker',
        from: '@/core-chat/jobs/generate',
        workerGroup: WorkerGroup.GENERATION,
      },
      { name: 'startCleanupWorker', from: '@/core-chat/jobs/cleanup' },
    ],
  },
];
const definitions: ModuleWorkerDefinition[] = [
  {
    moduleId: 'core-chat',
    name: 'startGenerationWorker',
    group: WorkerGroup.GENERATION,
  },
  {
    moduleId: 'core-chat',
    name: 'startCleanupWorker',
    group: WorkerGroup.BACKGROUND,
  },
];
it('preserves all workers by default and admits only explicit generation workers in that selection', () => {
  expect(() =>
    assertModuleWorkerSelection(WorkerGroup.ALL, definitions)
  ).not.toThrow();
  expect(() =>
    assertModuleWorkerSelection(WorkerGroup.GENERATION, definitions)
  ).not.toThrow();
  expect(
    definitions.filter((worker) =>
      shouldStartModuleWorker(WorkerGroup.ALL, worker.group)
    )
  ).toEqual(definitions);
  expect(
    definitions.filter((worker) =>
      shouldStartModuleWorker(WorkerGroup.GENERATION, worker.group)
    )
  ).toEqual([definitions[0]]);
});
it.each([
  '',
  'all,generation',
  'background',
  ' generation',
  'GENERATION',
  undefined,
  null,
])('refuses invalid workload %s before startup', (selection) => {
  expect(() => assertModuleWorkerSelection(selection, definitions)).toThrow(
    'Unknown module worker selection'
  );
});
it('refuses generation in free/empty profiles without inferring eligibility from worker or module names', () => {
  expect(() => assertModuleWorkerSelection(WorkerGroup.ALL, [])).not.toThrow();
  expect(() => assertModuleWorkerSelection(WorkerGroup.GENERATION, [])).toThrow(
    'requires an installed generation worker'
  );
  expect(() =>
    assertModuleWorkerSelection(WorkerGroup.GENERATION, [
      {
        ...definitions[1],
        moduleId: 'core-chat',
        name: 'startGenerationWorker',
        group: WorkerGroup.BACKGROUND,
      },
    ])
  ).toThrow('requires an installed generation worker');
});
it('rejects malformed generated metadata even for default startup', () => {
  const malformed = [
    { moduleId: 'core-chat', name: 'startWorker', group: 'unknown' },
  ] as unknown as ModuleWorkerDefinition[];
  expect(() => assertModuleWorkerSelection(WorkerGroup.ALL, malformed)).toThrow(
    'Invalid module worker group'
  );
});
it('emits inert metadata and preserves unclassified workers as background', () => {
  const output = renderModuleWorkerDefinitions(modules);
  expect(output).toContain('"group": "generation"');
  expect(output).toContain('"group": "background"');
  expect(output).not.toContain('await import');
  expect(output).not.toContain('@/core-chat/jobs');
  expect(renderModuleWorkerDefinitions([])).toContain('= [];');
});
it.each([
  [
    {
      id: 'core-chat',
      jobs: [{ name: 'bad;run', from: '@/core-chat/jobs/test' }],
    },
  ],
  [{ id: 'core-chat', jobs: [{ name: 'startWorker', from: '../../outside' }] }],
  [
    {
      id: 'core-chat',
      jobs: [{ name: 'startWorker', from: '@/core-chat/../outside' }],
    },
  ],
  [
    {
      id: 'core-chat',
      jobs: [{ name: 'startWorker', from: '@/core-chat/jobs/.env' }],
    },
  ],
])(
  'rejects malformed job declarations before emitting startup code %j',
  (declaration) => {
    expect(() => renderModuleWorkerStartup([declaration])).toThrow();
  }
);
it('rejects duplicate worker identities without preventing same-named exports from different modules', () => {
  expect(() => renderModuleWorkerStartup([modules[0], modules[0]])).toThrow(
    'Duplicate module worker entry'
  );
  expect(() =>
    renderModuleWorkerStartup([
      modules[0],
      { id: 'core-other', jobs: modules[0].jobs },
    ])
  ).not.toThrow();
});
function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'indigo-worker-selection-'));
  try {
    run(root);
  } finally {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-worker-selection-')
    )
      throw new Error('Unexpected worker fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
function execute(
  group: string | null,
  options: {
    noGeneration?: boolean;
    rejectGeneration?: boolean;
    rejectImport?: boolean;
  } = {}
) {
  let result = { status: null as number | null, stdout: '', stderr: '' };
  fixture((root) => {
    const chosen = options.noGeneration
      ? [{ id: 'core-chat', jobs: [modules[0].jobs[1]] }]
      : modules;
    for (const [name, from, fail] of [
      ['startGenerationWorker', 'generate', options.rejectGeneration],
      ['startCleanupWorker', 'cleanup', false],
    ] as const) {
      const directory = join(root, 'src/core-chat/jobs');
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, from + '.ts'),
        `const events = (globalThis as unknown as { workerEvents: string[] }).workerEvents; events.push('${from}:imported'); ${from === 'cleanup' && options.rejectImport ? "throw new Error('synthetic worker import failed');" : ''} export async function ${name}() { events.push('${from}:started'); ${fail ? "throw new Error('synthetic generation startup failed');" : ''} }`
      );
    }
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
    );
    const helper = pathToFileURL(
      resolve(__dirname, '../../src/core/lib/infra/worker-selection.ts')
    ).href;
    const metadata = renderModuleWorkerDefinitions(chosen).replace(
      "'@/core/lib/infra/worker-selection'",
      JSON.stringify(helper)
    );
    writeFileSync(join(root, 'module-worker-definitions.ts'), metadata);
    writeFileSync(
      join(root, 'driver.ts'),
      `import { WorkerGroup, assertModuleWorkerSelection, shouldStartModuleWorker, type ModuleWorkerSelection } from ${JSON.stringify(helper)};
import { MODULE_WORKER_DEFINITIONS } from './module-worker-definitions';
const events: string[] = []; (globalThis as unknown as { workerEvents: string[] }).workerEvents = events;
const MODULE_DATABASE_DEFINITIONS = [];
async function requireModuleDatabaseReady() { events.push('database-ready'); }
${renderModuleWorkerStartup(chosen)}
try { await startModuleWorkers(${group === null ? '' : JSON.stringify(group)}); console.log(JSON.stringify({ events })); }
catch (error) { console.log(JSON.stringify({ events, error: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; }
`
    );
    const child = spawnSync(
      'bun',
      ['--no-env-file', '--no-install', join(root, 'driver.ts')],
      {
        cwd: root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(child.error).toBeUndefined();
    result = {
      status: child.status,
      stdout: child.stdout,
      stderr: child.stderr,
    };
  });
  return result;
}
it('executes the generated generation startup without importing a background worker', () => {
  const result = execute(WorkerGroup.GENERATION);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    events: ['database-ready', 'generate:imported', 'generate:started'],
  });
});
it('preserves the legacy import barrier and worker start order', () => {
  const result = execute(null);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    events: [
      'database-ready',
      'generate:imported',
      'cleanup:imported',
      'generate:started',
      'cleanup:started',
    ],
  });
});
it('refuses empty/invalid generated selections before database readiness or module imports', () => {
  for (const result of [
    execute(WorkerGroup.GENERATION, { noGeneration: true }),
    execute('unknown'),
  ]) {
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout) as { events: string[] }).toMatchObject({
      events: [],
    });
  }
});
it('propagates an asynchronous worker startup failure rather than reporting readiness or starting following workers', () => {
  const result = execute(null, { rejectGeneration: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    events: [
      'database-ready',
      'generate:imported',
      'cleanup:imported',
      'generate:started',
    ],
    error: 'synthetic generation startup failed',
  });
});
it('normal sync generates worker metadata alongside startup without dropping the init readiness gate', () => {
  const sync = readFileSync(resolve(__dirname, '../sync-modules.ts'), 'utf8');
  expect(sync).toContain("'module-worker-definitions.ts'");
  expect(sync).toContain('renderModuleWorkerStartup(modules)');
  expect(sync).toContain(
    'await requireModuleDatabaseReady(process.cwd(), MODULE_DATABASE_DEFINITIONS)'
  );
});

class RedisProbe extends EventEmitter {
  status = 'connecting';
  ping = vi.fn(async (): Promise<unknown> => 'PONG');
  eval = vi.fn(async (): Promise<unknown> => 0);
}
it.each([
  'redis://127.0.0.1:6379/0',
  'rediss://user:password@example.test:6380/1',
])('accepts a configured generation Redis URL %s', (value) => {
  expect(() => assertGenerationRedisUrl(value)).not.toThrow();
});
it.each([undefined, null, '', 'https://example.test', 'redis:', 'not a URL'])(
  'refuses missing/invalid generation Redis without leaking credentials %s',
  (value) => {
    expect(() => assertGenerationRedisUrl(value)).toThrow(
      'requires a valid REDIS_URL'
    );
  }
);
it('waits for ready and PONG, preserving other client listeners and removing its own', async () => {
  const client = new RedisProbe();
  const other = () => undefined;
  client.on('error', other);
  const pending = requireWorkerRedisReady(client);
  expect(client.ping).not.toHaveBeenCalled();
  client.status = 'ready';
  client.emit('ready');
  await pending;
  expect(client.ping).toHaveBeenCalledTimes(1);
  expect(client.listenerCount('ready')).toBe(0);
  expect(client.listenerCount('end')).toBe(0);
  expect(client.listeners('error')).toEqual([other]);
});
it('accepts an already-ready client with exactly one ping', async () => {
  const client = new RedisProbe();
  client.status = 'ready';
  await requireWorkerRedisReady(client);
  expect(client.eval).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("redis.call('LREM', KEYS[1], -1, ARGV[1])"),
    1,
    expect.stringMatching(/:probe:[a-f0-9-]{36}$/),
    'fixture'
  );
  expect(client.ping).toHaveBeenCalledTimes(1);
  expect(client.eventNames()).toEqual([]);
});
it.each(['error', 'end'])(
  'rejects a disconnected generation Redis on %s before any ping',
  async (event) => {
    const client = new RedisProbe();
    const failure = expect(requireWorkerRedisReady(client)).rejects.toThrow(
      'readiness probe failed'
    );
    client.emit(event);
    await failure;
    expect(client.ping).not.toHaveBeenCalled();
    expect(client.eventNames()).toEqual([]);
  }
);
it('rejects wrong and rejected PONG replies with sanitized errors', async () => {
  for (const answer of ['NOT-PONG', new Error('private-credential-detail')]) {
    const client = new RedisProbe();
    client.status = 'ready';
    client.ping.mockImplementation(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    await expect(requireWorkerRedisReady(client)).rejects.toThrow(
      'Generation Redis readiness probe failed'
    );
    expect(client.eventNames()).toEqual([]);
  }
});
it('bounds connecting/stalled probes, clears timers/listeners and ignores late replies', async () => {
  vi.useFakeTimers();
  try {
    const client = new RedisProbe();
    const waiting = expect(requireWorkerRedisReady(client, 10)).rejects.toThrow(
      'readiness probe failed'
    );
    await vi.advanceTimersByTimeAsync(10);
    await waiting;
    expect(client.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    const stalled = new RedisProbe();
    stalled.status = 'ready';
    let complete: (value: unknown) => void = () => undefined;
    stalled.ping.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    const pending = expect(
      requireWorkerRedisReady(stalled, 10)
    ).rejects.toThrow('readiness probe failed');
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    complete('PONG');
    await Promise.resolve();
    expect(stalled.eval).not.toHaveBeenCalled();
    expect(stalled.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it('refuses absent clients and invalid probe deadlines without registering work', async () => {
  const client = new RedisProbe();
  await expect(requireWorkerRedisReady(null)).rejects.toThrow(
    'readiness is unavailable'
  );
  for (const timeout of [0, -1, 1.5, 30001])
    await expect(requireWorkerRedisReady(client, timeout)).rejects.toThrow(
      'readiness is unavailable'
    );
  expect(client.eventNames()).toEqual([]);
  expect(client.ping).not.toHaveBeenCalled();
});

it('starts no worker when a later selected worker module cannot import', () => {
  const result = execute(null, { rejectImport: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    events: ['database-ready', 'generate:imported', 'cleanup:imported'],
    error: 'synthetic worker import failed',
  });
});
it('never imports a broken background worker for a generation-only process', () => {
  const result = execute(WorkerGroup.GENERATION, { rejectImport: true });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    events: ['database-ready', 'generate:imported', 'generate:started'],
  });
});
it('propagates generation startup failure without loading unselected background modules', () => {
  const result = execute(WorkerGroup.GENERATION, { rejectGeneration: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    events: ['database-ready', 'generate:imported', 'generate:started'],
    error: 'synthetic generation startup failed',
  });
});

it.each([-1, 1, '0', null, new Error('private-detail')])(
  'refuses an unsafe or incompatible Redis completion result %s',
  async (reply) => {
    const client = new RedisProbe();
    client.status = 'ready';
    client.eval.mockImplementationOnce(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    await expect(requireWorkerRedisReady(client)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'BullMQ Redis completion probe failed',
    });
    expect(client.eventNames()).toEqual([]);
  }
);
it('bounds a stalled completion command within the original timeout', async () => {
  vi.useFakeTimers();
  try {
    const client = new RedisProbe();
    client.status = 'ready';
    client.eval.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = expect(requireWorkerRedisReady(client, 10)).rejects.toThrow(
      'completion probe failed'
    );
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(client.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
