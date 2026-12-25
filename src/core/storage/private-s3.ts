import {
  FilesystemPrivateBlobStore,
  MAX_PRIVATE_BLOB_BYTES,
  type PrivateBlob,
  type PrivateBlobRange,
  type PrivateBlobStore,
} from './private-filesystem';
import { s3Prefix, sha256Hex, signV4 } from './s3';
import { TRPCError } from '@trpc/server';

// Worker entry like private-filesystem.ts. Authorization belongs to the calling module.

const KEY = /^[a-f0-9]{64}$/;
const IDLE_MS = 30_000;
/** Up to this size a verified read hashes the complete object before it releases a byte. */
const HASHED_BYTES = 4 * 1024 * 1024;

export interface PrivateBlobBackend extends PrivateBlobStore {
  readVerified(
    blob: PrivateBlob,
    range?: PrivateBlobRange,
    signal?: AbortSignal
  ): Promise<PrivateBlob & { body: ReadableStream<Uint8Array> }>;
  /** Accepts confirmed absence. Unavailable storage is an error. */
  deleteIfExists(key: string): Promise<void>;
}
export interface PrivateS3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}
/** A stored object. The entity tag shows a replacement since its bytes were hashed. */
export interface RemoteBlob extends PrivateBlob {
  etag?: string | null;
  open(headers: Record<string, string>, signal: AbortSignal): Promise<Response>;
}

const missing = () =>
  new TRPCError({ code: 'NOT_FOUND', message: 'Private blob not found' });
const unavailable = () =>
  new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Private storage is unavailable',
  });
export const isMissingBlob = (error: unknown) =>
  error instanceof TRPCError && error.code === 'NOT_FOUND';

export function entityTag(response: Response) {
  return (
    response.headers.get('etag')?.replace(/^W\//, '').replaceAll('"', '') ||
    null
  );
}

/** One signed request to an exact object path. Redirects would leave the configured host. */
export function s3Request(
  config: PrivateS3Config,
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
  objectPath: string,
  options: {
    body?: Buffer;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {}
) {
  const url = new URL(
    config.endpoint.replace(/\/+$/, '') +
      '/' +
      [config.bucket, ...objectPath.split('/')]
        .map(encodeURIComponent)
        .join('/')
  );
  const { host: _host, ...headers } = signV4({
    method,
    host: url.host,
    path: url.pathname,
    headers: options.headers,
    payloadHash: sha256Hex(options.body ?? Buffer.alloc(0)),
    region: config.region,
    service: 's3',
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });
  return fetch(url, {
    method,
    headers,
    body: options.body && new Uint8Array(options.body),
    redirect: 'error',
    cache: 'no-store',
    signal: options.signal,
  });
}

function checkRange(size: number, range?: PrivateBlobRange) {
  if (
    range &&
    (!Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end < range.start ||
      range.end >= size)
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid private blob byte range',
    });
}

/** Streams exactly the requested bytes, or fails. A stalled storage does not hold the request. */
export async function readRemoteBlob(
  blob: RemoteBlob,
  range?: PrivateBlobRange,
  signal?: AbortSignal
): Promise<PrivateBlob & { body: ReadableStream<Uint8Array> }> {
  checkRange(blob.size, range);
  signal?.throwIfAborted();
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal?.addEventListener('abort', abort, { once: true });
  let timer = setTimeout(abort, IDLE_MS);
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  };
  const expected = range ? range.end - range.start + 1 : blob.size;
  let response: Response;
  try {
    response = await blob.open(
      range ? { range: `bytes=${range.start}-${range.end}` } : {},
      stop.signal
    );
  } catch {
    finish();
    throw unavailable();
  }
  const refuse = async (error: TRPCError) => {
    finish();
    await response.body?.cancel().catch(() => undefined);
    return error;
  };
  if ([404, 410, 416].includes(response.status)) throw await refuse(missing());
  if (response.status !== (range ? 206 : 200))
    throw await refuse(unavailable());
  const tag = entityTag(response);
  const length = response.headers.get('content-length');
  if (
    (blob.etag && tag && blob.etag !== tag) ||
    (length !== null && Number(length) !== expected) ||
    (range &&
      response.headers.get('content-range') !==
        `bytes ${range.start}-${range.end}/${blob.size}`)
  )
    throw await refuse(missing());
  const reader = response.body?.getReader();
  if (!reader) throw await refuse(unavailable());
  let sent = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        clearTimeout(timer);
        timer = setTimeout(abort, IDLE_MS);
        try {
          const { done, value } = await reader.read();
          if (done ? sent !== expected : sent + value.length > expected)
            throw unavailable();
          if (done) {
            finish();
            controller.close();
            return;
          }
          sent += value.length;
          controller.enqueue(value);
          // Waiting for a slow reader is not a stalled storage.
          clearTimeout(timer);
        } catch (error) {
          finish();
          stop.abort();
          controller.error(error);
        }
      },
      async cancel() {
        finish();
        await reader.cancel().catch(() => undefined);
        stop.abort();
      },
    },
    { highWaterMark: 0 }
  );
  clearTimeout(timer);
  return { key: blob.key, size: blob.size, body };
}

/**
 * Small objects are hashed completely first. Larger ones rely on the size, the entity tag and TLS,
 * because a player asks for many ranges of a clip and each would transfer the whole object.
 */
