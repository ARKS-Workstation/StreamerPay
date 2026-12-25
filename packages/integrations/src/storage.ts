import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BUILDS_AT_CDN } from '@sp/config/game-api';

import {
  FileChangedError,
  storedFile,
  uploadInParts,
  type LargeFileOptions,
  type StoredFile,
} from './multipart';

/**
 * Object storage (plan 3.1 buckets): DigitalOcean Spaces through its S3 API, and a local
 * directory for development and tests. Builds, crash logs and backups are private and reached only
 * through short-lived presigned URLs (P7); the backups bucket has its own credentials (3.9).
 */

export interface StoredObject {
  key: string;
  size: number;
  lastModified: Date;
}

export interface PresignOptions {
  expiresInSeconds: number;
  /** When it starts to work, in whole seconds; now if not given. */
  from?: Date;
  /** Sets Content-Disposition so the browser saves the file under this name. */
  downloadName?: string;
  /** This version of the object and no later one, in a bucket that keeps them (`fileAt`). */
  version?: string;
}

export interface PresignPutOptions {
  expiresInSeconds: number;
  /** When it starts to work, in whole seconds; now if not given. */
  from?: Date;
  /** What will be sent, to the byte. */
  contentLength: number;
  contentType: string;
}

/** Permission to send one object. */
export interface PresignedPut {
  url: string;
  /** The URL is signed for these, so whoever sends the object sends them as they are. */
  headers: Record<string, string>;
}

export interface ObjectStorage {
  readonly bucket: string;
  put(key: string, body: Buffer, options?: { contentType?: string }): Promise<void>;
  /** Uploads a file from disk without reading it into memory. */
  putFile(key: string, path: string, options?: { contentType?: string }): Promise<void>;
  /**
   * Uploads a file of any size, such as a build. It is stored whole or not at all, and only if what
   * was read hashes to `sha256`.
   */
  putLargeFile(key: string, path: string, options: LargeFileOptions): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Downloads to a file on disk without holding it in memory. */
  getToFile(key: string, path: string): Promise<void>;
  /** The object, or this version of it, as a stream to be read once. Rejects if there is none. */
  read(key: string, options?: { signal?: AbortSignal; version?: string }): Promise<Readable>;
  /** Bytes, or null if there is no such object. */
  sizeOf(key: string): Promise<number | null>;
  /** What is stored under the key now, or what this version of it is; null for nothing. */
  fileAt(key: string, version?: string): Promise<StoredFile | null>;
  /** Every object whose key starts with `prefix`, in key order. */
  list(prefix: string): Promise<StoredObject[]>;
  delete(key: string): Promise<void>;
  /**
   * A GET URL that works for `expiresInSeconds` (at most 7 days). No cache may keep what it gives,
   * or the file could still be had there afterwards.
   */
  presignGet(key: string, options: PresignOptions): Promise<string>;
  /**
   * A PUT URL for one private object of exactly this size and type, which works until it expires.
   * Sent again, the object takes the place of the first.
   */
  presignPut(key: string, options: PresignPutOptions): Promise<PresignedPut>;
}

/** Thrown for a key that is not a plain relative object name. */
export class StorageKeyError extends Error {
  constructor(key: string) {
    super(`not a valid object key: ${JSON.stringify(key)}`);
    this.name = 'StorageKeyError';
  }
}

/** Object keys we write: relative, no dot segments, safe characters, at most 1024 bytes. */
export function assertKey(key: string): void {
  if (
    key.length === 0 ||
    Buffer.byteLength(key) > 1024 ||
    !/^[A-Za-z0-9!_.*'()/-]+$/.test(key) ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new StorageKeyError(key);
  }
}

const MAX_PRESIGN_SECONDS = 7 * 24 * 3600;

function assertExpiry(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_PRESIGN_SECONDS) {
    throw new Error('a presigned URL lasts between 1 second and 7 days');
  }
}

