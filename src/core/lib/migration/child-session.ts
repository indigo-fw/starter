import { TRPCError } from '@trpc/server';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';

const limitsSchema = z
  .object({
    maximumFrameBytes: z.number().int().min(32).max(65536).default(65536),
    maximumTotalBytes: z
      .number()
      .int()
      .min(32)
      .max(4 * 1024 * 1024)
      .default(4 * 1024 * 1024),
    maximumMessages: z.number().int().min(1).max(256).default(256),
    maximumStderrBytes: z.number().int().min(0).max(65536).default(0),
    maximumMs: z.number().int().min(1).max(3600000).default(3600000),
  })
  .strict();
export type ChildSessionLimits = z.input<typeof limitsSchema>;
interface Child {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null) => void): unknown;
  kill(): boolean;
}
function refused(): TRPCError {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Owned child session refused; preserve uncertain work and its journal',
  });
}
function encode(value: unknown, maximum: number) {
  const body = JSON.stringify(value);
  if (!body || Buffer.byteLength(body) + 1 > maximum) throw refused();
  return body + '\n';
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw refused();
  return value as Record<string, unknown>;
}

/** Own the caller's child handle, not a PID. A deadline/kill/error never substitutes for its close event. */
export function createChildSession(
  child: Child,
  options: ChildSessionLimits = {}
) {
  const limits = limitsSchema.parse(options);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer: Buffer = Buffer.alloc(0);
  let received = 0,
    sent = 0,
    stderr = 0,
    sequence = 0;
  let failed = false,
    reportedFailure = false,
    closing = false,
    closed = false;
  let busy = false,
    code: number | null = null;
  let pending:
    | {
        id: number;
        resolve(value: unknown): void;
        reject(error: unknown): void;
      }
    | undefined;
  let finishClose: () => void = () => {};
  const closure = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  const stop = () => {
    if (failed) return;
    failed = true;
    pending?.reject(refused());
    pending = undefined;
    buffer.fill(0);
    buffer = Buffer.alloc(0);
    if (!closed)
      try {
        child.kill();
      } catch {
        /* Keep waiting for this handle's close event. */
      }
  };
  const timer = setTimeout(stop, limits.maximumMs);
  child.once('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.length;
    if (stderr > limits.maximumStderrBytes) stop();
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (failed) return;
    try {
      received += chunk.length;
      if (!pending || received > limits.maximumTotalBytes) throw refused();
      buffer = Buffer.concat([buffer, chunk]);
      let at: number;
      while ((at = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, at);
        buffer = buffer.subarray(at + 1);
        if (line.length + 1 > limits.maximumFrameBytes) throw refused();
        const message = record(JSON.parse(decoder.decode(line)));
        if (
          !pending ||
          Object.keys(message).length !== 2 ||
          message.id !== pending.id
        )
          throw refused();
        if (message.refused === true) throw refused();
        if (!Object.hasOwn(message, 'result')) throw refused();
        const current = pending;
        pending = undefined;
        current.resolve(message.result);
      }
      if (
        (!pending && buffer.length) ||
        buffer.length + 1 > limits.maximumFrameBytes
      )
        throw refused();
    } catch {
      stop();
    }
  });
  child.once('close', (exitCode) => {
    closed = true;
    code = exitCode;
    clearTimeout(timer);
    if (buffer.length) stop();
    if (!closing || exitCode !== 0 || pending) stop();
    pending?.reject(refused());
    finishClose();
  });
  return Object.freeze({
    async request(payload: unknown): Promise<unknown> {
      try {
        if (
          failed ||
          closing ||
          closed ||
          busy ||
          sequence >= limits.maximumMessages ||
          payload === undefined
        )
          throw refused();
        busy = true;
        const id = ++sequence;
        const frame = encode({ id, payload }, limits.maximumFrameBytes);
        sent += Buffer.byteLength(frame);
        if (
          sent > limits.maximumTotalBytes ||
          !Object.hasOwn(JSON.parse(frame), 'payload')
        )
          throw refused();
        const reply = new Promise<unknown>((resolve, reject) => {
          pending = { id, resolve, reject };
          try {
            child.stdin.write(frame, (error) => {
              if (error) stop();
            });
          } catch {
            stop();
          }
        });
        const result = await reply;
        if (failed) throw refused();
        return result;
      } catch {
        stop();
        await closure;
        reportedFailure = true;
        throw refused();
      } finally {
        busy = false;
      }
    },
    async close() {
      if (!closing && !closed) {
        closing = true;
        if (busy || failed) stop();
        else
          try {
            child.stdin.end();
          } catch {
            stop();
          }
      }
      await closure;
      if ((failed || code !== 0) && !reportedFailure) throw refused();
    },
  });
}

/** Sequential bounded JSON-lines only. Handler owns request validation, authority and transaction lifetime. */
export async function serveChildSession(input: {
  readable: Readable;
  writable: Writable;
  handle(payload: unknown): Promise<unknown>;
  dispose(): Promise<void>;
  limits?: ChildSessionLimits;
}) {
  const checked = limitsSchema.safeParse(input.limits ?? {});
  if (!checked.success) {
    input.readable.destroy();
    try {
      await input.dispose();
    } catch {
      throw refused();
    }
    throw refused();
  }
  const limits = checked.data;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer: Buffer = Buffer.alloc(0);
  let received = 0,
    sent = 0,
    sequence = 0,
    expired = false;
  let outputFailed = false;
  const onOutputError = () => {
    outputFailed = true;
    input.readable.destroy(refused());
  };
  input.writable.on('error', onOutputError);
  const timer = setTimeout(() => {
    expired = true;
    input.readable.destroy(refused());
  }, limits.maximumMs);
  const write = async (value: unknown) => {
    const frame = encode(value, limits.maximumFrameBytes);
    sent += Buffer.byteLength(frame);
    if (sent > limits.maximumTotalBytes) throw refused();
    await new Promise<void>((resolve, reject) => {
      try {
        input.writable.write(frame, (error) => {
          if (error) {
            outputFailed = true;
            reject(refused());
          } else resolve();
        });
      } catch {
        outputFailed = true;
        reject(refused());
      }
    });
  };
  try {
    for await (const chunk of input.readable) {
      if (!(chunk instanceof Uint8Array) || expired) throw refused();
      received += chunk.length;
      if (received > limits.maximumTotalBytes) throw refused();
      buffer = Buffer.concat([buffer, chunk]);
      let at: number;
      while ((at = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, at);
        buffer = buffer.subarray(at + 1);
        if (
          expired ||
          line.length + 1 > limits.maximumFrameBytes ||
          sequence >= limits.maximumMessages
        )
          throw refused();
        const message = record(JSON.parse(decoder.decode(line)));
        if (
          Object.keys(message).length !== 2 ||
          message.id !== sequence + 1 ||
          !Object.hasOwn(message, 'payload')
        )
          throw refused();
        sequence++;
        try {
          const result = await input.handle(message.payload);
          if (expired || outputFailed || result === undefined) throw refused();
          await write({ id: sequence, result });
        } catch {
          if (!expired && !outputFailed)
            await write({ id: sequence, refused: true });
          throw refused();
        }
      }
      if (buffer.length + 1 > limits.maximumFrameBytes) throw refused();
    }
    if (expired || buffer.length) throw refused();
    return Object.freeze({ messages: sequence });
  } catch {
    throw refused();
  } finally {
    clearTimeout(timer);
    input.readable.destroy();
    input.writable.off('error', onOutputError);
    try {
      await input.dispose();
    } catch {
      throw refused();
    }
  }
}
