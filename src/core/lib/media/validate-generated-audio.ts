import { TRPCError } from '@trpc/server';

export const GENERATED_AUDIO_SAMPLE_RATE = 24000;
export const MAX_GENERATED_AUDIO_SECONDS = 180;
export const MAX_GENERATED_PCM_BYTES =
  GENERATED_AUDIO_SAMPLE_RATE * 2 * MAX_GENERATED_AUDIO_SECONDS;
export const MAX_GENERATED_AUDIO_BYTES = MAX_GENERATED_PCM_BYTES + 44;
function invalid(): never {
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: 'Invalid generated PCM audio',
  });
}
/** TTS contract: bounded canonical 24 kHz, mono, Int16LE PCM, with no metadata chunks. */
export function generatedPcmToWav(base64: string) {
  if (
    base64.length < 4 ||
    base64.length > Math.ceil(MAX_GENERATED_PCM_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
  )
    invalid();
  const pcm = Buffer.from(base64, 'base64');
  if (
    pcm.toString('base64') !== base64 ||
    pcm.length < 2 ||
    pcm.length % 2 !== 0 ||
    pcm.length > MAX_GENERATED_PCM_BYTES
  )
    invalid();
  const bytes = Buffer.alloc(44 + pcm.length);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(GENERATED_AUDIO_SAMPLE_RATE, 24);
  bytes.writeUInt32LE(GENERATED_AUDIO_SAMPLE_RATE * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(pcm.length, 40);
  pcm.copy(bytes, 44);
  return validateGeneratedAudio(bytes);
}
/** Reject unknown/trailing chunks and inconsistent headers, never trust a declared MIME type. */
export function validateGeneratedAudio(input: Uint8Array) {
  if (input.byteLength < 46 || input.byteLength > MAX_GENERATED_AUDIO_BYTES)
    invalid();
  const bytes = Buffer.from(input);
  if (
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('ascii', 8, 12) !== 'WAVE' ||
    bytes.toString('ascii', 12, 16) !== 'fmt ' ||
    bytes.readUInt32LE(16) !== 16 ||
    bytes.readUInt16LE(20) !== 1 ||
    bytes.readUInt16LE(22) !== 1 ||
    bytes.readUInt32LE(24) !== GENERATED_AUDIO_SAMPLE_RATE ||
    bytes.readUInt32LE(28) !== GENERATED_AUDIO_SAMPLE_RATE * 2 ||
    bytes.readUInt16LE(32) !== 2 ||
    bytes.readUInt16LE(34) !== 16 ||
    bytes.toString('ascii', 36, 40) !== 'data' ||
    bytes.readUInt32LE(40) !== bytes.length - 44 ||
    (bytes.length - 44) % 2 !== 0
  )
    invalid();
  return {
    bytes,
    mimeType: 'audio/wav' as const,
    extension: 'wav' as const,
    duration: (bytes.length - 44) / (GENERATED_AUDIO_SAMPLE_RATE * 2),
  };
}