const attachment = (name: string): string =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

export type { LargeFileOptions, StoredFile } from './multipart';
export { FileChangedError } from './multipart';

export interface SpacesConfig {
  /** For example https://ams3.digitaloceanspaces.com. */
  endpoint: string;
  /** The SDK needs a region name; Spaces documents us-east-1 with a regional endpoint. */
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Presigned URLs name the bucket's CDN hostname instead of its own. */
  cdn?: boolean;
  /** Tests replace the HTTP layer. */
  requestHandler?: S3ClientConfig['requestHandler'];
}

/**
 * A presigned URL on the CDN hostname of its bucket. It is signed for the bucket's own hostname
 * first: the CDN passes the request on to the bucket, which refuses a signature made for the CDN
 * (https://docs.digitalocean.com/products/spaces/how-to/enable-cdn/).
 */
const atCdn = (url: string): string =>
  url.replace(/^(https:\/\/[^/]+)(\.digitaloceanspaces\.com\/)/, '$1.cdn$2');

/** A Spaces bucket through the S3 API. */
export function spacesStorage(config: SpacesConfig): ObjectStorage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: false,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    // By default the SDK now adds CRC32 checksums, which not every S3-compatible service takes.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    // A connection that says nothing for this long is dead: fail, and let the caller try again.
    requestHandler: config.requestHandler ?? {
      connectionTimeout: 10_000,
      socketTimeout: 120_000,
    },
  });
  const Bucket = config.bucket;
  return {
    bucket: Bucket,
    async put(key, body, options = {}) {
      assertKey(key);
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ...(options.contentType ? { ContentType: options.contentType } : {}),
        }),
      );
    },
    async putFile(key, path, options = {}) {
      assertKey(key);
      const { size } = await stat(path);
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: createReadStream(path),
          ContentLength: size,
          ...(options.contentType ? { ContentType: options.contentType } : {}),
        }),
      );
    },
    async putLargeFile(key, path, options) {
      assertKey(key);
      await uploadInParts(client, { Bucket, Key: key }, path, options);
    },
    async get(key) {
      assertKey(key);
      const response = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!response.Body) throw new Error(`no body for ${key}`);
      return Buffer.from(await response.Body.transformToByteArray());
    },
    async read(key, options = {}) {
      assertKey(key);
      const response = await client.send(
        new GetObjectCommand({
          Bucket,
          Key: key,
          ...(options.version ? { VersionId: options.version } : {}),
        }),
        options.signal ? { abortSignal: options.signal } : {},
      );
      if (!(response.Body instanceof Readable)) throw new Error(`no body for ${key}`);
      return response.Body;
    },
    async sizeOf(key) {
      assertKey(key);
      return (await storedFile(client, { Bucket, Key: key }))?.size ?? null;
    },
    async fileAt(key, version) {
      assertKey(key);
      return storedFile(client, {
        ...{ Bucket, Key: key },
        ...(version === undefined ? {} : { VersionId: version }),
      });
    },
    async getToFile(key, path) {
      assertKey(key);
      const response = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!(response.Body instanceof Readable)) throw new Error(`no body for ${key}`);
      await mkdir(dirname(path), { recursive: true });
      await pipeline(response.Body, createWriteStream(path));
    },
    async list(prefix) {
      const objects: StoredObject[] = [];
      let ContinuationToken: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken }),
        );
        for (const item of page.Contents ?? []) {
          if (item.Key) {
            objects.push({
              key: item.Key,
              size: item.Size ?? 0,
              lastModified: item.LastModified ?? new Date(0),
            });
          }
        }
        ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (ContinuationToken);
      return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    async delete(key) {
      assertKey(key);
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    async presignGet(key, options) {
      assertKey(key);
      assertExpiry(options.expiresInSeconds);
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket,
          Key: key,
          ...(options.version ? { VersionId: options.version } : {}),
          ResponseCacheControl: 'private, no-store',
          ...(options.downloadName
            ? { ResponseContentDisposition: attachment(options.downloadName) }
            : {}),
        }),
        {
          expiresIn: options.expiresInSeconds,
          ...(options.from ? { signingDate: options.from } : {}),
        },
      );
      return config.cdn ? atCdn(url) : url;
    },
    async presignPut(key, { expiresInSeconds, from, contentLength, contentType }) {
      assertKey(key);
      assertExpiry(expiresInSeconds);
      const headers = {
        'Content-Length': String(contentLength),
        'Content-Type': contentType,
        // Named so that it is signed: nobody can add one that makes the object public.
        'x-amz-acl': 'private',
      };
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket,
          Key: key,
          ContentLength: contentLength,
          ContentType: contentType,
          ACL: 'private',
        }),
        {
          expiresIn: expiresInSeconds,
          ...(from ? { signingDate: from } : {}),
          // Left alone, the SDK does not sign the type, and moves the ACL into the query.
          signableHeaders: new Set(['content-type']),
          unhoistableHeaders: new Set(['x-amz-acl']),
        },
      );
      return { url, headers };
    },
  };
}

