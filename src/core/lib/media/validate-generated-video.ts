import { TRPCError } from '@trpc/server';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const MAX_GENERATED_VIDEO_BYTES = 200 * 1024 * 1024;

const probeSchema = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().max(32),
        codec_name: z.string().max(32),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        avg_frame_rate: z.string().max(32).optional(),
        channels: z.number().int().optional(),
        sample_rate: z.string().max(16).optional(),
        disposition: z.object({ attached_pic: z.number().int() }).optional(),
      })
    )
    .min(1)
    .max(2),
  format: z.object({
    duration: z.string().max(32),
    format_name: z.string().max(100),
  }),
});
type Container = 'mp4' | 'webm';
function invalid(message = 'Generated video could not be validated') {
  return new TRPCError({ code: 'BAD_REQUEST', message });
}
function inputOptions(container: Container) {
  return [
    '-protocol_whitelist',
    'file',
    '-max_alloc',
    '67108864',
    '-threads',
    '2',
    '-f',
    container === 'mp4' ? 'mov' : 'matroska',
    ...(container === 'mp4'
      ? ['-enable_drefs', '0', '-use_absolute_path', '0']
      : []),
  ];
}
export function inspectVideoProbe(value: unknown, container: Container) {
  const parsed = probeSchema.safeParse(value);
  if (!parsed.success) throw invalid();
  const { streams, format } = parsed.data;
  const videos = streams.filter((s) => s.codec_type === 'video'),
    audio = streams.filter((s) => s.codec_type === 'audio');
  const video = videos[0];
  const sound = audio[0];
  if (
    videos.length !== 1 ||
    audio.length > 1 ||
    streams.length !== videos.length + audio.length ||
    !video ||
    video.disposition?.attached_pic ||
    !video.width ||
    !video.height ||
    video.width > 4096 ||
    video.height > 4096 ||
    video.width < 1 ||
    video.height < 1
  )
    throw invalid('Unsupported generated video streams or dimensions');
  if (
    !(
      container === 'mp4' ? ['h264', 'hevc', 'av1'] : ['vp8', 'vp9', 'av1']
    ).includes(video.codec_name)
  )
    throw invalid('Unsupported generated video codec');
  if (
    sound &&
    (!(
      container === 'mp4' ? ['aac', 'mp3', 'opus'] : ['opus', 'vorbis']
    ).includes(sound.codec_name) ||
      !sound.channels ||
      sound.channels > 8 ||
      sound.channels < 1 ||
      !sound.sample_rate ||
      !Number.isSafeInteger(Number(sound.sample_rate)) ||
      Number(sound.sample_rate) > 192000 ||
      Number(sound.sample_rate) < 8000)
  )
    throw invalid('Unsupported generated audio stream');
  const duration = Number(format.duration);
  const rate = /^(\d+)\/(\d+)$/.exec(video.avg_frame_rate ?? '');
  const fps = rate ? Number(rate[1]) / Number(rate[2]) : NaN;
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > 300 ||
    !Number.isFinite(fps) ||
    fps <= 0 ||
    fps > 120
  )
    throw invalid('Generated video duration or frame rate exceeds its limit');
  if (
    !format.format_name
      .split(',')
      .includes(container === 'mp4' ? 'mp4' : 'webm')
  )
    throw invalid('Unexpected generated video container');
  return { width: video.width, height: video.height, duration };
}

export type MediaToolRunner = (
  name: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal: AbortSignal,
  directory?: string
) => Promise<{ stdout: string }>;

export async function runMediaTool(
  name: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal: AbortSignal,
  directory?: string,
  executablePath?: string
) {
  signal.throwIfAborted();
  const executable =
    executablePath ??
    (process.env[name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'] || name);
  // execFile's abort callback can precede process close. Keep temporary files until exit.
  return new Promise<{ stdout: string }>((resolve, reject) => {
    let failure: unknown;
    let output = '';
    const child = execFile(
      executable,
      args,
      {
        cwd: directory,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 128 * 1024,
        signal: signal,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        failure = error;
        output = stdout;
      }
    );
    child.once('close', (code) => {
      if (failure) reject(failure);
      else if (code !== 0) reject(invalid());
      else resolve({ stdout: output });
    });
  });
}

/** Reject a missing runtime dependency before dispatching a billable provider job. */
export async function ensureVideoTools(): Promise<void> {
  const signal = AbortSignal.timeout(5000);
  try {
    for (const name of ['ffmpeg', 'ffprobe'] as const) {
      const { stdout } = await runMediaTool(name, ['-version'], signal);
      if (!stdout.startsWith(name + ' version')) throw invalid();
    }
  } catch {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Video processing tools are unavailable',
    });
  }
}

