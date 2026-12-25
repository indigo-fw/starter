# Generated video validation

The private-generation pipeline accepts bounded MP4/WebM bytes, not URLs or caller-selected files. Network acquisition belongs to downloadPublicMedia. Header selection forces the MOV or Matroska demuxer; each tool invocation enables only file input. MOV external tracks and absolute external paths are explicitly disabled. Tools receive fixed filenames inside a fresh private temporary directory, with no shell interpolation.

FFprobe supplies measured stream/container metadata. Limits are200MiB input/output, one video and at most one audio stream,4096px per axis,120fps and300seconds. MP4 video codecs: H264, HEVC, AV1; audio: AAC, MP3, Opus. WebM video codecs: VP8, VP9, AV1; audio: Opus, Vorbis. Cover-art-only, subtitle/data/attachment streams and unsupported codecs are rejected. Audio is limited to8 channels and8-192kHz. These are explicit compatibility limits, not a promise of browser support for every allowed codec.

FFmpeg decodes all selected streams with errors fatal, then remuxes without quality-changing re-encoding. Container/stream tags and chapters are removed; MP4 gets faststart. Codec payload metadata is not claimed scrubbed. Output size, dimensions and duration are checked again. This is validation/normalization, not video optimization or proof that native parsers have no vulnerabilities.

One120second abort deadline covers probe/decode/remux; each child has bounded128KiB captured output, a64MiB maximum individual allocation and2 decoder threads. These do not cap aggregate native-process memory; deploy workers with OS/container memory/CPU and concurrency limits. Tool errors are redacted. Cancellation and output-limit failures kill the child and await its close before removing temporary files. Process/host crashes can leave a temporary directory; lease-aware scavenging remains future work.

Operators must install maintained FFmpeg and FFprobe binaries. The Docker runtime and unit-test CI install the ffmpeg package. FFMPEG_PATH and FFPROBE_PATH may select trusted native executables; prefer actual binaries rather than launcher shims so cancellation targets the decoder process. Tool availability is checked before paid video dispatch. Missing tools or invalid files fail closed and preserve existing journal/settlement recovery semantics. No provider URL, arbitrary request argument or customer-selected executable reaches a subprocess.

Tests use synthetic local MP4/WebM, actual decode/remux/frame counts, invalid containers and metadata, missing tools and an abort-before-close lifecycle fixture. Production container build and real-provider compatibility remain separate verification gates.

Primary references: [FFmpeg protocol controls](https://ffmpeg.org/ffmpeg-protocols.html), [MOV demuxer options](https://ffmpeg.org/ffmpeg-formats.html#mov_002fmp4_002f3gp), [FFprobe metadata](https://ffmpeg.org/ffprobe.html), [FFmpeg processing and output limits](https://ffmpeg.org/ffmpeg.html). Reviewed2026-10-21.

## Explicit reviewed tools

The optional final runner argument to validateGeneratedVideo and
normalizeCuratedAudio supports operation-scoped executable review without global
environment changes. Omitting it preserves existing behavior. runMediaTool accepts
an optional explicit executable path after its existing arguments and preserves
abort/close cleanup, output bounds and error behavior.

reviewed-media-tools.ts first inspects canonical regular local file bytes without
execution. Explicit qualification checks both independently reviewed identities
before bounded -version probes, retaining exact stdout hashes. A reviewed runner
checks host platform/architecture and both files/versions before returning, then
streams full file SHA256 before and after each invocation. Caller arguments and
manifest objects are snapshotted. Errors do not expose filenames or tool output.

Fingerprints cover the selected executable files, not a launcher target, dependent
DLL, OS runtime or privileged concurrent replacement between hash and exec. Use
actual executables in protected immutable directories, never PATH launcher shims.
Apply separate runtime/library and native capability acceptance. The Windows
fixture evidence does not establish Linux deployment readiness.