export interface LocalStorageOptions {
  /** Where presigned URLs point, such as the dev server's file route. */
  baseUrl?: string;
  /** Signs presigned URLs; a random one per process if not given. */
  secret?: string;
  clock?: () => Date;
}

/** A directory standing in for a bucket (development and tests). */
export function localDirectoryStorage(
  root: string,
  options: LocalStorageOptions = {},
): ObjectStorage & {
  /**
   * True if a URL from `presignGet` is genuine and unexpired, or one from `presignPut` that is used
   * to send this.
   */
  verifyPresigned(url: string, sent?: { contentLength: number; contentType: string }): boolean;
} {
  const secret = options.secret ?? createHmac('sha256', String(Math.random())).digest('hex');
  const clock = options.clock ?? (() => new Date());
  const baseUrl = options.baseUrl ?? 'http://localhost/__storage';
  const pathOf = (key: string) => {
    assertKey(key);
    return join(root, ...key.split('/'));
  };
  const sign = (
    key: string,
    expires: number,
    sent?: { contentLength: number; contentType: string },
  ) =>
    createHmac('sha256', secret)
      .update([key, ...(sent ? [sent.contentLength, sent.contentType] : []), expires].join('\n'))
      .digest('base64url');
  const signedUrl = (
    key: string,
    { from = clock(), expiresInSeconds, downloadName }: PresignOptions,
    sent?: { contentLength: number; contentType: string },
  ) => {
    assertKey(key);
    assertExpiry(expiresInSeconds);
    const expires = Math.floor(from.getTime() / 1000) + expiresInSeconds;
    const url = new URL(`${baseUrl}/${key}`);
    url.searchParams.set('expires', String(expires));
    if (downloadName) url.searchParams.set('download', downloadName);
    url.searchParams.set('signature', sign(key, expires, sent));
    return url.toString();
  };

  const fileAt = async (key: string): Promise<StoredFile | null> => {
    try {
      const { size, mtime, mtimeMs } = await stat(pathOf(key));
      return { size, tag: String(mtimeMs), version: null, writtenAt: mtime };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };

  return {
    bucket: root,
    async put(key, body) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    },
    async putFile(key, source) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      await pipeline(createReadStream(source), createWriteStream(path));
    },
    async putLargeFile(key, source, options) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      const arriving = `${path}.${randomUUID()}.part`;
      const hash = createHash('sha256');
      let arrived = 0;
      try {
        await pipeline(
          createReadStream(source),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              hash.update(chunk);
              yield chunk;
              arrived += chunk.length;
              options.onProgress?.(arrived);
            }
          },
          createWriteStream(arriving),
          options.signal ? { signal: options.signal } : {},
        );
        if (hash.digest('hex') !== options.sha256) throw new FileChangedError(source);
        await rename(arriving, path);
      } finally {
        await rm(arriving, { force: true });
      }
    },
    async get(key) {
      return readFile(pathOf(key));
    },
    async read(key) {
      // Opened before it is handed over, so a missing file rejects here as a missing object does.
      const file = await open(pathOf(key));
      return file.createReadStream();
    },
    async sizeOf(key) {
      return (await fileAt(key))?.size ?? null;
    },
    fileAt,
    async getToFile(key, destination) {
      await mkdir(dirname(destination), { recursive: true });
      await pipeline(createReadStream(pathOf(key)), createWriteStream(destination));
    },
    async list(prefix) {
      const found: StoredObject[] = [];
      const walk = async (dir: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) await walk(full);
          else {
            const key = relative(root, full).split(sep).join('/');
            if (key.startsWith(prefix)) {
              const info = await stat(full);
              found.push({ key, size: info.size, lastModified: info.mtime });
            }
          }
        }
      };
      await walk(root);
      return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    async delete(key) {
      await rm(pathOf(key), { force: true });
    },
    async presignGet(key, presign) {
      return signedUrl(key, presign);
    },
    async presignPut(key, { contentLength, contentType, ...presign }) {
      return {
        url: signedUrl(key, presign, { contentLength, contentType }),
        headers: { 'Content-Length': String(contentLength), 'Content-Type': contentType },
      };
    },
    verifyPresigned(value, sent) {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      const prefix = `${new URL(baseUrl).pathname}/`;
      if (!url.pathname.startsWith(prefix)) return false;
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      const expires = Number(url.searchParams.get('expires'));
      const given = Buffer.from(url.searchParams.get('signature') ?? '');
      const expected = Buffer.from(sign(key, expires, sent));
      return (
        Number.isInteger(expires) &&
        expires > Math.floor(clock().getTime() / 1000) &&
        given.length === expected.length &&
        timingSafeEqual(given, expected)
      );
    },
  };
}

