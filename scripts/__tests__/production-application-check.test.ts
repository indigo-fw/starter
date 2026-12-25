// @vitest-environment node
import { localPreviewFontFixture } from '../indigo/local-application-preview';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  checkAccountDownload,
  checkAccountPreview,
  checkAccountSummaries,
  parseProductionApplicationArgs,
  verifyPreviewSocket,
} from '../verify-production-application';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';

it('requires explicit opt-in and defaults to API-only verification', () => {
  expect(
    parseProductionApplicationArgs([
      '--run',
      '--artifacts=/owned/.agent-tmp/check',
    ])
  ).toEqual({ artifacts: '/owned/.agent-tmp/check', serverRole: 'api' });
  expect(
    parseProductionApplicationArgs([
      '--server-role=all',
      '--artifacts=/owned/.agent-tmp/check',
      '--run',
    ])
  ).toEqual({ artifacts: '/owned/.agent-tmp/check', serverRole: 'all' });
  expect(parseProductionApplicationArgs(['--help'])).toBeNull();
});
it.each([
  [],
  ['--artifacts=/owned/.agent-tmp/check'],
  ['--run'],
  ['--run', '--artifacts='],
  ['--run', '--run', '--artifacts=/owned/.agent-tmp/check'],
  ['--run', '--artifacts=a', '--artifacts=b'],
  ['--run', '--artifacts=a', '--server-role=all', '--server-role=api'],
  ['--run', '--artifacts=a', '--server-role=worker'],
  ['--run', '--artifacts=a', '--help'],
  ['--run', '--artifacts=a', '--deploy'],
  ['--run', '--artifacts=a', '--compiled-runtime', '--compiled-runtime'],
  ['--run', '--artifacts=a', '--compiled-runtime=false'],
  ['--run', '--artifacts=a', '--build-heap-mib=4095'],
  ['--run', '--artifacts=a', '--build-heap-mib=8193'],
  ['--run', '--artifacts=a', '--build-heap-mib=6144.0'],
  ['--run', '--artifacts=a', '--build-heap-mib=6144 --require=injected.js'],
  ['--run', '--artifacts=a', '--build-heap-mib=6144', '--build-heap-mib=6144'],
  ['--run', '--artifacts=' + 'a'.repeat(4097)],
])(
  'refuses ambiguous/unsupported arguments before any build or database access: %j',
  (...args) => {
    expect(() => parseProductionApplicationArgs(args)).toThrow();
  }
);
it('prints native CLI help without connecting to a database or building', () => {
  const child = spawnSync(
    'bun',
    [
      '--no-install',
      'run',
      'scripts/verify-production-application.ts',
      '--help',
    ],
    {
      cwd: process.cwd(),
      env: sourceVerificationEnvironment(process.env),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    }
  );
  expect(child.status).toBe(0);
  expect(child.stdout).toContain('never a deployment');
  expect(child.stderr).toBe('');
});

it('accepts only one nonempty bounded external dependency selector', () => {
  expect(
    parseProductionApplicationArgs([
      '--run',
      '--artifacts=/owned/.agent-tmp/check',
      '--dependencies=/owned/install/node_modules',
      '--server-role=all',
    ])
  ).toEqual({
    artifacts: '/owned/.agent-tmp/check',
    serverRole: 'all',
    dependencyRoot: '/owned/install/node_modules',
  });
  for (const args of [
    ['--dependencies='],
    ['--dependencies=' + 'a'.repeat(4097)],
    ['--dependencies=a', '--dependencies=b'],
  ])
    expect(() =>
      parseProductionApplicationArgs(['--run', '--artifacts=a', ...args])
    ).toThrow();
});

it('requires a paired bounded profile file and SHA-256 before any file, build or SQL access', () => {
  const base = ['--run', '--artifacts=/owned/.agent-tmp/check'],
    file = '--source-profile=/owned/profile.json',
    hash = '--source-profile-sha256=' + 'a'.repeat(64);
  expect(
    parseProductionApplicationArgs([
      ...base,
      file,
      hash,
      '--dependencies=/owned/node_modules',
      '--server-role=all',
      '--compiled-runtime',
      '--build-heap-mib=6144',
    ])
  ).toEqual({
    artifacts: '/owned/.agent-tmp/check',
    serverRole: 'all',
    compiledRuntime: true,
    buildHeapMiB: 6144,
    dependencyRoot: '/owned/node_modules',
    sourceProfileFile: '/owned/profile.json',
    sourceProfileSha256: 'a'.repeat(64),
  });
  for (const args of [
    [file],
    [hash],
    [file, hash, file],
    [file, hash, hash],
    ['--source-profile=', hash],
    [file, '--source-profile-sha256=no'],
    ['--source-profile=' + 'a'.repeat(4097), hash],
  ])
    expect(() => parseProductionApplicationArgs([...base, ...args])).toThrow();
});

