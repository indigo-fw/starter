import { verifySupportBrowser } from './form-receipt';
import {
  authorizeSupportUpload,
  fileTarget,
  filesInstalled,
  limitFor,
  readSupportFile,
  uploadSupportFile,
} from './private-files';
import { matchesTicketViewer, ticketViewer } from './ticket-viewer';
import { TRPCError } from '@trpc/server';
import sharp from 'sharp';
import { z } from 'zod';

import { checkRateLimit } from '@/core/lib/infra/rate-limit';
import { getRequestRedis } from '@/core/lib/infra/redis';
import {
  getUploadMaxImagePx,
  normalizeImage,
} from '@/core/lib/media/normalize-image';
import { validateGeneratedVideo } from '@/core/lib/media/validate-generated-video';
import { sentFromSameHost } from '@/core/lib/site/same-host';
import { createTRPCContext } from '@/server/trpc';

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};
function failed(status = 404) {
  return new Response(null, { status, headers });
}
export async function readUpload(req: Request, mime: string) {
  const max = limitFor(mime);
  const length = Number(req.headers.get('content-length'));
  if (
    !max ||
    !req.body ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > max ||
    req.headers.has('content-encoding')
  )
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE' });
  const reader = req.body.getReader();
  const raw = Buffer.alloc(length);
  let offset = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength > length - offset)
        throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE' });
      raw.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (offset !== length) throw new TRPCError({ code: 'BAD_REQUEST' });
  if (mime === 'text/plain') {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    if (value.includes(String.fromCharCode(0)) || !value.trim())
      throw new TRPCError({ code: 'BAD_REQUEST' });
    return raw;
  }
  if (mime.startsWith('video/')) {
    const result = await validateGeneratedVideo(raw, req.signal);
    if (result.mimeType !== mime) throw new TRPCError({ code: 'BAD_REQUEST' });
    return result.bytes;
  }
  const source = sharp(raw, {
    limitInputPixels: 32000000,
    animated: true,
    failOn: 'error',
  });
  const metadata = await source.metadata();
  if (
    !metadata.width ||
    !metadata.height ||
    metadata.width * metadata.height > 32000000
  )
    throw new TRPCError({ code: 'BAD_REQUEST' });
  if (mime === 'image/gif' && metadata.format === 'gif') {
    if ((metadata.pages ?? 1) > 200)
      throw new TRPCError({ code: 'BAD_REQUEST' });
    return source.gif().toBuffer();
  }
  const image = await normalizeImage(raw, mime, {
    maxPx: getUploadMaxImagePx(),
  });
  if (!image.normalized || image.mimeType !== mime)
    throw new TRPCError({ code: 'BAD_REQUEST' });
  return image.buffer;
}
export async function supportFileResponse(req: Request) {
  try {
    const url = new URL(req.url);
    if (req.method !== 'GET' && req.method !== 'POST') return failed(405);
    if (
      req.method === 'POST' &&
      (!sentFromSameHost(req.headers) ||
        req.headers.get('x-support-file') !== '1')
    )
      return failed(403);
    const { db, session, activeOrganizationId } = await createTRPCContext({
      headers: req.headers,
    });
    const actor = session?.user.id;
    if (!actor || !session || !(await filesInstalled(db))) return failed();
    const verify = (tx: Parameters<typeof verifySupportBrowser>[0]) =>
      verifySupportBrowser(tx, {
        headers: req.headers,
        session,
        activeOrganizationId,
      });
    if (req.method === 'GET') {
      const id = z.string().uuid().safeParse(url.searchParams.get('id'));
      if (!id.success) return failed();
      const file = await db.transaction(async (tx) => {
        await verify(tx);
        const result = await readSupportFile(
          tx,
          actor,
          id.data,
          activeOrganizationId
        );
        await verify(tx);
        return result;
      });
      return new Response(new Uint8Array(file.content), {
        headers: {
          ...headers,
          'Content-Type': file.mime,
          'Content-Disposition': 'attachment; filename="' + file.filename + '"',
        },
      });
    }
    const expected = req.headers.get('x-support-viewer');
    if (expected !== null) {
      if (expected.length > 8192) return failed(403);
      const viewer = ticketViewer.parse(
        JSON.parse(decodeURIComponent(expected))
      );
      if (!matchesTicketViewer(viewer, actor, activeOrganizationId))
        return failed(403);
    }
    const target = fileTarget.parse({
      ticketId: url.searchParams.get('ticket') ?? undefined,
      staff: url.searchParams.get('staff') === '1',
    });
    // Never hold a session lock across network reads or file normalization.
    await db.transaction(async (tx) => {
      await verify(tx);
      await authorizeSupportUpload(tx, actor, target, activeOrganizationId);
    });
    const rate = await checkRateLimit(
      getRequestRedis(),
      'rl:support-file:' + actor,
      { windowMs: 3600000, maxRequests: 20 }
    );
    if (!rate.allowed) return failed(429);
    const mime = req.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
    const bytes = await readUpload(req, mime);
    return Response.json(
      await uploadSupportFile(
        db,
        actor,
        target,
        bytes,
        mime,
        activeOrganizationId,
        async (tx) => {
          await verify(tx);
        }
      ),
      { headers }
    );
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'PAYLOAD_TOO_LARGE') return failed(413);
      if (error.code === 'TOO_MANY_REQUESTS') return failed(429);
    }
    return failed(req.method === 'GET' ? 404 : 400);
  }
}
