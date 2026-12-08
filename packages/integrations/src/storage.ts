import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  /** Sets Content-Disposition so the browser saves the file under this name. */
  downloadName?: string;
}

export interface ObjectStorage {
  readonly bucket: string;
  put(key: string, body: Buffer, options?: { contentType?: string }): Promise<void>;
  /** Uploads a file from disk without reading it into memory. */
  putFile(key: string, path: string, options?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Downloads to a file on disk without holding it in memory. */
  getToFile(key: string, path: string): Promise<void>;
  /** Every object whose key starts with `prefix`, in key order. */
  list(prefix: string): Promise<StoredObject[]>;
  delete(key: string): Promise<void>;
  /** A GET URL that works for `expiresInSeconds` (at most 7 days). */
  presignGet(key: string, options: PresignOptions): Promise<string>;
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

export interface SpacesConfig {
  /** For example https://ams3.digitaloceanspaces.com. */
  endpoint: string;
  /** The SDK needs a region name; Spaces documents us-east-1 with a regional endpoint. */
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Tests replace the HTTP layer. */
  requestHandler?: S3ClientConfig['requestHandler'];
}

/** A Spaces bucket through the S3 API. */
export function spacesStorage(config: SpacesConfig): ObjectStorage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: false,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    ...(config.requestHandler ? { requestHandler: config.requestHandler } : {}),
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
    async get(key) {
      assertKey(key);
      const response = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!response.Body) throw new Error(`no body for ${key}`);
      return Buffer.from(await response.Body.transformToByteArray());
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
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket,
          Key: key,
          ...(options.downloadName
            ? { ResponseContentDisposition: attachment(options.downloadName) }
            : {}),
        }),
        { expiresIn: options.expiresInSeconds },
      );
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
  /** True if a URL from `presignGet` is genuine and unexpired. */
  verifyPresigned(url: string): boolean;
} {
  const secret = options.secret ?? createHmac('sha256', String(Math.random())).digest('hex');
  const clock = options.clock ?? (() => new Date());
  const baseUrl = options.baseUrl ?? 'http://localhost/__storage';
  const pathOf = (key: string) => {
    assertKey(key);
    return join(root, ...key.split('/'));
  };
  const sign = (key: string, expires: number) =>
    createHmac('sha256', secret).update(`${key}\n${expires}`).digest('base64url');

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
    async get(key) {
      return readFile(pathOf(key));
    },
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
      assertKey(key);
      assertExpiry(presign.expiresInSeconds);
      const expires = Math.floor(clock().getTime() / 1000) + presign.expiresInSeconds;
      const url = new URL(`${baseUrl}/${key}`);
      url.searchParams.set('expires', String(expires));
      if (presign.downloadName) url.searchParams.set('download', presign.downloadName);
      url.searchParams.set('signature', sign(key, expires));
      return url.toString();
    },
    verifyPresigned(value) {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      const prefix = `${new URL(baseUrl).pathname}/`;
      if (!url.pathname.startsWith(prefix)) return false;
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      const expires = Number(url.searchParams.get('expires'));
      const given = Buffer.from(url.searchParams.get('signature') ?? '');
      const expected = Buffer.from(sign(key, expires));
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