it('confines the offline font fixture to opt-in production previews with fixed CSS', () => {
  const args = [
    '--run',
    '--artifacts=a',
    '--compiled-runtime',
    '--offline-fonts',
  ];
  expect(parseProductionApplicationArgs(args)?.offlineFonts).toBe(true);
  expect(() =>
    parseProductionApplicationArgs([...args, '--offline-fonts'])
  ).toThrow();
  expect(() =>
    parseProductionApplicationArgs([...args, '--offline-fonts=other'])
  ).toThrow();
  expect(localPreviewFontFixture(undefined, 'production')).toBeNull();
  expect(() => localPreviewFontFixture(true, 'development')).toThrow();
  expect(() => localPreviewFontFixture('file', 'production')).toThrow();
  const css = localPreviewFontFixture(true, 'production');
  expect(Object.keys(css ?? {})).toHaveLength(2);
  for (const value of Object.values(css ?? {})) {
    expect(value).toContain('local("Arial")');
    expect(value).not.toContain('url(');
  }
});

it('binds paired capture to the installed selection and one pinned compiler', () => {
  const base = ['--run', '--artifacts=a', '--compiled-runtime'];
  const hash = 'a'.repeat(64),
    pin = '--compiler-sha256=' + hash;
  expect(
    parseProductionApplicationArgs([...base, '--installed', pin])
  ).toMatchObject({ installed: true, compilerSha256: hash });
  expect(
    parseProductionApplicationArgs([...base, '--installed'])?.installed
  ).toBe(true);
  for (const args of [
    [pin],
    ['--installed', '--installed'],
    ['--installed', pin, pin],
    ['--installed', '--compiler-sha256=bad'],
    ['--installed', '--source-profile=x', '--source-profile-sha256=' + hash],
  ])
    expect(() => parseProductionApplicationArgs([...base, ...args])).toThrow();
  expect(() =>
    parseProductionApplicationArgs([
      '--run',
      '--artifacts=a',
      '--installed',
      pin,
    ])
  ).toThrow();
});

it('requires the exclusive installed API profile to check the detached package', () => {
  const base = [
    '--run',
    '--artifacts=/tmp/.agent-tmp/test',
    '--detached-runtime',
  ];
  const compiler = [
    '--installed',
    '--compiled-runtime',
    '--compiler-sha256=' + 'a'.repeat(64),
  ];
  expect(
    parseProductionApplicationArgs([
      ...base,
      ...compiler,
      '--offline-fonts',
      '--server-role=api',
      '--build-heap-mib=8192',
    ])
  ).toMatchObject({
    detachedRuntime: true,
    installed: true,
    compiledRuntime: true,
  });
  for (const extra of [
    [],
    compiler.slice(0, 2),
    [...compiler, '--dependencies=other'],
    [...compiler, '--server-role=all'],
    [...compiler, '--detached-runtime'],
  ])
    expect(() => parseProductionApplicationArgs([...base, ...extra])).toThrow();
});

