// @vitest-environment node
import { downloadPublicMedia } from '../download-public';
import type {
  LookupAddress,
  LookupAllOptions,
  LookupOneOptions,
  LookupOptions,
} from 'node:dns';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
} from 'node:http';
import https, { type RequestOptions } from 'node:https';
import { PassThrough } from 'node:stream';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Fixture {
  status?: number;
  headers?: IncomingHttpHeaders;
  chunks?: Buffer[];
  stall?: boolean;
  complete?: boolean;
  failure?: string;
}
const lookupAll =
  vi.fn<
    (host: string, options: LookupAllOptions) => Promise<LookupAddress[]>
  >();
function lookupMock(host: string, family: number): Promise<LookupAddress>;
function lookupMock(
  host: string,
  options: LookupOneOptions
): Promise<LookupAddress>;
function lookupMock(
  host: string,
  options: LookupAllOptions
): Promise<LookupAddress[]>;
function lookupMock(
  host: string,
  options: LookupOptions
): Promise<LookupAddress | LookupAddress[]>;
function lookupMock(host: string): Promise<LookupAddress>;
function lookupMock(
  host: string,
  options?: LookupOptions | number
): Promise<LookupAddress | LookupAddress[]> {
  if (!options || typeof options !== 'object' || !options.all)
    throw new Error('Expected all:true DNS lookup');
  return lookupAll(host, { ...options, all: true });
}
let fixtures: Fixture[];
let calls: RequestOptions[];
let streams: PassThrough[];
beforeEach(() => {
  fixtures = [];
  calls = [];
  streams = [];
  lookupAll.mockReset();
  // This boundary only calls the all:true overload; retain typed fixture answers.
  vi.spyOn(dns, 'lookup').mockImplementation(lookupMock);
  lookupAll.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  // Only the options + callback overload is used by the downloader.
  const requestMock = (
    input: RequestOptions,
    onResponse: (response: IncomingMessage) => void
  ): ClientRequest => {
    calls.push(input);
    const fixture = fixtures.shift() ?? {};
    let response:
      | (PassThrough & {
          statusCode: number;
          headers: IncomingHttpHeaders;
          complete: boolean;
        })
      | undefined;
    const request = Object.assign(new EventEmitter(), {
      end() {
        queueMicrotask(() => {
          if (fixture.failure) {
            request.emit('error', new Error(fixture.failure));
            return;
          }
          response = Object.assign(new PassThrough(), {
            statusCode: fixture.status ?? 200,
            headers: fixture.headers ?? {},
            complete: fixture.complete ?? true,
          });
          streams.push(response);
          response.once('close', () =>
            input.signal?.removeEventListener('abort', abort)
          );
          onResponse(response as unknown as IncomingMessage);
          if (response.destroyed || fixture.stall) return;
          for (const chunk of fixture.chunks ?? [Buffer.from('media')]) {
            if (response.destroyed) break;
            response.write(chunk);
          }
          if (!response.destroyed) response.end();
        });
        return request;
      },
    });
    const abort = () => {
      request.emit('error', new Error('Synthetic abort'));
      response?.destroy();
    };
    input.signal?.addEventListener('abort', abort, { once: true });
    return request as unknown as ClientRequest;
  };
  vi.spyOn(https, 'request').mockImplementation(
    requestMock as typeof https.request
  );
});
afterEach(() => {
  for (const stream of streams) stream.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const options = { maxBytes: 1024 };
describe('bounded public media downloads', () => {
  it('pins the validated IP and keeps original TLS name/Host without forwarding credentials', async () => {
    fixtures.push({
      headers: { 'content-type': 'image/png', 'content-length': '5' },
    });
    expect(
      await downloadPublicMedia(
        'https://cdn.example/file?signature=private#fragment',
        options
      )
    ).toEqual({ bytes: Buffer.from('media'), contentType: 'image/png' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      hostname: '93.184.216.34',
      servername: 'cdn.example',
      port: 443,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      agent: false,
      path: '/file?signature=private',
      headers: {
        Host: 'cdn.example',
        Accept: '*/*',
        'Accept-Encoding': 'identity',
      },
    });
    expect(calls[0]?.checkServerIdentity).toEqual(expect.any(Function));
    expect(calls[0]?.headers).not.toHaveProperty('Authorization');
    expect(calls[0]?.headers).not.toHaveProperty('Cookie');
    expect(dns.lookup).toHaveBeenCalledOnce();
  });
  it.each([
    'http://cdn.example/a',
    'ftp://cdn.example/a',
    'file:///etc/passwd',
    'https://user:secret@cdn.example/a',
    'https://cdn.example:444/a',
    'https://localhost/a',
    'https://sub.localhost/a',
    'https://127.0.0.1/a',
    'https://2130706433/a',
    'https://0x7f000001/a',
    'https://[::1]/a',
    'https://[::ffff:127.0.0.1]/a',
    'https://169.254.169.254/latest/meta-data/',
  ])('rejects unsafe URL %s before connecting', async (url) => {
    await expect(downloadPublicMedia(url, options)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(calls).toHaveLength(0);
  });
  it('validates the certificate against the original name, not the pinned address', async () => {
    const validate = vi
      .spyOn(tls, 'checkServerIdentity')
      .mockReturnValue(new Error('Synthetic certificate mismatch'));
    await downloadPublicMedia('https://cdn.example/a', options);
    const check = calls[0]?.checkServerIdentity;
    if (!check) throw new Error('Missing certificate verifier');
    const certificate = {} as tls.PeerCertificate;
    expect(check('93.184.216.34', certificate)?.message).toBe(
      'Synthetic certificate mismatch'
    );
    expect(validate).toHaveBeenCalledWith('cdn.example', certificate);
  });
  it('supports public IPv6 literals without DNS or domain SNI', async () => {
    await downloadPublicMedia('https://[2606:4700:4700::1111]/a', options);
    expect(lookupAll).not.toHaveBeenCalled();
    expect(calls[0]).toMatchObject({
      hostname: '2606:4700:4700::1111',
      servername: undefined,
      headers: { Host: '[2606:4700:4700::1111]' },
    });
  });
  it.each(['dns', 'body'])(
    'honors caller cancellation during %s',
    async (phase) => {
      vi.useFakeTimers();
      if (phase === 'dns')
        lookupAll.mockImplementation(() => new Promise(() => {}));
      else fixtures.push({ stall: true });
      const controller = new AbortController();
      const pending = expect(
        downloadPublicMedia('https://cdn.example/a', {
          ...options,
          signal: controller.signal,
        })
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await pending;
      expect(vi.getTimerCount()).toBe(0);
      if (phase === 'dns') expect(calls).toHaveLength(0);
      else expect(streams[0]?.destroyed).toBe(true);
    }
  );
  it('rejects mixed DNS answers', async () => {
    lookupAll.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await expect(
      downloadPublicMedia('https://cdn.example/a', options)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(calls).toHaveLength(0);
  });
  it('revalidates DNS on redirects and rejects rebinding', async () => {
    lookupAll
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    fixtures.push({ status: 302, headers: { location: '/next' } });
    await expect(
      downloadPublicMedia('https://cdn.example/a', options)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(calls).toHaveLength(1);
    expect(streams[0]?.destroyed).toBe(true);
  });
  it.each([
    'https://169.254.169.254/latest',
    'http://cdn.example/downgrade',
    'https://secret:password@cdn.example/a',
  ])('rejects unsafe redirect %s', async (location) => {
    fixtures.push({ status: 302, headers: { location } });
    await expect(
      downloadPublicMedia('https://cdn.example/a', options)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(calls).toHaveLength(1);
  });
  it('follows bounded public redirects with fresh pinned connections', async () => {
    fixtures.push(
      { status: 302, headers: { location: 'https://other.example/final' } },
      { headers: { 'content-type': 'video/mp4' } }
    );
    expect(
      (
        await downloadPublicMedia('https://cdn.example/a', options)
      ).bytes.toString()
    ).toBe('media');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      hostname: '93.184.216.34',
      servername: 'other.example',
      headers: { Host: 'other.example' },
    });
    expect(dns.lookup).toHaveBeenCalledTimes(2);
  });
  it('stops redirect loops', async () => {
    fixtures.push(
      ...Array.from({ length: 5 }, () => ({
        status: 302,
        headers: { location: '/again' },
      }))
    );
    await expect(
      downloadPublicMedia('https://cdn.example/a', options)
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    expect(calls).toHaveLength(4);
  });
  it.each([
    { headers: { 'content-length': '1025' }, code: 'PAYLOAD_TOO_LARGE' },
    { headers: { 'content-length': 'NaN' }, code: 'BAD_GATEWAY' },
    { headers: { 'content-length': '9007199254740992' }, code: 'BAD_GATEWAY' },
    { headers: { 'content-length': '6' }, code: 'BAD_GATEWAY' },
    { headers: { 'content-encoding': 'gzip' }, code: 'BAD_GATEWAY' },
    { status: 206, code: 'BAD_GATEWAY' },
    { status: 404, code: 'BAD_GATEWAY' },
    {
      chunks: [Buffer.alloc(512), Buffer.alloc(513)],
      code: 'PAYLOAD_TOO_LARGE',
    },
    { chunks: [], code: 'BAD_GATEWAY' },
    { complete: false, code: 'BAD_GATEWAY' },
  ])(
    'rejects invalid/oversized response $code',
    async ({ code, ...fixture }) => {
      fixtures.push(fixture);
      await expect(
        downloadPublicMedia('https://cdn.example/a', options)
      ).rejects.toMatchObject({ code });
    }
  );
  it('coalesces fragmented responses with exact bytes', async () => {
    fixtures.push({
      chunks: Array.from({ length: 70000 }, (_, i) => Buffer.from([i % 256])),
    });
    expect(
      (await downloadPublicMedia('https://cdn.example/a', { maxBytes: 70000 }))
        .bytes
    ).toEqual(Buffer.from(Array.from({ length: 70000 }, (_, i) => i % 256)));
  });
  it('times out DNS before connecting', async () => {
    vi.useFakeTimers();
    lookupAll.mockImplementation(() => new Promise(() => {}));
    const pending = expect(
      downloadPublicMedia('https://cdn.example/a', {
        ...options,
        timeoutMs: 100,
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(101);
    await pending;
    expect(calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('aborts a stalled response and clears its deadline', async () => {
    vi.useFakeTimers();
    fixtures.push({ stall: true });
    const pending = expect(
      downloadPublicMedia('https://cdn.example/a', {
        ...options,
        timeoutMs: 100,
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(101);
    await pending;
    expect(streams[0]?.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('redacts signed URLs and connection details from failures', async () => {
    fixtures.push({
      failure: 'Synthetic TLS failure at https://cdn.example/?secret=private',
    });
    const failure = await downloadPublicMedia(
      'https://cdn.example/?secret=private',
      options
    ).catch((value: unknown) => value);
    expect(failure).toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Media connection failed',
    });
    expect(String(failure)).not.toContain('private');
  });
  it('rejects already aborted calls before DNS or HTTP', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      downloadPublicMedia('https://cdn.example/a', {
        ...options,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
  it.each([0, -1, NaN, Infinity, 200 * 1024 * 1024 + 1])(
    'rejects invalid byte budget %s',
    async (maxBytes) => {
      await expect(
        downloadPublicMedia('https://cdn.example/a', { maxBytes })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(calls).toHaveLength(0);
    }
  );
});
