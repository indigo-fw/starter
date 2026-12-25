/** Explicit local verification only; never prepares a deployment or touches an owner application database. */
import {
  type LocalApplicationPreview,
  localPreviewBuildHeapMiB,
  localPreviewServerRole,
  withLocalApplicationPreview,
} from './indigo/local-application-preview';
import { readLocalPreviewSourceProfile } from './indigo/local-preview-profile';
import { sourceVerificationEnvironment } from './indigo/module-profile';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const usage =
  'Use --run --artifacts=<absolute gitignored .agent-tmp directory> [--server-role=api|all] [--compiled-runtime] [--detached-runtime] [--offline-fonts] [--check-account] [--installed [--compiler-sha256=<SHA-256>]] [--build-heap-mib=4096..8192] [--dependencies=<canonical node_modules with matching manifest/locks>] [--source-profile=<absolute JSON> --source-profile-sha256=<SHA-256>]. TEST_DB_URL may name only a loopback postgres admin database. This builds/runs a disposable local production copy, never a deployment.';
export function parseProductionApplicationArgs(args: readonly string[]): {
  artifacts: string;
  serverRole: 'api' | 'all';
  compiledRuntime?: true;
  detachedRuntime?: true;
  checkAccount?: true;
  offlineFonts?: true;
  installed?: true;
  compilerSha256?: string;
  buildHeapMiB?: number;
  dependencyRoot?: string;
  sourceProfileFile?: string;
  sourceProfileSha256?: string;
} | null {
  if (args.length === 1 && args[0] === '--help') return null;
  if (
    args.length < 2 ||
    args.length > 10 ||
    args.filter((arg) => arg === '--run').length !== 1
  )
    throw new Error(usage);
  let artifacts: string | undefined,
    role: string | undefined,
    dependencyRoot: string | undefined,
    sourceProfileFile: string | undefined,
    sourceProfileSha256: string | undefined,
    buildHeapMiB: number | undefined;
  let checkAccount = false,
    detachedRuntime = false,
    compiledRuntime = false,
    offlineFonts = false,
    installed = false;
  let compilerSha256: string | undefined;
  for (const arg of args) {
    if (arg === '--run') continue;
    if (arg.startsWith('--artifacts=') && artifacts === undefined)
      artifacts = arg.slice('--artifacts='.length);
    else if (arg.startsWith('--server-role=') && role === undefined)
      role = arg.slice('--server-role='.length);
    else if (arg === '--detached-runtime' && !detachedRuntime)
      detachedRuntime = true;
    else if (arg === '--check-account' && !checkAccount) checkAccount = true;
    else if (arg === '--installed' && !installed) installed = true;
    else if (
      arg.startsWith('--compiler-sha256=') &&
      compilerSha256 === undefined
    )
      compilerSha256 = arg.slice('--compiler-sha256='.length);
    else if (arg === '--offline-fonts' && !offlineFonts) offlineFonts = true;
    else if (arg === '--compiled-runtime' && !compiledRuntime)
      compiledRuntime = true;
    else if (
      /^--build-heap-mib=[1-9]\d{3}$/.test(arg) &&
      buildHeapMiB === undefined
    )
      buildHeapMiB = localPreviewBuildHeapMiB(
        Number(arg.slice('--build-heap-mib='.length)),
        'production'
      );
    else if (arg.startsWith('--dependencies=') && dependencyRoot === undefined)
      dependencyRoot = arg.slice('--dependencies='.length);
    else if (
      arg.startsWith('--source-profile=') &&
      sourceProfileFile === undefined
    )
      sourceProfileFile = arg.slice('--source-profile='.length);
    else if (
      arg.startsWith('--source-profile-sha256=') &&
      sourceProfileSha256 === undefined
    )
      sourceProfileSha256 = arg.slice('--source-profile-sha256='.length);
    else throw new Error(usage);
  }
  if (checkAccount && (!detachedRuntime || !offlineFonts))
    throw new Error(usage);
  if (installed && sourceProfileFile !== undefined) throw new Error(usage);
  if (
    compilerSha256 !== undefined &&
    (!installed || !compiledRuntime || !/^[a-f0-9]{64}$/.test(compilerSha256))
  )
    throw new Error(usage);
  if (
    detachedRuntime &&
    (!compilerSha256 ||
      dependencyRoot !== undefined ||
      localPreviewServerRole(role) !== 'api')
  )
    throw Error(usage);
  if (!artifacts || artifacts.length > 4096) throw new Error(usage);
  if (
    dependencyRoot !== undefined &&
    (!dependencyRoot || dependencyRoot.length > 4096)
  )
    throw new Error(usage);
  if (
    (sourceProfileFile === undefined) !== (sourceProfileSha256 === undefined) ||
    (sourceProfileFile !== undefined &&
      (!sourceProfileFile || sourceProfileFile.length > 4096)) ||
    (sourceProfileSha256 !== undefined &&
      !/^[a-f0-9]{64}$/.test(sourceProfileSha256))
  )
    throw new Error(usage);
  return {
    artifacts,
    ...(sourceProfileFile === undefined
      ? {}
      : { sourceProfileFile, sourceProfileSha256 }),
    serverRole: localPreviewServerRole(role),
    ...(installed ? { installed: true as const } : {}),
    ...(checkAccount ? { checkAccount: true as const } : {}),
    ...(compilerSha256 === undefined ? {} : { compilerSha256 }),
    ...(offlineFonts ? { offlineFonts: true as const } : {}),
    ...(detachedRuntime ? { detachedRuntime: true as const } : {}),
    ...(compiledRuntime ? { compiledRuntime: true as const } : {}),
    ...(buildHeapMiB === undefined ? {} : { buildHeapMiB }),
    ...(dependencyRoot === undefined ? {} : { dependencyRoot }),
  };
}