/** Downloads happen separately. These tools only see bounded bytes in a private temporary directory. */
export async function validateGeneratedVideo(
  input: Buffer,
  signal?: AbortSignal,
  runTool: MediaToolRunner = runMediaTool
) {
  if (typeof window !== 'undefined')
    throw invalid('Video validation requires a server runtime');
  if (!input.length || input.length > MAX_GENERATED_VIDEO_BYTES)
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Generated video exceeds its byte limit',
    });
  const container: Container =
    input.toString('ascii', 4, 8) === 'ftyp'
      ? 'mp4'
      : input.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
        ? 'webm'
        : (() => {
            throw invalid('Unsupported generated video container');
          })();
  const bytes = Buffer.from(input);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 120_000);
  timer.unref?.();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let directory: string | undefined;
  const tool = (name: 'ffmpeg' | 'ffprobe', args: string[]) =>
    runTool(name, args, controller.signal, directory);
  const probe = async (filename: string) => {
    const { stdout } = await tool('ffprobe', [
      '-v',
      'error',
      ...inputOptions(container),
      '-show_entries',
      'stream=codec_type,codec_name,width,height,avg_frame_rate,channels,sample_rate:stream_disposition=attached_pic:format=duration,format_name',
      '-of',
      'json',
      filename,
    ]);
    return inspectVideoProbe(JSON.parse(stdout) as unknown, container);
  };
  try {
    controller.signal.throwIfAborted();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-video-'));
    await fs.writeFile(path.join(directory, 'input'), bytes, {
      flag: 'wx',
      mode: 0o600,
    });
    const metadata = await probe('input');
    // Decode every supported stream; header probing alone accepts broken or empty payloads.
    await tool('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-xerror',
      '-max_error_rate',
      '0',
      '-abort_on',
      'empty_output',
      ...inputOptions(container),
      '-err_detect',
      'explode',
      '-i',
      'input',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-threads',
      '2',
      '-f',
      'null',
      '-',
    ]);
    await tool('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-n',
      ...inputOptions(container),
      '-i',
      'input',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-map_metadata',
      '-1',
      '-map_metadata:s',
      '-1',
      '-map_chapters',
      '-1',
      '-sn',
      '-dn',
      '-c',
      'copy',
      '-fs',
      String(MAX_GENERATED_VIDEO_BYTES),
      ...(container === 'mp4' ? ['-movflags', '+faststart'] : []),
      '-f',
      container,
      'output',
    ]);
    const size = (await fs.stat(path.join(directory, 'output'))).size;
    if (size < 1 || size >= MAX_GENERATED_VIDEO_BYTES)
      throw new TRPCError({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Validated video exceeds its byte limit',
      });
    const outputMetadata = await probe('output');
    if (
      Math.abs(outputMetadata.duration - metadata.duration) > 0.25 ||
      outputMetadata.width !== metadata.width ||
      outputMetadata.height !== metadata.height
    )
      throw invalid('Video changed during container normalization');
    const output = await fs.readFile(path.join(directory, 'output'));
    controller.signal.throwIfAborted();
    return {
      bytes: output,
      mimeType:
        container === 'mp4' ? ('video/mp4' as const) : ('video/webm' as const),
      extension: container,
      ...outputMetadata,
    };
  } catch (cause) {
    if (controller.signal.aborted)
      throw new TRPCError({
        code: 'TIMEOUT',
        message: 'Generated video validation was interrupted',
      });
    if (cause instanceof TRPCError) throw cause;
    // Tool output can contain local paths and embedded metadata; never expose it to customers or queue logs.
    throw invalid(
      'Generated video validation failed; inspect media-tool availability or recover the retained result'
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (directory) {
      if (
        path.dirname(directory) !== path.resolve(os.tmpdir()) ||
        !path.basename(directory).startsWith('indigo-video-')
      )
        throw invalid('Invalid video staging directory');
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
}