it('requires a fresh anonymous socket greeting followed by pong', async () => {
  for (const bad of [
    'wss://localhost:12345/ws',
    'ws://example.org:12345/ws',
    'ws://localhost:12345/ws?x=y',
  ])
    expect(() => verifyPreviewSocket(bad)).toThrow(/local preview/);
  const messages: string[] = [];
  class Fake {
    onmessage?: (e: { data: string }) => void;
    constructor() {
      queueMicrotask(() => this.onmessage?.({ data: messages.shift() ?? '' }));
    }
    send(data: string) {
      expect(JSON.parse(data)).toEqual({ type: 'ping' });
      queueMicrotask(() => this.onmessage?.({ data: messages.shift() ?? '' }));
    }
    close() {}
  }
  const hello = '{"type":"connected","payload":{}}',
    pong = '{"type":"pong"}';
  vi.stubGlobal('WebSocket', Fake);
  try {
    const verify = () => verifyPreviewSocket('ws://localhost:12345/ws');
    messages.push(hello, pong);
    await expect(verify()).resolves.toBeUndefined();
    for (const input of [
      [pong],
      [hello, '{}'],
      ['{"type":"connected","payload":{"userId":"someone"}}'],
      ['unexpected'],
    ]) {
      messages.push(...input);
      await expect(verify()).rejects.toThrow(/socket failed/);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('only enables synthetic account checks in an explicitly pinned detached preview', () => {
  const base = [
    '--run',
    '--artifacts=/tmp/.agent-tmp/test',
    '--installed',
    '--compiled-runtime',
    '--compiler-sha256=' + 'a'.repeat(64),
    '--offline-fonts',
    '--server-role=api',
    '--build-heap-mib=8192',
  ];
  const args = [...base, '--detached-runtime', '--check-account'];
  expect(parseProductionApplicationArgs(args)?.checkAccount).toBe(true);
  expect(
    parseProductionApplicationArgs(args.slice(0, -1))?.checkAccount
  ).toBeUndefined();
  for (const bad of [
    [...base, '--check-account'],
    args.filter((x) => x !== '--offline-fonts'),
    [...args, '--check-account'],
    [...base, '--check-account=1'],
  ])
    expect(() => parseProductionApplicationArgs(bad)).toThrow();
});

it('rejects a wrong preview host, database, build or directory before account checks', () => {
  const root = resolve('temp', 'detached');
  const runtime = {
    root,
    baseUrl: 'http://localhost:50020',
    sourceManifestSha256: 'd'.repeat(64),
  };
  const owner = {
    sourceRoot: resolve('temp', 'app'),
    httpOrigin: runtime.baseUrl,
    sourceManifestSha256: runtime.sourceManifestSha256,
    formatVersion: 1,
    databaseName: 'indigo_test_application_' + '2'.repeat(32),
  };
  expect(() =>
    checkAccountPreview(runtime, owner, owner.databaseName)
  ).not.toThrow();
  for (const changed of [
    { formatVersion: 0 },
    { httpOrigin: 'http://localhost:50021' },
    { databaseName: 'postgres' },
    { sourceManifestSha256: 'a'.repeat(64) },
    { sourceRoot: resolve('other', 'app') },
  ])
    expect(() =>
      checkAccountPreview(runtime, { ...owner, ...changed }, owner.databaseName)
    ).toThrow();
  for (const baseUrl of [
    'https://localhost:50020',
    'http://localhost:50020@invalid',
    'http://localhost:50020/',
    'http://localhost:65536',
    'http://localhost:0',
    'http://example.test:50020',
  ])
    expect(() =>
      checkAccountPreview(
        { ...runtime, baseUrl },
        { ...owner, httpOrigin: baseUrl },
        owner.databaseName
      )
    ).toThrow();
  expect(() =>
    checkAccountPreview(
      runtime,
      owner,
      'indigo_test_application_' + '3'.repeat(32)
    )
  ).toThrow();
});

it('rejects incomplete or private summary responses without including their contents in the failure', () => {
  const org = '00000000-1111-4111-8111-000000000001';
  const ok = {
    getTokenBalance: { balance: 0, orgId: org },
    getSubscription: { planId: 'free', status: 'active' },
    getCustomerBillingState: { accountId: org, canManage: true },
  };
  expect(() => checkAccountSummaries(ok)).not.toThrow();
  for (const changed of [
    { getSubscription: {} },
    {
      getSubscription: { ...ok.getSubscription, providerCustomerId: 'opaque' },
    },
    { getTokenBalance: { ...ok.getTokenBalance, balance: 0.1 } },
    {
      getCustomerBillingState: {
        ...ok.getCustomerBillingState,
        accountId: 'other',
      },
    },
    {
      getCustomerBillingState: {
        ...ok.getCustomerBillingState,
        canManage: false,
      },
    },
    {
      getCustomerBillingState: {
        ...ok.getCustomerBillingState,
        subscription: { providerSubscriptionId: 'opaque' },
      },
    },
  ])
    expect(() => checkAccountSummaries({ ...ok, ...changed })).toThrow(
      /^Unexpected preview billing response$/
    );
});

it('checks private preview responses and rejects wrong owners, incomplete archives and stale downloads without printing account data', async () => {
  const owner = 'synthetic-owner',
    email = 'fixture@example.invalid';
  const headers = {
    'Cache-Control': 'private, no-store',
    'Content-Type': 'application/json',
    'Content-Disposition':
      'attachment; filename="gdpr-export-' + owner + '.json"',
  };
  const check = (body: unknown, denied = false) =>
    checkAccountDownload(
      new Response(JSON.stringify(body), { headers }),
      'json',
      owner,
      email,
      denied
    );
  await check({ user: { id: owner, email } });
  await checkAccountDownload(
    new Response(null, {
      status: 401,
      headers: { 'Cache-Control': 'private, no-store' },
    }),
    'json',
    owner,
    email,
    true
  );
  for (const invalid of [
    { user: { id: 'other', email } },
    { user: { id: owner, email, password: 'private' } },
    { user: { id: owner } },
  ])
    await expect(check(invalid)).rejects.toThrow(
      /^Unexpected preview account download$/
    );
  await expect(check({ user: { id: owner, email } }, true)).rejects.toThrow(
    /^Unexpected preview account download$/
  );
  await expect(
    checkAccountDownload(
      new Response('partial', {
        headers: {
          ...headers,
          'Content-Type': 'application/zip',
          'Content-Disposition':
            'attachment; filename="gdpr-export-' + owner + '.zip"',
          'Content-Length': '7',
        },
      }),
      'zip',
      owner,
      email,
      false
    )
  ).rejects.toThrow(/^Unexpected preview account download$/);
});