export function verifyPreviewSocket(url: string): Promise<void> {
  const address = new URL(url);
  if (
    address.protocol !== 'ws:' ||
    address.hostname !== 'localhost' ||
    !address.port ||
    address.pathname !== '/ws' ||
    address.username ||
    address.password ||
    address.search ||
    address.hash
  )
    throw Error('Expected local preview socket');
  return new Promise<void>((accept, reject) => {
    const socket = new WebSocket(url);
    let connected = false,
      done = false;
    function finish(ok: boolean) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      socket.close();
      if (ok) accept();
      else reject(Error('Detached preview socket failed'));
    }
    const deadline = setTimeout(() => finish(false), 7000);
    socket.onerror = () => finish(false);
    socket.onclose = () => finish(false);
    socket.onmessage = (event) => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 2048)
          return finish(false);
        const message: unknown = JSON.parse(event.data);
        if (!message || typeof message !== 'object' || !('type' in message))
          return finish(false);
        if (connected) return finish(message.type === 'pong');
        if (
          message.type !== 'connected' ||
          !('payload' in message) ||
          !message.payload ||
          typeof message.payload !== 'object' ||
          'userId' in message.payload
        )
          return finish(false);
        connected = true;
        socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        finish(false);
      }
    };
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function checkAccountPreview(
  preview: Pick<
    LocalApplicationPreview,
    'root' | 'baseUrl' | 'sourceManifestSha256'
  >,
  owner: unknown,
  databaseName: unknown
) {
  if (
    !/^http:\/\/localhost:[1-9]\d{0,4}$/.test(preview.baseUrl) ||
    Number(preview.baseUrl.split(':').at(-1)) > 65535 ||
    !record(owner) ||
    owner.formatVersion !== 1 ||
    owner.httpOrigin !== preview.baseUrl ||
    typeof owner.sourceRoot !== 'string' ||
    join(dirname(owner.sourceRoot), 'detached') !== preview.root ||
    !/^[a-f0-9]{64}$/.test(preview.sourceManifestSha256) ||
    owner.sourceManifestSha256 !== preview.sourceManifestSha256 ||
    typeof databaseName !== 'string' ||
    !/^indigo_test_application_[a-f0-9]{32}$/.test(databaseName) ||
    owner.databaseName !== databaseName
  )
    throw Error('Expected the owned detached account preview');
}

