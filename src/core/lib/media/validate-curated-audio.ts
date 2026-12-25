import { type MediaToolRunner, runMediaTool } from './validate-generated-video';
import { TRPCError } from '@trpc/server';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const MAX_CURATED_AUDIO_BYTES = 8 * 1024 * 1024;
export const MAX_CURATED_AUDIO_SECONDS = 300;
type Container = 'mp4' | 'wav' | 'mp3' | 'ogg' | 'webm';
const probeSchema = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().max(32),
        codec_name: z.string().max(32),
        channels: z.number().int(),
        sample_rate: z.string().max(16),
      })
    )
    .length(1),
  format: z.object({
    duration: z.string().max(32),
    format_name: z.string().max(100),
  }),
});
function invalid(message = 'Curated audio could not be validated') {
  return new TRPCError({ code: 'BAD_REQUEST', message });
}
function containerOf(bytes: Buffer): Container {
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
  if (
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE'
  )
    return 'wav';
  if (
    bytes.toString('ascii', 0, 3) === 'ID3' ||
    (bytes[0] === 255 && ((bytes[1] ?? 0) & 224) === 224)
  )
    return 'mp3';
  if (bytes.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])))
    return 'webm';
  throw invalid('Unsupported curated audio container');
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
    container === 'mp4' ? 'mov' : container === 'webm' ? 'matroska' : container,
    ...(container === 'mp4'
      ? ['-enable_drefs', '0', '-use_absolute_path', '0']
      : []),
  ];
}
export function inspectCuratedAudioProbe(
  raw: unknown,
  container: Container,
  canonical = false
) {
  const value = probeSchema.safeParse(raw);
  if (!value.success) throw invalid();
  const audio = value.data.streams[0];
  if (!audio) throw invalid();
  const codecs: Record<Container, readonly string[]> = {
    mp4: ['aac'],
    wav: ['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le'],
    mp3: ['mp3'],
    ogg: ['vorbis', 'opus'],
    webm: ['vorbis', 'opus'],
  };
  const duration = Number(value.data.format.duration),
    rate = Number(audio.sample_rate);
  if (
    audio.codec_type !== 'audio' ||
    !codecs[container].includes(audio.codec_name) ||
    audio.channels < 1 ||
    audio.channels > 2 ||
    !Number.isSafeInteger(rate) ||
    rate < 8000 ||
    rate > 96000 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > MAX_CURATED_AUDIO_SECONDS ||
    !value.data.format.format_name
      .split(',')
      .includes(container === 'mp4' ? 'mp4' : container)
  )
    throw invalid('Unsupported curated audio stream or duration');
  if (
    canonical &&
    (container !== 'mp4' ||
      audio.codec_name !== 'aac' ||
      rate !== 48000 ||
      audio.channels !== 2)
  )
    throw invalid('Unexpected normalized audio format');
  return { duration };
}
/** Only bounded local bytes enter tools; source URLs, metadata and extra streams never survive publication. */
export async function normalizeCuratedAudio(
  input: Uint8Array,
  signal?: AbortSignal,
  runTool: MediaToolRunner = runMediaTool
) {
  if (typeof window !== 'undefined')
    throw invalid('Audio normalization requires a server runtime');
  if (input.byteLength < 12)
    throw invalid('Curated audio is empty or truncated');
  if (input.byteLength > MAX_CURATED_AUDIO_BYTES)
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Curated audio exceeds its byte limit',
    });
  const bytes = Buffer.from(input),
    container = containerOf(bytes),
    controller = new AbortController();
  const cancel = () => controller.abort(),
    timer = setTimeout(cancel, 60000);
  timer.unref?.();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let directory: string | undefined;
  const tool = (name: 'ffmpeg' | 'ffprobe', args: string[]) =>
    runTool(name, args, controller.signal, directory);
  const probe = async (
    filename: string,
    kind: Container,
    canonical = false
  ) => {
    const result = await tool('ffprobe', [
      '-v',
      'error',
      ...inputOptions(kind),
      '-show_entries',
      'stream=codec_type,codec_name,channels,sample_rate:format=duration,format_name',
      '-of',
      'json',
      filename,
    ]);
    return inspectCuratedAudioProbe(
      JSON.parse(result.stdout) as unknown,
      kind,
      canonical
    );
  };
  try {
    controller.signal.throwIfAborted();
    directory = await fs.mkdtemp(
      path.join(path.resolve(os.tmpdir()), 'indigo-audio-')
    );
    await fs.writeFile(path.join(directory, 'input'), bytes, {
      flag: 'wx',
      mode: 0o600,
    });
    const before = await probe('input', container);
    await tool('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-n',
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
      '0:a:0',
      '-vn',
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
      '-map_metadata:s',
      '-1',
      '-map_chapters',
      '-1',
      '-c:a',
      'aac',
      '-profile:a',
      'aac_low',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-threads',
      '2',
      '-t',
      '301',
      '-fs',
      String(MAX_CURATED_AUDIO_BYTES),
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      'output',
    ]);
    const size = (await fs.stat(path.join(directory, 'output'))).size;
    if (size < 1 || size >= MAX_CURATED_AUDIO_BYTES)
      throw invalid('Normalized audio exceeds its byte limit');
    const after = await probe('output', 'mp4', true);
    if (Math.abs(after.duration - before.duration) > 0.25)
      throw invalid('Audio duration changed during normalization');
    const output = await fs.readFile(path.join(directory, 'output'));
    controller.signal.throwIfAborted();
    return {
      bytes: output,
      mimeType: 'audio/mp4' as const,
      extension: 'm4a' as const,
      duration: after.duration,
    };
  } catch (cause) {
    if (controller.signal.aborted)
      throw new TRPCError({
        code: 'TIMEOUT',
        message: 'Curated audio normalization was interrupted',
      });
    if (cause instanceof TRPCError) throw cause;
    throw invalid(
      'Curated audio normalization failed; check media-tool availability'
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (directory) {
      if (
        path.dirname(directory) !== path.resolve(os.tmpdir()) ||
        !path.basename(directory).startsWith('indigo-audio-')
      )
        throw invalid('Invalid audio staging directory');
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
}
