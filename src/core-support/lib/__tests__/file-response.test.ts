// @vitest-environment node
import { readUpload, supportFileResponse } from '../file-response';
import sharp from 'sharp';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ctx: vi.fn(),
  verify: vi.fn(),
  upload: vi.fn(),
  read: vi.fn(),
  authorize: vi.fn(),
  rate: vi.fn(),
}));
vi.mock('../form-receipt', () => ({ verifySupportBrowser: mocks.verify }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.ctx }));
vi.mock('@/core/lib/infra/redis', () => ({ getRequestRedis: () => null }));
vi.mock('@/core/lib/infra/rate-limit', () => ({ checkRateLimit: mocks.rate }));
vi.mock('../private-files', async (load) => ({
  ...(await load<typeof import('../private-files')>()),
  filesInstalled: async () => true,
  uploadSupportFile: mocks.upload,
  readSupportFile: mocks.read,
  authorizeSupportUpload: mocks.authorize,
}));
const actor = crypto.randomUUID(),
  id = crypto.randomUUID(),
  origin = 'https://local.test',
  // A server behind a proxy sees its own internal address in the request URL.
  url = 'https://2a5c11c6c08c:3030/api/support/file?id=' + id;
const upload = (
  body: Buffer,
  mime: string,
  length = body.length,
  source = origin
) =>
  new Request(url, {
    method: 'POST',
    headers: {
      origin: source,
      host: new URL(origin).host,
      'x-support-file': '1',
      'content-type': mime,
      'content-length': String(length),
    },
    body: new Uint8Array(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.ctx.mockResolvedValue({
    db: { transaction: (run: (tx: object) => Promise<unknown>) => run({}) },
    session: { user: { id: actor }, session: { id: 'active' } },
    activeOrganizationId: 'selected-org',
  });
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.upload.mockResolvedValue({ id });
});

it('rejects cross-origin, unauthenticated, unauthorized and rate limited requests before storing bytes', async () => {
  const body = Buffer.from('test');
  expect(
    (
      await supportFileResponse(
        upload(body, 'text/plain', 4, 'https://other.test')
      )
    ).status
  ).toBe(403);
  expect(mocks.ctx).not.toHaveBeenCalled();
  mocks.ctx.mockResolvedValueOnce({ session: null });
  expect((await supportFileResponse(upload(body, 'text/plain'))).status).toBe(
    404
  );
  mocks.authorize.mockRejectedValueOnce(Error('wrong owner'));
  expect((await supportFileResponse(upload(body, 'text/plain'))).ok).toBe(
    false
  );
  mocks.rate.mockResolvedValueOnce({ allowed: false });
  expect((await supportFileResponse(upload(body, 'text/plain'))).status).toBe(
    429
  );
  expect(mocks.upload).not.toHaveBeenCalled();
});
it('bounds the actual stream, checks declared length and rejects disguised files', async () => {
  const body = Buffer.from('test');
  for (const req of [
    upload(body, 'text/plain', 3),
    upload(body, 'text/plain', 5),
    upload(body, 'text/plain', 1048577),
    upload(Buffer.from([0, 5]), 'text/plain'),
    upload(Buffer.from([255]), 'text/plain'),
    upload(body, 'text/html'),
    upload(body, 'video/mp4'),
    upload(body, 'image/png'),
  ])
    expect((await supportFileResponse(req)).ok).toBe(false);
  expect(mocks.upload).not.toHaveBeenCalled();
});
it('normalizes images, removes metadata and returns a receipt for plain text', async () => {
  const image = await sharp({
    create: { width: 24, height: 24, channels: 3, background: 'red' },
  })
    .png()
    .withMetadata()
    .toBuffer();
  const normalized = await readUpload(upload(image, 'image/png'), 'image/png');
  expect((await sharp(normalized).metadata()).exif).toBeUndefined();
  await expect(
    readUpload(upload(image, 'image/jpeg'), 'image/jpeg')
  ).rejects.toThrow();
  const result = await supportFileResponse(
    upload(Buffer.from('my message'), 'text/plain')
  );
  expect(await result.json()).toEqual({ id });
  expect(mocks.upload).toHaveBeenCalledWith(
    expect.objectContaining({ transaction: expect.any(Function) }),
    actor,
    { staff: false, ticketId: undefined },
    Buffer.from('my message'),
    'text/plain',
    'selected-org',
    expect.any(Function)
  );
});
it('forces download, never caches a file and returns no bytes after revocation', async () => {
  mocks.read
    .mockResolvedValueOnce({
      content: Buffer.from('my file'),
      mime: 'text/plain',
      filename: 'support.txt',
    })
    .mockRejectedValueOnce(Error('removed'));
  const result = await supportFileResponse(new Request(url));
  expect(mocks.read).toHaveBeenCalledWith({}, actor, id, 'selected-org');
  expect(result.headers.get('cache-control')).toContain('no-store');
  expect(result.headers.get('content-disposition')).toContain('attachment;');
  expect(result.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await result.text()).toBe('my file');
  const gone = await supportFileResponse(new Request(url));
  expect(gone.status).toBe(404);
  expect(await gone.text()).toBe('');
});

it('refuses stale or malformed form viewers before reading or storing upload bytes', async () => {
  for (const viewer of [
    null,
    { owner: actor, organization: 'other' },
    { owner: 'other', organization: 'selected-org' },
  ]) {
    const req = upload(Buffer.from('test'), 'text/plain');
    req.headers.set(
      'X-Support-Viewer',
      encodeURIComponent(JSON.stringify(viewer))
    );
    expect((await supportFileResponse(req)).ok).toBe(false);
    expect(req.bodyUsed).toBe(false);
  }
  expect(mocks.authorize).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  const valid = upload(Buffer.from('test'), 'text/plain');
  valid.headers.set(
    'X-Support-Viewer',
    encodeURIComponent(
      JSON.stringify({ owner: actor, organization: 'selected-org' })
    )
  );
  expect((await supportFileResponse(valid)).ok).toBe(true);
  expect(mocks.upload).toHaveBeenCalledOnce();
});

it('refuses revoked browsers before upload decoding and before returning downloaded bytes', async () => {
  const req = upload(Buffer.from('test'), 'text/plain');
  mocks.verify.mockRejectedValueOnce(Error('revoked'));
  expect((await supportFileResponse(req)).ok).toBe(false);
  expect(req.bodyUsed).toBe(false);
  expect(mocks.upload).not.toHaveBeenCalled();
  mocks.verify
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(Error('revoked'));
  mocks.read.mockResolvedValue({
    content: Buffer.from('private'),
    mime: 'text/plain',
    filename: 'file.txt',
  });
  const response = await supportFileResponse(new Request(url));
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('');
  expect(response.headers.has('content-disposition')).toBe(false);
});