export function checkAccountSummaries(data: Record<string, unknown>) {
  const {
    getTokenBalance: wallet,
    getSubscription: plan,
    getCustomerBillingState: state,
  } = data;
  if (
    !record(wallet) ||
    !Number.isSafeInteger(wallet.balance) ||
    typeof wallet.orgId !== 'string' ||
    !wallet.orgId ||
    !record(plan) ||
    plan.planId !== 'free' ||
    plan.status !== 'active' ||
    !record(state) ||
    state.accountId !== wallet.orgId ||
    state.canManage !== true ||
    /"provider(?:Customer|Subscription|Price)Id":/.test(JSON.stringify(data))
  )
    throw Error('Unexpected preview billing response');
}

export async function checkAccountDownload(
  response: Response,
  format: 'json' | 'zip',
  owner: string,
  email: string,
  denied: boolean
) {
  const disposition = response.headers.get('content-disposition');
  const fail = () => new Error('Unexpected preview account download');
  if (response.headers.get('cache-control') !== 'private, no-store')
    throw fail();
  if (denied) {
    await response.body?.cancel();
    if (response.status !== 401 || disposition !== null) throw fail();
    return;
  }
  if (
    response.status !== 200 ||
    !response.body ||
    disposition !==
      'attachment; filename="gdpr-export-' + owner + '.' + format + '"' ||
    response.headers.get('content-type')?.split(';')[0] !==
      'application/' + format
  )
    throw fail();
  const chunks: Buffer[] = [];
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4 * 1024 * 1024) {
        await reader.cancel();
        throw fail();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  const body = Buffer.concat(chunks);
  if (format === 'zip') {
    if (
      body.length !== Number(response.headers.get('content-length')) ||
      body.length < 22 ||
      body.readUInt32LE(0) !== 0x04034b50 ||
      body.readUInt32LE(body.length - 22) !== 0x06054b50 ||
      !body.includes('account.json') ||
      !body.includes('manifest.json') ||
      !body.includes(email) ||
      !body.includes(owner)
    )
      throw fail();
  } else {
    let bundle: unknown;
    try {
      bundle = JSON.parse(body.toString('utf8'));
    } catch {
      throw fail();
    }
    if (
      !record(bundle) ||
      !record(bundle.user) ||
      bundle.user.id !== owner ||
      bundle.user.email !== email ||
      'password' in bundle.user
    )
      throw fail();
  }
}

