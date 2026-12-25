import { isPublicDownloadAddress } from './public-address';
import { TRPCError } from '@trpc/server';
import dns from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_URL_LENGTH = 8192;
const MAX_REDIRECTS = 3;
export interface PublicDownloadOptions {
  maxBytes: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}
export interface PublicDownload {
  bytes: Buffer;
  /** Untrusted server metadata. The caller must validate the actual media bytes. */
  contentType: string | null;
}
type HopResult = PublicDownload | { redirect: string };
function error(
  code: 'BAD_REQUEST' | 'BAD_GATEWAY' | 'PAYLOAD_TOO_LARGE' | 'TIMEOUT',
  message: string
) {
  return new TRPCError({ code, message });
}
function parsedUrl(raw: string): URL {
  if (raw.length > MAX_URL_LENGTH)
    throw error('BAD_REQUEST', 'Media URL is too long');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw error('BAD_REQUEST', 'Invalid media URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443')
  )
    throw error(
      'BAD_REQUEST',
      'Media download requires HTTPS without credentials on port 443'
    );
  url.hash = '';
  return url;
}
function hostname(url: URL): string {
  return url.hostname.startsWith('[')
    ? url.hostname.slice(1, -1)
    : url.hostname;
}
async function abortable<T>(
  operation: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) throw error('TIMEOUT', 'Media download was interrupted');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(error('TIMEOUT', 'Media download was interrupted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation(), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
async function approvedAddress(
  host: string,
  signal: AbortSignal
): Promise<string> {
  if (/^(localhost|.*\.(localhost|local|internal))\.?$/i.test(host))
    throw error('BAD_REQUEST', 'Private media download destination');
  if (isIP(host)) {
    if (!isPublicDownloadAddress(host))
      throw error('BAD_REQUEST', 'Private media download destination');
    return host;
  }
  const records = await abortable(
    () => dns.lookup(host, { all: true, verbatim: true }),
    signal
  );
  if (
    !records.length ||
    records.length > 32 ||
    records.some((record) => !isPublicDownloadAddress(record.address))
  )
    throw error(
      'BAD_REQUEST',
      'Media destination did not resolve exclusively to public addresses'
    );
  const first = records[0];
  if (!first) throw error('BAD_GATEWAY', 'Media destination has no address');
  return first.address;
}
async function downloadHop(
  url: URL,
  address: string,
  maxBytes: number,
  signal: AbortSignal
): Promise<HopResult> {
  const host = hostname(url);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: address,
        port: 443,
        servername: isIP(host) ? undefined : host,
        checkServerIdentity: (_name, certificate) =>
          tls.checkServerIdentity(host, certificate),
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        method: 'GET',
        path: url.pathname + url.search,
        agent: false,
        headers: {
          Host: url.host,
          Accept: '*/*',
          'Accept-Encoding': 'identity',
        },
        maxHeaderSize: 16 * 1024,
        signal,
      },
      (response) => {
        response.on('error', () =>
          reject(error('BAD_GATEWAY', 'Media download stream failed'))
        );
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.location;
          response.destroy();
          if (!location || location.length > MAX_URL_LENGTH)
            reject(error('BAD_GATEWAY', 'Invalid media redirect'));
          else resolve({ redirect: location });
          return;
        }
        if (status !== 200) {
          response.destroy();
          reject(
            error('BAD_GATEWAY', 'Media server returned an unsuccessful status')
          );
          return;
        }
        const encoding = response.headers['content-encoding'];
        if (encoding && encoding.toLowerCase().trim() !== 'identity') {
          response.destroy();
          reject(
            error('BAD_GATEWAY', 'Compressed media transfer is unsupported')
          );
          return;
        }
        const length = response.headers['content-length'];
        const declared = length === undefined ? null : Number(length);
        if (
          length !== undefined &&
          (!/^\d+$/.test(length) ||
            !Number.isSafeInteger(declared) ||
            declared === null ||
            declared < 1)
        ) {
          response.destroy();
          reject(error('BAD_GATEWAY', 'Invalid media content length'));
          return;
        }
        if (declared !== null && declared > maxBytes) {
          response.destroy();
          reject(
            error('PAYLOAD_TOO_LARGE', 'Media download exceeds its byte limit')
          );
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        let slab: Buffer | undefined;
        let used = 0;
        response.on('data', (chunk: unknown) => {
          if (!Buffer.isBuffer(chunk)) {
            response.destroy();
            reject(error('BAD_GATEWAY', 'Invalid media stream chunk'));
            return;
          }
          size += chunk.length;
          if (size > maxBytes) {
            response.destroy();
            reject(
              error(
                'PAYLOAD_TOO_LARGE',
                'Media download exceeds its byte limit'
              )
            );
            return;
          }
          // Coalesce tiny network chunks so allocation metadata is also bounded.
          let offset = 0;
          while (offset < chunk.length) {
            slab ??= Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes));
            const count = Math.min(slab.length - used, chunk.length - offset);
            chunk.copy(slab, used, offset, offset + count);
            used += count;
            offset += count;
            if (used === slab.length) {
              chunks.push(slab);
              slab = undefined;
              used = 0;
            }
          }
        });
        response.on('end', () => {
          if (
            !response.complete ||
            size === 0 ||
            (declared !== null && declared !== size)
          ) {
            reject(error('BAD_GATEWAY', 'Incomplete media download'));
            return;
          }
          if (slab && used) chunks.push(slab.subarray(0, used));
          const type = response.headers['content-type'];
          resolve({
            bytes: Buffer.concat(chunks, size),
            contentType: typeof type === 'string' ? type.slice(0, 256) : null,
          });
        });
      }
    );
    req.on('error', () =>
      reject(
        signal.aborted
          ? error('TIMEOUT', 'Media download was interrupted')
          : error('BAD_GATEWAY', 'Media connection failed')
      )
    );
    req.end();
  });
}

/** Public provider output only. Never forwards cookies, authorization, referrers or caller headers. */
export async function downloadPublicMedia(
  raw: string,
  options: PublicDownloadOptions
): Promise<PublicDownload> {
  if (typeof window !== 'undefined')
    throw error('BAD_REQUEST', 'Media download requires a server runtime');
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes < 1 ||
    options.maxBytes > MAX_BYTES ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60_000
  )
    throw error('BAD_REQUEST', 'Invalid media download limits');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, timeoutMs);
  timer.unref?.();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try {
    let url = parsedUrl(raw);
    for (let redirects = 0; ; redirects++) {
      controller.signal.throwIfAborted();
      const address = await approvedAddress(hostname(url), controller.signal);
      controller.signal.throwIfAborted();
      const result = await downloadHop(
        url,
        address,
        options.maxBytes,
        controller.signal
      );
      if (!('redirect' in result)) return result;
      if (redirects >= MAX_REDIRECTS)
        throw error('BAD_GATEWAY', 'Too many media redirects');
      url = parsedUrl(new URL(result.redirect, url).href);
    }
  } catch (cause) {
    if (controller.signal.aborted)
      throw error('TIMEOUT', 'Media download was interrupted');
    if (cause instanceof TRPCError) throw cause;
    // Signed provider URLs and DNS/TLS details do not belong in customer errors or queue logs.
    throw error('BAD_GATEWAY', 'Media download failed');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
