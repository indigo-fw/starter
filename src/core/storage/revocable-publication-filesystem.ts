import { TRPCError } from '@trpc/server';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const MAX_REVOCABLE_PUBLICATION_BYTES = 16 * 1024 * 1024;
const uuid = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
const scopeSchema = z.object({ id: uuid, volumeId: uuid }).strict();
const descriptorSchema = scopeSchema
  .extend({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().positive().max(MAX_REVOCABLE_PUBLICATION_BYTES),
  })
  .strict();
export type PublicationScope = z.infer<typeof scopeSchema>;
export type PublicationDescriptor = z.infer<typeof descriptorSchema>;
const volumeSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('private-publication-volume'),
    id: uuid,
  })
  .strict();
const manifestSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('revocable-publication'),
    descriptor: descriptorSchema,
  })
  .strict();
const revokedSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('revoked-publication'),
    id: uuid,
  })
  .strict();
const PHASES = ['open', 'ready', 'closed'] as const;
type Phase = (typeof PHASES)[number];
const VOLUME = '.volume.json',
  MANIFEST = 'manifest.json',
  REVOKED = 'revoked.json',
  BLOB = 'blob';
function fail(
  code:
    | 'BAD_REQUEST'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'FORBIDDEN'
    | 'PRECONDITION_FAILED',
  message: string,
  cause?: unknown
): never {
  throw new TRPCError({ code, message, cause });
}
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}
function inside(root: string, candidate: string): boolean {
  const p = path.relative(root, candidate);
  return (
    p === '' ||
    (!p.startsWith('..' + path.sep) && p !== '..' && !path.isAbsolute(p))
  );
}
function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function scope(
  value: PublicationScope | PublicationDescriptor
): PublicationScope {
  const parsed = z.union([scopeSchema, descriptorSchema]).safeParse(value);
  if (!parsed.success) fail('BAD_REQUEST', 'Invalid publication identity');
  return { id: parsed.data.id, volumeId: parsed.data.volumeId };
}
function descriptor(value: PublicationDescriptor): PublicationDescriptor {
  const p = descriptorSchema.safeParse(value);
  if (!p.success) fail('BAD_REQUEST', 'Invalid publication descriptor');
  return Object.freeze(p.data);
}
export function describePublication(
  value: PublicationScope,
  bytes: Buffer
): PublicationDescriptor {
  const identity = scope(value);
  if (
    !Buffer.isBuffer(bytes) ||
    !bytes.length ||
    bytes.length > MAX_REVOCABLE_PUBLICATION_BYTES
  )
    fail('BAD_REQUEST', 'Publication size is invalid');
  return Object.freeze({
    ...identity,
    sha256: digest(bytes),
    size: bytes.length,
  });
}