async function checkSyntheticCustomer(preview: LocalApplicationPreview) {
  const db = preview.database;
  let stage = 'ownership';
  try {
    const owner: unknown = JSON.parse(
      readFileSync(join(preview.artifacts, 'preview-ownership.json'), 'utf8')
    );
    const [current] = await db.unsafe('SELECT current_database() AS name');
    checkAccountPreview(preview, owner, current?.name);
    const origin = preview.baseUrl;
    const email =
      'preview-' + randomBytes(12).toString('hex') + '@example.invalid';
    let cookie = '';
    const request = (
      path: string,
      body?: Record<string, string>,
      sessionCookie = cookie
    ) =>
      fetch(origin + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          origin,
          'sec-fetch-site': 'same-origin',
          cookie: sessionCookie,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
      });
    const auth = async (
      path: string,
      body: Record<string, string>,
      sessionCookie: string
    ) => {
      stage = path;
      const response = await request('/api/auth/' + path, body, sessionCookie);
      await response.body?.cancel();
      if (response.status !== 200) throw Error();
      if (path === 'sign-up/email') {
        cookie = response.headers
          .getSetCookie()
          .map((s) => s.split(';')[0])
          .join('; ');
        if (!cookie) throw Error();
      }
    };
    const checkIdentity = async (sessions: number) => {
      const [row] = await db.unsafe(
        'SELECT u.lang,u.email_verified,(SELECT count(*)::int FROM public."session" s WHERE s.user_id=u.id) AS sessions FROM public."user" u WHERE u.email=$1',
        [email]
      );
      if (
        row?.lang !== 'sk' ||
        row.email_verified !== false ||
        row.sessions !== sessions
      )
        throw Error();
    };
    await auth(
      'sign-up/email',
      {
        email,
        password: randomBytes(24).toString('hex'),
        name: 'Synthetic Member',
      },
      'preferred_locale=sk'
    );
    await checkIdentity(1);
    await auth(
      'request-password-reset',
      { email, redirectTo: '/reset-password' },
      'preferred_locale=de'
    );
    await checkIdentity(1);
    const [proof] = await db.unsafe(
      'SELECT count(*)::int AS n FROM public.verification v JOIN public."user" u ON u.id=v.value WHERE u.email=$1 AND v.identifier LIKE \'reset-password:%\' AND v.expires_at>now()',
      [email]
    );
    if (proof?.n !== 1) throw Error();
    const summaries = async (revoked: boolean) => {
      const results: Record<string, unknown> = {};
      for (const name of [
        'getTokenBalance',
        'getSubscription',
        'getCustomerBillingState',
      ]) {
        stage = (revoked ? 'revoked ' : 'active ') + name;
        const response = await request('/api/trpc/billing.' + name);
        if (revoked) {
          await response.body?.cancel();
          if (response.status !== 401 && response.status !== 403) throw Error();
          continue;
        }
        if (response.status !== 200) throw Error();
        const payload: unknown = await response.json();
        if (
          !record(payload) ||
          !record(payload.result) ||
          !record(payload.result.data)
        )
          throw Error();
        const data = payload.result.data;
        results[name] = 'json' in data ? data.json : data;
      }
      if (!revoked) checkAccountSummaries(results);
    };
    await summaries(false);
    stage = 'session binding';
    const [active] = await db.unsafe(
      'SELECT u.id AS owner,s.id AS browser FROM public."user" u JOIN public."session" s ON s.user_id=u.id WHERE u.email=$1 LIMIT 1',
      [email]
    );
    if (typeof active?.owner !== 'string' || typeof active.browser !== 'string')
      throw Error();
    const downloads = async (mode: 'active' | 'stale' | 'revoked') => {
      for (const format of ['json', 'zip'] as const) {
        stage = mode + ' ' + format + ' download';
        const response = await fetch(
          origin + '/api/gdpr-export' + (format === 'zip' ? '?format=zip' : ''),
          {
            method: 'POST',
            headers: {
              origin,
              'sec-fetch-site': 'same-origin',
              cookie,
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              browserId: mode === 'stale' ? 'stale-form' : active.browser,
            }).toString(),
            redirect: 'manual',
            signal: AbortSignal.timeout(20000),
          }
        );
        stage += ' ' + response.status;
        await checkAccountDownload(
          response,
          format,
          active.owner,
          email,
          mode !== 'active'
        );
      }
    };
    await downloads('stale');
    await downloads('active');
    await auth('sign-out', {}, cookie);
    await checkIdentity(0);
    // Replay the original cookie, ignoring Set-Cookie on sign-out.
    await summaries(true);
    await downloads('revoked');
    return {
      signup: true,
      resetProof: true,
      languagePreserved: true,
      billingReads: 3,
      revokedReadsDenied: 3,
      privateDownloads: 2,
      staleDownloadsDenied: 2,
      revokedDownloadsDenied: 2,
    };
  } catch {
    throw Error('Synthetic preview account check failed at ' + stage);
  }
}

/** A product harness may add read-only checks to its owned account fixture.
 * No external module or URL is loaded from arguments or the environment.
 */