export async function readVerifiedRemoteBlob(
  blob: RemoteBlob,
  range?: PrivateBlobRange,
  signal?: AbortSignal
) {
  if (blob.size > HASHED_BYTES) return readRemoteBlob(blob, range, signal);
  checkRange(blob.size, range);
  const whole = await readRemoteBlob(blob, undefined, signal);
  const bytes = Buffer.from(await new Response(whole.body).arrayBuffer());
  if (sha256Hex(bytes) !== blob.key) throw missing();
  const part = Uint8Array.from(
    range ? bytes.subarray(range.start, range.end + 1) : bytes
  );
  return {
    key: blob.key,
    size: blob.size,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

export function privateS3Config(
  env: Readonly<Record<string, string | undefined>> = process.env
): PrivateS3Config {
  const value = (name: string) => {
    const found = env[name]?.trim();
    if (!found)
      throw new TypeError(name + ' is required for private files on S3');
    return found;
  };
  return {
    endpoint: value('S3_ENDPOINT').replace(/\/+$/, ''),
    region: value('S3_REGION'),
    bucket: value('S3_BUCKET'),
    accessKeyId: value('S3_ACCESS_KEY_ID'),
    secretAccessKey: value('S3_SECRET_ACCESS_KEY'),
  };
}

/**
 * Private files as objects without a public permission, named by their content under `private/`.
 * Installations that share a bucket need a different S3_PREFIX: a deletion in one of them would
 * otherwise remove a file the other still uses.
 */
export class S3PrivateBlobStore implements PrivateBlobBackend {
  private readonly prefix: string;
  constructor(
    private readonly config: PrivateS3Config = privateS3Config(),
    prefix = s3Prefix()
  ) {
    this.prefix = prefix + 'private';
  }
  private name(key: string) {
    if (!KEY.test(key))
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid private blob key',
      });
    return `${this.prefix}/${key.slice(0, 2)}/${key}`;
  }
  private async request(
    method: 'HEAD' | 'PUT' | 'DELETE',
    key: string,
    body?: Buffer
  ) {
    const name = this.name(key);
    const response = await s3Request(this.config, method, name, {
      body,
      headers: body ? { 'content-type': 'application/octet-stream' } : {},
      signal: AbortSignal.timeout(body ? 180_000 : IDLE_MS),
    }).catch(() => {
      throw unavailable();
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404) throw missing();
    if (!response.ok) throw unavailable();
    return response;
  }
  async put(bytes: Buffer): Promise<PrivateBlob> {
    if (!bytes.length || bytes.length > MAX_PRIVATE_BLOB_BYTES)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Private blob size is invalid',
      });
    const content = Buffer.from(bytes);
    const key = sha256Hex(content);
    // The storage checks the signed content hash, so the name always matches the bytes.
    await this.request('PUT', key, content);
    return { key, size: content.length };
  }
  async stat(key: string): Promise<PrivateBlob> {
    const response = await this.request('HEAD', key);
    const size = Number(response.headers.get('content-length'));
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > MAX_PRIVATE_BLOB_BYTES
    )
      throw unavailable();
    return { key, size };
  }
  private object({ key, size }: PrivateBlob): RemoteBlob {
    const name = this.name(key);
    return {
      key,
      size,
      open: (headers, signal) =>
        s3Request(this.config, 'GET', name, { headers, signal }),
    };
  }
  async read(key: string, range?: PrivateBlobRange) {
    return readRemoteBlob(this.object(await this.stat(key)), range);
  }
  async readVerified(
    blob: PrivateBlob,
    range?: PrivateBlobRange,
    signal?: AbortSignal
  ) {
    return readVerifiedRemoteBlob(this.object(blob), range, signal);
  }
  async delete(key: string) {
    await this.stat(key);
    await this.request('DELETE', key);
  }
  async deleteIfExists(key: string) {
    try {
      await this.request('DELETE', key);
    } catch (cause) {
      if (isMissingBlob(cause)) return;
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Private storage is unavailable for confirmed deletion',
        cause,
      });
    }
  }
}

/** New files go to the first store. Files saved before a change of the setting stay readable. */
export class LayeredPrivateBlobStore implements PrivateBlobBackend {
  constructor(
    private readonly current: PrivateBlobBackend,
    private readonly earlier: FilesystemPrivateBlobStore,
    private readonly earlierExists: () => Promise<boolean>
  ) {}
  private async either<T>(work: (store: PrivateBlobBackend) => Promise<T>) {
    try {
      return await work(this.current);
    } catch (error) {
      if (!isMissingBlob(error) || !(await this.earlierExists())) throw error;
      return work(this.earlier);
    }
  }
  put(bytes: Buffer) {
    return this.current.put(bytes);
  }
  stat(key: string) {
    return this.either((store) => store.stat(key));
  }
  read(key: string, range?: PrivateBlobRange) {
    return this.either((store) => store.read(key, range));
  }
  readVerified(
    blob: PrivateBlob,
    range?: PrivateBlobRange,
    signal?: AbortSignal
  ) {
    return this.either((store) => store.readVerified(blob, range, signal));
  }
  async delete(key: string) {
    await this.stat(key);
    await this.deleteIfExists(key);
  }
  async deleteIfExists(key: string) {
    await this.current.deleteIfExists(key);
    if (await this.earlierExists()) await this.earlier.deleteIfExists(key);
  }
}
