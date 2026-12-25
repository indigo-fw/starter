import { TRPCError } from '@trpc/server';
import sharp from 'sharp';

import { configureSharp } from '@/core/lib/media-processing';

export const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;
/** Raster-only, fully decoded and re-encoded; never preserve untrusted metadata or SVG. */
export async function validateGeneratedImage(bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_GENERATED_IMAGE_BYTES)
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Generated image exceeds its byte limit',
    });
  const png = bytes
    .subarray(0, 8)
    .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp =
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!png && !jpeg && !webp)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Unsupported generated image format',
    });
  configureSharp(sharp);
  try {
    const input = sharp(bytes, {
      limitInputPixels: 32 * 1024 * 1024,
      failOn: 'warning',
    }).timeout({ seconds: 20 });
    const metadata = await input.metadata();
    if (
      (metadata.pages ?? 1) !== 1 ||
      !['png', 'jpeg', 'webp'].includes(metadata.format ?? '')
    )
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Generated image must be a single raster frame',
      });
    const { data, info } = await input
      .rotate()
      .resize(4096, 4096, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer({ resolveWithObject: true });
    if (!data.length || data.length > MAX_GENERATED_IMAGE_BYTES)
      throw new TRPCError({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Normalized image exceeds its byte limit',
      });
    return {
      bytes: data,
      mimeType: 'image/png' as const,
      extension: 'png' as const,
      width: info.width,
      height: info.height,
    };
  } catch (cause) {
    if (cause instanceof TRPCError) throw cause;
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Generated image could not be decoded',
    });
  }
}