/**
 * The `builds` bucket for this environment (plan 3.1, 8.4), or, in development and tests only,
 * LOCAL_STORAGE_DIR/builds. Null when there is no key for the one and no directory. The credentials
 * decide what a caller may do: the services' can only read, and only the release tool's can write.
 * Players get its files at the CDN hostname for now (P34).
 */
export function buildsStorage(env: {
  APP_ENV: 'development' | 'test' | 'staging' | 'production';
  SPACES_ENDPOINT?: string | undefined;
  SPACES_REGION?: string | undefined;
  BUILDS_BUCKET?: string | undefined;
  BUILDS_ACCESS_KEY_ID?: string | undefined;
  BUILDS_SECRET_KEY?: string | undefined;
  LOCAL_STORAGE_DIR?: string | undefined;
}): ObjectStorage | null {
  if (env.BUILDS_ACCESS_KEY_ID || env.BUILDS_SECRET_KEY) {
    if (
      !env.SPACES_ENDPOINT ||
      !env.BUILDS_BUCKET ||
      !env.BUILDS_ACCESS_KEY_ID ||
      !env.BUILDS_SECRET_KEY
    ) {
      throw new Error(
        'the builds bucket needs SPACES_ENDPOINT, BUILDS_BUCKET, BUILDS_ACCESS_KEY_ID and BUILDS_SECRET_KEY',
      );
    }
    return spacesStorage({
      endpoint: env.SPACES_ENDPOINT,
      region: env.SPACES_REGION ?? 'us-east-1',
      bucket: env.BUILDS_BUCKET,
      accessKeyId: env.BUILDS_ACCESS_KEY_ID,
      secretAccessKey: env.BUILDS_SECRET_KEY,
      cdn: BUILDS_AT_CDN,
    });
  }
  if (env.LOCAL_STORAGE_DIR && (env.APP_ENV === 'development' || env.APP_ENV === 'test')) {
    return localDirectoryStorage(join(env.LOCAL_STORAGE_DIR, 'builds'));
  }
  return null;
}