export async function verifyProductionApplication(
  checkPrivatePages?: (origin: string) => Promise<Record<string, number>>
) {
  const input = parseProductionApplicationArgs(process.argv.slice(2));
  if (!input) {
    console.log(usage);
    return;
  }
  const receipt = await withLocalApplicationPreview(
    {
      root: process.cwd(),
      artifacts: input.artifacts,
      adminUrl: process.env.TEST_DB_URL,
      serverRole: input.serverRole,
      mode: 'production',
      compiledRuntime: input.compiledRuntime,
      detachedRuntime: input.detachedRuntime,
      offlineFonts: input.offlineFonts,
      buildHeapMiB: input.buildHeapMiB,
      dependencyRoot: input.dependencyRoot,
      installedCompilerSha256: input.compilerSha256,
      sourceProfile: input.installed
        ? 'installed'
        : input.sourceProfileFile === undefined ||
            input.sourceProfileSha256 === undefined
          ? undefined
          : readLocalPreviewSourceProfile(
              input.sourceProfileFile,
              input.sourceProfileSha256
            ),
    },
    async (preview) => {
      assert.equal(preview.mode, 'production');
      assert.ok(preview.productionBuild);
      const response = await fetch(preview.baseUrl + '/dashboard/login', {
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(
        response.status,
        200,
        'The actual production login page must render'
      );
      const html = await response.text();
      assert.ok(html.length > 0 && html.length <= 2 * 1024 * 1024);
      if (input.detachedRuntime) {
        const asset = html.match(
          /src="(\/_next\/static\/[^"]+\.js[^"]*)"/
        )?.[1];
        assert.ok(asset, 'Expected login JavaScript');
        const url = new URL(asset, preview.baseUrl);
        assert.equal(url.origin, new URL(preview.baseUrl).origin);
        assert.ok(url.pathname.startsWith('/_next/static/'));
        const script = await fetch(url, {
          signal: AbortSignal.timeout(10000),
          redirect: 'manual',
        });
        assert.equal(script.status, 200);
        assert.match(script.headers.get('content-type') ?? '', /javascript/i);
        assert.ok((await script.arrayBuffer()).byteLength > 0);
        const description = await fetch(preview.baseUrl + '/llms.txt', {
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        assert.equal(description.status, 200);
        assert.ok((await description.text()).includes('/api/mcp'));
        await verifyPreviewSocket(preview.websocketUrl);
        execFileSync(
          process.execPath,
          [
            '--no-install',
            '--no-env-file',
            '-e',
            'const sharp=require("sharp"); const b=await sharp({create:{width:3,height:2,channels:3,background:"#000"}}).png().toBuffer(); const info=await sharp(b).metadata(); if(info.width!==3||info.height!==2)throw Error("Native image dimensions")',
          ],
          {
            cwd: preview.root,
            env: {
              ...sourceVerificationEnvironment(process.env),
              NODE_ENV: 'production',
            },
            timeout: 15000,
            windowsHide: true,
            stdio: 'pipe',
          }
        );
      }
      return {
        ...(input.detachedRuntime
          ? {
              loginAsset: true,
              discovery: true,
              nativeImage: true,
              socketPong: true,
            }
          : {}),
        ...(input.checkAccount
          ? {
              syntheticAccount: await checkSyntheticCustomer(preview),
              ...(checkPrivatePages
                ? { privatePages: await checkPrivatePages(preview.baseUrl) }
                : {}),
            }
          : {}),
        loginHttpStatus: response.status,
        loginHtmlSha256: createHash('sha256').update(html).digest('hex'),
      };
    }
  );
  const result = {
    kind: 'local-production-application-check',
    serverRole: input.serverRole,
    compiledRuntime: input.compiledRuntime === true,
    buildHeapMiB: input.buildHeapMiB ?? null,
    ...receipt,
    dependencyJunction: !receipt.detachedPackage,
    buildDependencyJunction: true,
    deployableArtifact: false,
    realProviderAcceptance: false,
  };
  writeFileSync(
    join(resolve(input.artifacts), 'production-application-check.json'),
    JSON.stringify(result, null, 2) + '\n',
    { flag: 'wx' }
  );
  console.log(JSON.stringify(result));
}
if (import.meta.main)
  verifyProductionApplication().catch((error) => {
    console.error(
      error instanceof Error
        ? error.message.slice(0, 1024)
        : 'Local production application check failed'
    );
    process.exitCode = 1;
  });
