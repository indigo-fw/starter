import {
  FilesystemPrivateBlobStore,
  type PrivateBlob,
  type PrivateBlobRange,
} from './private-filesystem';
import {
  LayeredPrivateBlobStore,
  type PrivateBlobBackend,
  type RemoteBlob,
  S3PrivateBlobStore,
  isMissingBlob,
  readRemoteBlob,
  readVerifiedRemoteBlob,
} from './private-s3';
import fs from 'node:fs/promises';
import path from 'node:path';

export type { PrivateBlobBackend } from './private-s3';

/**
 * Files a project already has under another path of its storage. They are used where they are and
 * never copied. The project keeps the content key, the path and the size of each.
 */
export interface PrivateBlobLinks {
  find(key: string): Promise<RemoteBlob | null>;
  /** The object is gone or has other bytes now. */
  stale(key: string): Promise<void>;
  /** The caller proved that nothing refers to these bytes any more. */
  release(key: string): Promise<void>;
}
// Next.js bundles and the server entry hold separate copies of this module in one process.
const registry = Symbol.for('indigo.private-blob-links');
const holder = globalThis as typeof globalThis & {
  [registry]?: PrivateBlobLinks;
};
export function setPrivateBlobLinks(links: PrivateBlobLinks | undefined) {
  holder[registry] = links;
}

class LinkedPrivateBlobStore implements PrivateBlobBackend {
  constructor(
    private readonly own: PrivateBlobBackend,
    private readonly links: PrivateBlobLinks
  ) {}
  private async open<T>(
    key: string,
    linked: (blob: RemoteBlob) => Promise<T>,
    owned: () => Promise<T>
  ) {
    const blob = await this.links.find(key);
    if (blob)
      try {
        return await linked(blob);
      } catch (error) {
        if (!isMissingBlob(error)) throw error;
      }
    try {
      return await owned();
    } catch (error) {
      if (isMissingBlob(error)) await this.links.stale(key);
      throw error;
    }
  }
  put(bytes: Buffer) {
    return this.own.put(bytes);
  }
  stat(key: string) {
    return this.open(
      key,
      async (blob) => ({ key, size: blob.size }),
      () => this.own.stat(key)
    );
  }
  read(key: string, range?: PrivateBlobRange) {
    return this.open(
      key,
      (blob) => readRemoteBlob(blob, range),
      () => this.own.read(key, range)
    );
  }
  readVerified(
    wanted: PrivateBlob,
    range?: PrivateBlobRange,
    signal?: AbortSignal
  ) {
    return this.open(
      wanted.key,
      (blob) =>
        readVerifiedRemoteBlob({ ...blob, size: wanted.size }, range, signal),
      () => this.own.readVerified(wanted, range, signal)
    );
  }
  async delete(key: string) {
    await this.stat(key);
    await this.deleteIfExists(key);
  }
  async deleteIfExists(key: string) {
    await this.own.deleteIfExists(key);
    await this.links.release(key);
  }
}

/** Takes the path as an argument, so Next.js does not trace folders of the build machine. */
const isDirectory = (directory: string) =>
  fs.stat(directory).then(
    (entry) => entry.isDirectory(),
    () => false
  );

function ownStore(): PrivateBlobBackend {
  const backend = process.env.PRIVATE_STORAGE_BACKEND?.trim() || 'filesystem';
  if (backend === 'filesystem') return new FilesystemPrivateBlobStore();
  if (backend !== 's3')
    throw new TypeError('PRIVATE_STORAGE_BACKEND must be filesystem or s3');
  return new LayeredPrivateBlobStore(
    new S3PrivateBlobStore(),
    new FilesystemPrivateBlobStore(),
    () =>
      isDirectory(
        path.resolve(process.env.PRIVATE_STORAGE_DIR ?? '.private-storage')
      )
  );
}

/** The deployment's private files. API and workers must use the same settings. */
export function getPrivateBlobStore(): PrivateBlobBackend {
  const own = ownStore();
  const links = holder[registry];
  return links ? new LinkedPrivateBlobStore(own, links) : own;
}