/**
 * The `crash-logs` bucket for this environment (plan 3.1, 8.2), or, in development and tests only,
 * LOCAL_STORAGE_DIR/crash-logs. Null when there is no key for the one and no directory.
 */
export function crashLogsStorage(env: {
  APP_ENV: 'development' | 'test' | 'staging' | 'production';
  SPACES_ENDPOINT?: string | undefined;
  SPACES_REGION?: string | undefined;
  CRASH_LOGS_BUCKET?: string | undefined;
  CRASH_LOGS_ACCESS_KEY_ID?: string | undefined;
  CRASH_LOGS_SECRET_KEY?: string | undefined;
  LOCAL_STORAGE_DIR?: string | undefined;
}): ObjectStorage | null {
  if (env.CRASH_LOGS_ACCESS_KEY_ID || env.CRASH_LOGS_SECRET_KEY) {
    if (
      !env.SPACES_ENDPOINT ||
      !env.CRASH_LOGS_BUCKET ||
      !env.CRASH_LOGS_ACCESS_KEY_ID ||
      !env.CRASH_LOGS_SECRET_KEY
    ) {
      throw new Error(
        'the crash logs bucket needs SPACES_ENDPOINT, CRASH_LOGS_BUCKET, CRASH_LOGS_ACCESS_KEY_ID and CRASH_LOGS_SECRET_KEY',
      );
    }
    return spacesStorage({
      endpoint: env.SPACES_ENDPOINT,
      region: env.SPACES_REGION ?? 'us-east-1',
      bucket: env.CRASH_LOGS_BUCKET,
      accessKeyId: env.CRASH_LOGS_ACCESS_KEY_ID,
      secretAccessKey: env.CRASH_LOGS_SECRET_KEY,
    });
  }
  if (env.LOCAL_STORAGE_DIR && (env.APP_ENV === 'development' || env.APP_ENV === 'test')) {
    return localDirectoryStorage(join(env.LOCAL_STORAGE_DIR, 'crash-logs'));
  }
  return null;
}

/**
 * The backups target for this environment (plan 3.9): the Spaces backups bucket with its own
 * credentials, or, in development and tests only, LOCAL_STORAGE_DIR/backups. Null when neither is
 * configured.
 */
export function backupStorage(env: {
  APP_ENV: 'development' | 'test' | 'staging' | 'production';
  SPACES_ENDPOINT?: string | undefined;
  SPACES_REGION?: string | undefined;
  BACKUPS_BUCKET?: string | undefined;
  BACKUPS_ACCESS_KEY_ID?: string | undefined;
  BACKUPS_SECRET_KEY?: string | undefined;
  LOCAL_STORAGE_DIR?: string | undefined;
}): ObjectStorage | null {
  if (env.BACKUPS_BUCKET) {
    if (!env.SPACES_ENDPOINT || !env.BACKUPS_ACCESS_KEY_ID || !env.BACKUPS_SECRET_KEY) {
      throw new Error(
        'BACKUPS_BUCKET needs SPACES_ENDPOINT, BACKUPS_ACCESS_KEY_ID and BACKUPS_SECRET_KEY',
      );
    }
    return spacesStorage({
      endpoint: env.SPACES_ENDPOINT,
      region: env.SPACES_REGION ?? 'us-east-1',
      bucket: env.BACKUPS_BUCKET,
      accessKeyId: env.BACKUPS_ACCESS_KEY_ID,
      secretAccessKey: env.BACKUPS_SECRET_KEY,
    });
  }
  if (env.LOCAL_STORAGE_DIR && (env.APP_ENV === 'development' || env.APP_ENV === 'test')) {
    return localDirectoryStorage(join(env.LOCAL_STORAGE_DIR, 'backups'));
  }
  return null;
}