/** Filesystem lifetime only. Callers authorize, retain references and journal each volume-bound intent before writing. */
export class RevocableFilesystemPublicationStore {
  private readonly root: string;
  private readonly publicRoots: string[];
  constructor(
    root = path.join(
      process.env.PRIVATE_STORAGE_DIR ??
        path.join(process.cwd(), '.private-storage'),
      'publications'
    )
  ) {
    if (typeof window !== 'undefined')
      fail('BAD_REQUEST', 'Publication storage requires a server runtime');
    this.root = path.resolve(root);
    this.publicRoots = [path.resolve('public'), path.resolve('uploads')];
    if (this.publicRoots.some((p) => inside(p, this.root)))
      fail('BAD_REQUEST', 'Publication storage cannot use a public directory');
  }
  private async publicDirectories(): Promise<string[]> {
    return Promise.all(
      this.publicRoots.map(async (p) => {
        try {
          return await fs.realpath(p);
        } catch (error) {
          if (hasCode(error, 'ENOENT')) return p;
          throw error;
        }
      })
    );
  }
  private async rootPath(create = false): Promise<string> {
    try {
      const publics = await this.publicDirectories();
      let ancestor = this.root;
      for (let depth = 0; ; depth++) {
        if (depth > 128)
          fail('BAD_REQUEST', 'Publication root ancestry exceeds limit');
        try {
          const actual = await fs.realpath(ancestor);
          const projected = path.resolve(
            actual,
            path.relative(ancestor, this.root)
          );
          if (publics.some((p) => inside(p, projected)))
            fail(
              'BAD_REQUEST',
              'Publication storage resolves to a public directory'
            );
          break;
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
          const parent = path.dirname(ancestor);
          if (parent === ancestor) throw error;
          ancestor = parent;
        }
      }
      if (create) await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      const actual = await fs.realpath(this.root);
      if (publics.some((p) => inside(p, actual)))
        fail(
          'BAD_REQUEST',
          'Publication storage resolves to a public directory'
        );
      if (!(await fs.stat(actual)).isDirectory())
        fail('PRECONDITION_FAILED', 'Publication volume is unavailable');
      return actual;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail('PRECONDITION_FAILED', 'Publication volume is unavailable', error);
    }
  }
  private async directory(root: string, p: string): Promise<void> {
    const info = await fs.lstat(p);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      !inside(root, await fs.realpath(p))
    )
      fail('PRECONDITION_FAILED', 'Publication directory is invalid');
  }
  private async regular(file: string, max: number, writable = false) {
    const before = await fs.lstat(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > max)
      fail('PRECONDITION_FAILED', 'Publication file is invalid');
    const handle = await fs.open(
      file,
      (writable ? constants.O_RDWR : constants.O_RDONLY) |
        (constants.O_NOFOLLOW ?? 0)
    );
    try {
      const after = await handle.stat();
      if (
        !after.isFile() ||
        after.size > max ||
        after.dev !== before.dev ||
        after.ino !== before.ino
      )
        fail('PRECONDITION_FAILED', 'Publication file changed while opening');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  private async readJson(file: string): Promise<unknown> {
    const handle = await this.regular(file, 4096);
    try {
      return JSON.parse((await handle.readFile()).toString('utf8')) as unknown;
    } finally {
      await handle.close();
    }
  }
  private async writeJson(file: string, value: unknown): Promise<void> {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  private async metadataStage(
    root: string,
    prefix: '.volume-stage-' | '.revocation-stage-',
    value: unknown
  ): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = path.join(root, prefix + randomUUID());
      let handle: FileHandle;
      try {
        handle = await fs.open(file, 'wx', 0o600);
      } catch (error) {
        if (hasCode(error, 'EEXIST')) continue;
        throw error;
      }
      try {
        try {
          await handle.writeFile(JSON.stringify(value) + '\n');
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (error) {
        await fs.unlink(file).catch((cause: unknown) => {
          if (!hasCode(cause, 'ENOENT')) throw cause;
        });
        throw error;
      }
      return file;
    }
    fail('PRECONDITION_FAILED', 'Publication metadata staging did not settle');
  }
  private async revocationMarker(
    root: string,
    directory: string,
    id: string
  ): Promise<void> {
    const temporary = await this.metadataStage(root, '.revocation-stage-', {
      version: 1,
      kind: 'revoked-publication',
      id,
    });
    try {
      try {
        await fs.link(temporary, path.join(directory, REVOKED));
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
    } finally {
      await this.confirmStableUnlink(temporary);
    }
  }
  /** Recovery must never create a new identity for a missing volume. */
  async mountedVolume(): Promise<{ volumeId: string }> {
    try {
      const marker = await this.volumeMarker(await this.rootPath());
      if (!marker)
        fail('PRECONDITION_FAILED', 'Publication volume is unmarked');
      return marker;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail('PRECONDITION_FAILED', 'Publication volume is unavailable', error);
    }
  }
  /** Explicit first-use initialization. Existing nonempty unmarked directories are never adopted. */
  async initialize(): Promise<{ volumeId: string }> {
    try {
      return await this.initializeVolume();
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail(
        'PRECONDITION_FAILED',
        'Publication volume initialization failed',
        error
      );
    }
  }
  private async volumeMarker(
    root: string
  ): Promise<{ volumeId: string } | null> {
    try {
      const parsed = volumeSchema.safeParse(
        await this.readJson(path.join(root, VOLUME))
      );
      if (!parsed.success)
        fail('PRECONDITION_FAILED', 'Publication volume marker is invalid');
      return { volumeId: parsed.data.id };
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
  }
  private async entries(directory: string, maximum: number): Promise<string[]> {
    const names: string[] = [];
    const handle = await fs.opendir(directory);
    for await (const entry of handle) {
      if (names.length >= maximum)
        fail(
          'PRECONDITION_FAILED',
          'Publication directory exceeds its entry limit'
        );
      names.push(entry.name);
    }
    return names;
  }
  private async initializeVolume(): Promise<{ volumeId: string }> {
    const root = await this.rootPath(true),
      current = await this.volumeMarker(root);
    if (current) return current;
    let count = 0;
    const handle = await fs.opendir(root);
    for await (const entry of handle) {
      if (
        ++count > 256 ||
        !entry.isFile() ||
        !/^\.volume-stage-[a-f0-9-]{36}$/.test(entry.name)
      ) {
        const winner = await this.volumeMarker(root);
        if (winner) return winner;
        fail('PRECONDITION_FAILED', 'Unmarked publication volume is not empty');
      }
    }
    const temporary = await this.metadataStage(root, '.volume-stage-', {
      version: 1,
      kind: 'private-publication-volume',
      id: randomUUID(),
    });
    try {
      try {
        await fs.link(temporary, path.join(root, VOLUME));
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
    } finally {
      await fs.unlink(temporary).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
    }
    const marker = await this.volumeMarker(root);
    if (!marker)
      fail('PRECONDITION_FAILED', 'Publication volume marker is unavailable');
    return marker;
  }
  private async volume(expected: string): Promise<string> {
    const root = await this.rootPath();
    try {
      const marker = volumeSchema.safeParse(
        await this.readJson(path.join(root, VOLUME))
      );
      if (!marker.success || marker.data.id !== expected)
        fail(
          'PRECONDITION_FAILED',
          'Publication volume identity does not match'
        );
      return root;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail(
        'PRECONDITION_FAILED',
        'Publication volume marker is unavailable',
        error
      );
    }
  }
  private async phase(
    root: string,
    id: string
  ): Promise<{ phase: Phase; directory: string } | null> {
    const parent = path.join(root, id);
    try {
      await this.directory(root, parent);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const entries = await this.entries(parent, 2);
      if (entries.some((entry) => !PHASES.some((p) => p === entry)))
        fail('PRECONDITION_FAILED', 'Publication state is invalid');
      // Directory iteration can span an atomic phase rename and observe zero or both known names.
      // A fresh bounded scan must establish one state; persistent ambiguity still refuses.
      if (entries.length !== 1) continue;
      const phase = PHASES.find((p) => p === entries[0]);
      if (!phase) fail('PRECONDITION_FAILED', 'Publication state is invalid');
      const directory = path.join(parent, phase);
      try {
        await this.directory(root, directory);
        return { phase, directory };
      } catch (error) {
        if (hasCode(error, 'ENOENT')) continue;
        if (hasCode(error, 'EBADF')) {
          // Windows realpath can lose its handle when the phase is renamed. Retry only after proving this old pathname is absent.
          const gone = await fs.lstat(directory).then(
            () => false,
            (cause: unknown) => hasCode(cause, 'ENOENT')
          );
          if (gone) continue;
        }
        throw error;
      }
    }
    fail('PRECONDITION_FAILED', 'Publication state did not settle');
  }
  private async install(
    root: string,
    identity: PublicationScope,
    ref: PublicationDescriptor | null
  ): Promise<void> {
    const temporary = await fs.mkdtemp(path.join(root, '.publication-stage-')),
      phase = ref ? 'open' : 'closed',
      directory = path.join(temporary, phase),
      file = path.join(directory, ref ? MANIFEST : REVOKED);
    try {
      await fs.mkdir(directory, { mode: 0o700 });
      await this.writeJson(
        file,
        ref
          ? { version: 1, kind: 'revocable-publication', descriptor: ref }
          : { version: 1, kind: 'revoked-publication', id: identity.id }
      );
      try {
        await fs.rename(temporary, path.join(root, identity.id));
      } catch (error) {
        if (!(await this.phase(root, identity.id))) throw error;
      }
    } finally {
      // Only this freshly created metadata-only stage is removed; never an intent or tombstone.
      if (
        !inside(root, temporary) ||
        !path.basename(temporary).startsWith('.publication-stage-')
      )
        fail('PRECONDITION_FAILED', 'Unexpected publication stage path');
      await fs.unlink(file).catch((e: unknown) => {
        if (!hasCode(e, 'ENOENT')) throw e;
      });
      await fs.rmdir(directory).catch((e: unknown) => {
        if (!hasCode(e, 'ENOENT')) throw e;
      });
      await fs.rmdir(temporary).catch((e: unknown) => {
        if (!hasCode(e, 'ENOENT')) throw e;
      });
    }
  }
  private async manifest(
    directory: string,
    ref: PublicationDescriptor
  ): Promise<void> {
    const value = manifestSchema.safeParse(
      await this.readJson(path.join(directory, MANIFEST))
    );
    if (!value.success)
      fail('PRECONDITION_FAILED', 'Publication manifest is invalid');
    if (JSON.stringify(value.data.descriptor) !== JSON.stringify(ref))
      fail(
        'CONFLICT',
        'Publication identity is already bound to different content'
      );
  }
  private async bytes(
    directory: string,
    ref: PublicationDescriptor,
    sync = false
  ): Promise<Buffer> {
    const handle = await this.regular(
      path.join(directory, BLOB),
      MAX_REVOCABLE_PUBLICATION_BYTES,
      sync
    );
    try {
      const data = await handle.readFile();
      if (data.length !== ref.size || digest(data) !== ref.sha256)
        fail('CONFLICT', 'Publication bytes are incomplete or invalid');
      if (sync) await handle.sync();
      return data;
    } finally {
      await handle.close();
    }
  }
  async state(
    value: PublicationScope | PublicationDescriptor
  ): Promise<'missing' | Phase> {
    const id = scope(value),
      root = await this.volume(id.volumeId);
    try {
      return (await this.phase(root, id.id))?.phase ?? 'missing';
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail('PRECONDITION_FAILED', 'Publication state is unavailable', error);
    }
  }
  async put(
    value: PublicationDescriptor,
    input: Buffer
  ): Promise<PublicationDescriptor> {
    const ref = descriptor(value);
    if (
      !Buffer.isBuffer(input) ||
      !input.length ||
      input.length > MAX_REVOCABLE_PUBLICATION_BYTES
    )
      fail('BAD_REQUEST', 'Publication size is invalid');
    const data = Buffer.from(input);
    if (data.length !== ref.size || digest(data) !== ref.sha256)
      fail('BAD_REQUEST', 'Publication bytes do not match the descriptor');
    const root = await this.volume(ref.volumeId);
    try {
      if (!(await this.phase(root, ref.id))) await this.install(root, ref, ref);
      let current = await this.phase(root, ref.id);
      if (!current)
        fail('PRECONDITION_FAILED', 'Publication intent is unavailable');
      if (current.phase === 'closed')
        fail('FORBIDDEN', 'Publication has been revoked');
      await this.manifest(current.directory, ref);
      if (current.phase === 'ready') {
        await this.bytes(current.directory, ref);
        return ref;
      }
      const file = path.join(current.directory, BLOB);
      let owned = false;
      let inode: { dev: number; ino: number } | undefined;
      try {
        let handle: FileHandle | undefined;
        try {
          handle = await fs.open(file, 'wx', 0o600);
          owned = true;
        } catch (error) {
          if (!hasCode(error, 'EEXIST')) throw error;
        }
        if (handle) {
          try {
            const info = await handle.stat();
            inode = { dev: info.dev, ino: info.ino };
            await handle.writeFile(data);
            await handle.sync();
          } finally {
            await handle.close();
          }
        } else await this.bytes(current.directory, ref, true);
      } catch (cause) {
        if (owned && inode) {
          const existing = await fs.lstat(file).catch((error: unknown) => {
            if (hasCode(error, 'ENOENT')) return null;
            throw error;
          });
          if (
            existing?.isFile() &&
            !existing.isSymbolicLink() &&
            existing.dev === inode.dev &&
            existing.ino === inode.ino
          )
            await fs.unlink(file).catch((error: unknown) => {
              if (!hasCode(error, 'ENOENT')) throw error;
            });
        }
        if ((await this.phase(root, ref.id))?.phase === 'closed')
          fail('FORBIDDEN', 'Publication has been revoked');
        if (cause instanceof TRPCError) throw cause;
        fail('PRECONDITION_FAILED', 'Publication write is incomplete', cause);
      }
      current = await this.phase(root, ref.id);
      if (current?.phase === 'closed')
        fail('FORBIDDEN', 'Publication has been revoked');
      if (current?.phase === 'open') {
        await this.manifest(current.directory, ref);
        await this.bytes(current.directory, ref, true);
        try {
          await fs.rename(current.directory, path.join(root, ref.id, 'ready'));
        } catch (error) {
          const after = await this.phase(root, ref.id);
          if (after?.phase === 'closed')
            fail('FORBIDDEN', 'Publication has been revoked');
          if (after?.phase !== 'ready') throw error;
        }
      }
      return await this.stat(ref);
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail('PRECONDITION_FAILED', 'Publication preparation failed', error);
    }
  }
  async read(
    value: PublicationDescriptor
  ): Promise<{ descriptor: PublicationDescriptor; body: Buffer }> {
    const ref = descriptor(value),
      root = await this.volume(ref.volumeId);
    try {
      const current = await this.phase(root, ref.id);
      if (current?.phase !== 'ready')
        fail('NOT_FOUND', 'Publication is not available');
      await this.manifest(current.directory, ref);
      const body = await this.bytes(current.directory, ref);
      if ((await this.phase(root, ref.id))?.phase !== 'ready')
        fail('NOT_FOUND', 'Publication is not available');
      return { descriptor: ref, body };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail('PRECONDITION_FAILED', 'Publication bytes are unavailable', error);
    }
  }
  async stat(value: PublicationDescriptor): Promise<PublicationDescriptor> {
    return (await this.read(value)).descriptor;
  }
  private async confirmStableUnlink(file: string): Promise<void> {
    // Only closed files or completed metadata stages: these paths cannot be recreated by a writer.
    // Windows may report EPERM while another unlink or linked metadata reader settles. It takes longer on a
    // busy disk, so the waits double up to about 0.6 seconds in total before the call refuses.
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await fs.unlink(file);
        return;
      } catch (error) {
        if (hasCode(error, 'ENOENT')) return;
        const gone = await fs.lstat(file).then(
          () => false,
          (cause: unknown) => {
            if (hasCode(cause, 'ENOENT')) return true;
            return false;
          }
        );
        if (gone) return;
        if (
          attempt < 7 &&
          (hasCode(error, 'EPERM') || hasCode(error, 'EBUSY'))
        ) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, 5 * 2 ** attempt)
          );
          continue;
        }
        throw error;
      }
    }
  }
  /** Irreversible UUID tombstone plus acknowledged pathname removal. Unavailable storage never counts as disposed. */
  async revoke(
    value: PublicationScope | PublicationDescriptor
  ): Promise<{ revoked: true; disposed: true }> {
    const id = scope(value),
      root = await this.volume(id.volumeId);
    try {
      if (!(await this.phase(root, id.id))) await this.install(root, id, null);
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await this.phase(root, id.id);
        if (!current)
          fail('PRECONDITION_FAILED', 'Publication intent is unavailable');
        if (current.phase !== 'closed') {
          try {
            await fs.rename(
              current.directory,
              path.join(root, id.id, 'closed')
            );
          } catch (error) {
            const after = await this.phase(root, id.id);
            if (after?.phase === current.phase) throw error;
          }
          continue;
        }
        const marker = path.join(current.directory, REVOKED);
        await this.revocationMarker(root, current.directory, id.id);
        const parsed = revokedSchema.safeParse(await this.readJson(marker));
        if (!parsed.success || parsed.data.id !== id.id)
          fail(
            'PRECONDITION_FAILED',
            'Publication revocation marker is invalid'
          );
        const entries = await this.entries(current.directory, 4);
        if (entries.some((p) => ![REVOKED, MANIFEST, BLOB].includes(p)))
          fail('PRECONDITION_FAILED', 'Unexpected retained publication files');
        for (const name of entries) {
          if (name === REVOKED) continue;
          const file = path.join(current.directory, name),
            info = await fs.lstat(file).catch((error: unknown) => {
              if (hasCode(error, 'ENOENT')) return null;
              throw error;
            });
          if (!info) continue;
          if (!info.isFile() || info.isSymbolicLink())
            fail('PRECONDITION_FAILED', 'Retained publication file is invalid');
          await this.confirmStableUnlink(file);
        }
        await this.volume(id.volumeId);
        const final = await this.phase(root, id.id);
        if (
          final?.phase !== 'closed' ||
          (await this.entries(final.directory, 2)).some(
            (name) => name !== REVOKED
          )
        )
          fail('PRECONDITION_FAILED', 'Publication disposal did not settle');
        return { revoked: true, disposed: true };
      }
      fail('PRECONDITION_FAILED', 'Publication closure did not settle');
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail(
        'PRECONDITION_FAILED',
        'Publication disposal could not be confirmed',
        error
      );
    }
  }
}
