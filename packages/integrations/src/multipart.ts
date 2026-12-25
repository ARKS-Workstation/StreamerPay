import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  UploadPartCommand,
  type CompletedPart,
  type S3Client,
} from '@aws-sdk/client-s3';

/**
 * Uploading a file of any size to an S3 bucket in parts (plan 8.4: a single upload stops at 5 GB).
 * The bucket shows nothing under the key until the last step puts the parts together, so a build
 * is there whole or not at all.
 */

const MIB = 1024 * 1024;
/** Large enough for few requests, small enough to send again when a connection drops. */
const PART_BYTES = 16 * MIB;
/** An S3 upload has at most this many parts. */
const MAX_PARTS = 10_000;
/** Parts on their way at once. Each is held in memory until it has arrived. */
const AT_ONCE = 4;
/**
 * The waits before a request is sent again, on top of the client's own quick tries: a connection
 * that is gone for half a minute must not cost an hour's upload.
 */
const WAITS_MS = [1_000, 5_000, 15_000, 30_000];

export interface LargeFileOptions {
  /** The file's SHA-256 in hex. If what was read hashes to anything else, nothing is stored. */
  sha256: string;
  contentType?: string;
  /** Stops the upload and clears away what had arrived. */
  signal?: AbortSignal;
  /** Called with the bytes that have arrived so far. */
  onProgress?: (bytes: number) => void;
  /** Waits before a request is sent again; tests do not. */
  wait?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

/** The file on disk is not the one that was hashed. Nothing was stored. */
export class FileChangedError extends Error {
  constructor(path: string) {
    super(`${path} changed while it was being uploaded. Nothing was stored.`);
    this.name = 'FileChangedError';
  }
}

/** How large each part is: more than usual only for a file that would need too many of them. */
export const partBytesFor = (size: number): number =>
  Math.max(PART_BYTES, Math.ceil(size / MAX_PARTS / MIB) * MIB);

/** What a bucket says of the file under a key, without sending it. */
export interface StoredFile {
  size: number;
  /** The bucket's own mark for these bytes (S3's ETag). Another file has another one. */
  tag: string;
  /** Which writing of the key it is, in a bucket that keeps them all; otherwise null. */
  version: string | null;
  writtenAt: Date;
}

/** The file that is stored under a key now, or this version of it; null if there is none. */
export async function storedFile(
  client: S3Client,
  target: { Bucket: string; Key: string; VersionId?: string },
): Promise<StoredFile | null> {
  try {
    const { ContentLength, ETag, VersionId, LastModified } = await client.send(
      new HeadObjectCommand(target),
    );
    if (ContentLength === undefined) return null;
    const writtenAt = LastModified ?? new Date(0);
    return {
      size: ContentLength,
      tag: ETag ?? writtenAt.toISOString(),
      version: VersionId ?? null,
      writtenAt,
    };
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

export async function uploadInParts(
  client: S3Client,
  target: { Bucket: string; Key: string },
  path: string,
  options: LargeFileOptions,
): Promise<void> {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const { UploadId } = await client.send(
      new CreateMultipartUploadCommand({
        ...target,
        ...(options.contentType ? { ContentType: options.contentType } : {}),
      }),
      options.signal ? { abortSignal: options.signal } : {},
    );
    if (!UploadId) throw new Error(`the bucket gave no upload ID for ${target.Key}`);
    const upload = { ...target, UploadId };
    let parts: CompletedPart[];
    try {
      parts = await sendParts(client, upload, file, size, path, options);
    } catch (error) {
      await clearAway(client, upload);
      throw error;
    }
    try {
      await persistently(
        () =>
          client.send(
            new CompleteMultipartUploadCommand({ ...upload, MultipartUpload: { Parts: parts } }),
          ),
        options,
        options.signal,
      );
    } catch (error) {
      // The parts may have been put together and only the answer lost.
      if ((await storedFile(client, target).catch(() => null))?.size === size) return;
      await clearAway(client, upload);
      throw error;
    }
  } finally {
    await file.close();
  }
}

/** Reads the file once, in order, and sends its parts a few at a time. */
async function sendParts(
  client: S3Client,
  upload: { Bucket: string; Key: string; UploadId: string },
  file: FileHandle,
  size: number,
  path: string,
  options: LargeFileOptions,
): Promise<CompletedPart[]> {
  // The first part that fails stops the rest, and says why the upload as a whole failed.
  const failed = new AbortController();
  const stop = options.signal ? AbortSignal.any([options.signal, failed.signal]) : failed.signal;
  const partBytes = partBytesFor(size);
  const hash = createHash('sha256');
  const parts: CompletedPart[] = [];
  const sending = new Set<Promise<void>>();
  let arrived = 0;

  const send = async (PartNumber: number, body: Buffer): Promise<void> => {
    const part = {
      ...upload,
      PartNumber,
      Body: body,
      ContentLength: body.length,
      // The bucket refuses a part that was damaged on the way.
      ContentMD5: createHash('md5').update(body).digest('base64'),
    };
    const { ETag } = await persistently(
      () => client.send(new UploadPartCommand(part), { abortSignal: stop }),
      options,
      stop,
    );
    if (!ETag) throw new Error(`the bucket gave no ETag for part ${PartNumber}`);
    parts.push({ PartNumber, ETag });
    arrived += body.length;
    options.onProgress?.(arrived);
  };

  try {
    for (let at = 0, number = 1; at < size; at += partBytes, number += 1) {
      const body = await readAt(file, at, Math.min(partBytes, size - at));
      if (!body) throw new FileChangedError(path);
      hash.update(body);
      const part: Promise<void> = send(number, body)
        .catch((error: unknown) => failed.abort(error))
        .finally(() => sending.delete(part));
      sending.add(part);
      if (sending.size >= AT_ONCE) await Promise.race(sending);
      stop.throwIfAborted();
    }
    await Promise.all(sending);
    stop.throwIfAborted();
    if (hash.digest('hex') !== options.sha256) throw new FileChangedError(path);
  } catch (error) {
    failed.abort();
    // A part that arrived after the clearing away would stay behind.
    await Promise.all(sending);
    throw error;
  }
  return parts.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
}

/** Sends a request until it gets an answer, unless the answer is a refusal. */
async function persistently<Answer>(
  send: () => Promise<Answer>,
  options: LargeFileOptions,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const pause = options.wait ?? ((ms: number) => wait(ms, undefined, signal ? { signal } : {}));
  for (const ms of WAITS_MS) {
    try {
      return await send();
    } catch (error) {
      if (signal?.aborted || !mayPass(error)) throw error;
      await pause(ms, signal);
    }
  }
  return send();
}

/** No answer at all, or one that says the bucket is busy or broken. */
function mayPass(error: unknown): boolean {
  const status = statusOf(error);
  return status === undefined || status >= 500 || status === 429 || status === 408;
}

/** Exactly these bytes of the file, or null if it ends before. */
async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const bytes = Buffer.allocUnsafe(length);
  for (let filled = 0; filled < length;) {
    const { bytesRead } = await file.read(bytes, filled, length - filled, position + filled);
    if (bytesRead === 0) return null;
    filled += bytesRead;
  }
  return bytes;
}

/**
 * Deletes the parts that arrived, which would otherwise be paid for and never seen. What went wrong
 * first is what the caller needs to hear, so a failure here is not reported; a lifecycle rule on
 * the bucket deletes what stays behind (docs/infra.md).
 */
async function clearAway(
  client: S3Client,
  upload: { Bucket: string; Key: string; UploadId: string },
): Promise<void> {
  await client.send(new AbortMultipartUploadCommand(upload)).catch(() => undefined);
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}
