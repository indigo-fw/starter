import { type MediaToolRunner, runMediaTool } from './validate-generated-video';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const MAX_MEDIA_EXECUTABLE_BYTES = 512 * 1024 * 1024;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const executable = z
  .object({
    name: z.enum(['ffmpeg', 'ffprobe']),
    path: z.string().min(1).max(4096),
    bytes: z.number().int().positive().max(MAX_MEDIA_EXECUTABLE_BYTES),
    sha256: sha,
  })
  .strict();
const target = {
  version: z.literal(1),
  platform: z.enum(['win32', 'linux', 'darwin']),
  arch: z.enum(['x64', 'arm64']),
};
const files = z
  .array(executable)
  .length(2)
  .refine(
    (values) => values[0]?.name === 'ffmpeg' && values[1]?.name === 'ffprobe',
    'Exact ordered media executable pair required'
  );
export const mediaToolFilePlanSchema = z
  .object({
    ...target,
    kind: z.literal('reviewed-media-tool-files'),
    executables: files,
  })
  .strict();
export const reviewedMediaToolsSchema = z
  .object({
    ...target,
    kind: z.literal('reviewed-media-tools'),
    executables: z
      .array(executable.extend({ versionOutputSha256: sha }).strict())
      .length(2)
      .refine(
        (values) =>
          values[0]?.name === 'ffmpeg' && values[1]?.name === 'ffprobe',
        'Exact ordered media executable pair required'
      ),
  })
  .strict();
export type MediaToolFilePlan = z.infer<typeof mediaToolFilePlanSchema>;
export type ReviewedMediaTools = z.infer<typeof reviewedMediaToolsSchema>;
const hash = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');
export const mediaToolFilePlanDigest = (value: unknown) =>
  hash(JSON.stringify(mediaToolFilePlanSchema.parse(value)));
function unavailable(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Reviewed media executable identity or runtime capability changed',
  });
}
function host(value: { platform: string; arch: string }) {
  if (value.platform !== process.platform || value.arch !== process.arch)
    unavailable();
}
async function measure(
  name: 'ffmpeg' | 'ffprobe',
  input: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  if (
    !path.isAbsolute(input) ||
    input !== path.resolve(input) ||
    input.includes('\0') ||
    /^(?:\\\\|\/\/)/.test(input)
  )
    unavailable();
  for (let current = path.dirname(input); ; current = path.dirname(current)) {
    const info = await fs.lstat(current);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await fs.realpath(current)) !== current
    )
      unavailable();
    if (path.dirname(current) === current) break;
  }
  const before = await fs.lstat(input, { bigint: true });
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== BigInt(1) ||
    before.size < BigInt(1) ||
    before.size > BigInt(MAX_MEDIA_EXECUTABLE_BYTES) ||
    (await fs.realpath(input)) !== input
  )
    unavailable();
  const handle = await fs.open(input, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.ino !== before.ino ||
      opened.dev !== before.dev ||
      opened.size !== before.size ||
      opened.mtimeNs !== before.mtimeNs ||
      opened.ctimeNs !== before.ctimeNs
    )
      unavailable();
    const digest = createHash('sha256'),
      buffer = Buffer.alloc(1024 * 1024);
    let size = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > MAX_MEDIA_EXECUTABLE_BYTES || BigInt(size) > before.size)
        unavailable();
      digest.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true }),
      current = await fs.lstat(input, { bigint: true });
    if (
      BigInt(size) !== before.size ||
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs ||
      current.ino !== opened.ino ||
      current.dev !== opened.dev ||
      current.size !== opened.size ||
      current.mtimeNs !== opened.mtimeNs ||
      current.ctimeNs !== opened.ctimeNs ||
      (await fs.realpath(input)) !== input
    )
      unavailable();
    return { name, path: input, bytes: size, sha256: digest.digest('hex') };
  } finally {
    await handle.close();
  }
}
async function exact(file: z.infer<typeof executable>, signal?: AbortSignal) {
  try {
    const current = await measure(file.name, file.path, signal);
    if (current.bytes !== file.bytes || current.sha256 !== file.sha256)
      unavailable();
  } catch {
    unavailable();
  }
}
/** Inspects local bytes only. No binary is executed and PATH/environment fallback is never used. */
export async function inspectMediaToolFiles(
  paths: { ffmpeg: string; ffprobe: string },
  signal?: AbortSignal
): Promise<MediaToolFilePlan> {
  try {
    return mediaToolFilePlanSchema.parse({
      version: 1,
      kind: 'reviewed-media-tool-files',
      platform: process.platform,
      arch: process.arch,
      executables: [
        await measure('ffmpeg', paths.ffmpeg, signal),
        await measure('ffprobe', paths.ffprobe, signal),
      ],
    });
  } catch {
    unavailable();
  }
}
async function version(file: z.infer<typeof executable>) {
  const signal = AbortSignal.timeout(5000);
  await exact(file, signal);
  const result = await runMediaTool(
    file.name,
    ['-version'],
    signal,
    path.dirname(file.path),
    file.path
  );
  await exact(file, signal);
  if (
    !result.stdout.startsWith(file.name + ' version ') ||
    Buffer.byteLength(result.stdout) > 128 * 1024
  )
    unavailable();
  return hash(result.stdout);
}
/** Explicit qualification executes only -version, after both independent file identities are checked. */
export async function qualifyMediaToolFiles(
  value: unknown,
  expectedPlanDigest: string
): Promise<ReviewedMediaTools> {
  try {
    const plan = mediaToolFilePlanSchema.parse(value);
    host(plan);
    if (mediaToolFilePlanDigest(plan) !== sha.parse(expectedPlanDigest))
      unavailable();
    for (const file of plan.executables) await exact(file);
    const executables = [];
    for (const file of plan.executables)
      executables.push({ ...file, versionOutputSha256: await version(file) });
    return reviewedMediaToolsSchema.parse({
      ...plan,
      kind: 'reviewed-media-tools',
      executables,
    });
  } catch {
    unavailable();
  }
}
/** Local file fingerprints do not attest a dependent DLL, OS runtime or privileged concurrent replacement. */
export async function createReviewedMediaToolRunner(
  value: unknown
): Promise<MediaToolRunner> {
  try {
    const manifest = reviewedMediaToolsSchema.parse(value);
    host(manifest);
    for (const file of manifest.executables) await exact(file);
    for (const file of manifest.executables)
      if ((await version(file)) !== file.versionOutputSha256) unavailable();
    return async (name, rawArgs, signal, directory) => {
      const args = z
          .array(z.string().max(8192))
          .max(128)
          .parse([...rawArgs]),
        file = manifest.executables.find((file) => file.name === name);
      if (!file) unavailable();
      await exact(file, signal);
      try {
        return await runMediaTool(name, args, signal, directory, file.path);
      } finally {
        await exact(file, signal);
      }
    };
  } catch {
    unavailable();
  }
}
