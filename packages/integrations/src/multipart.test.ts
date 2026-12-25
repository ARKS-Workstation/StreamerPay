import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  S3Client,
  UploadPartCommand,
  type UploadPartCommandInput,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FileChangedError, partBytesFor, storedFile, uploadInParts } from './multipart';

const MIB = 1024 * 1024;
const TARGET = { Bucket: 'sp-builds', Key: 'builds/horror/windows/game.zip' };
const UPLOAD = { ...TARGET, UploadId: 'upload-1' };
const later = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));

// Every upload hashes 40 MiB or more, which takes a busy machine seconds.
describe('uploading a build in parts (plan 8.4)', { timeout: 60_000 }, () => {
  const s3 = mockClient(S3Client);
  const client = new S3Client({ region: 'us-east-1' });
  let dir: string;
  let file: string;
  /** 40 MiB: two whole parts and half a one, each with bytes of its own. */
  const bytes = Buffer.concat([
    Buffer.alloc(16 * MIB, 1),
    Buffer.alloc(16 * MIB, 2),
    Buffer.alloc(8 * MIB, 3),
  ]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sent = () =>
    s3
      .commandCalls(UploadPartCommand)
      .map((call) => call.args[0].input)
      .sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
  const etag = (input: UploadPartCommandInput) => ({ ETag: `"part-${input.PartNumber}"` });
  let waits: number[];
  const upload = (options: Partial<Parameters<typeof uploadInParts>[3]> = {}) =>
    uploadInParts(client, TARGET, file, {
      sha256,
      wait: async (ms) => void waits.push(ms),
      ...options,
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sp-multipart-'));
    file = join(dir, 'game.zip');
    await writeFile(file, bytes);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    waits = [];
    s3.reset();
    s3.on(CreateMultipartUploadCommand).resolves({ UploadId: UPLOAD.UploadId });
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      // The later parts arrive first.
      await later(4 - (input.PartNumber ?? 0));
      return etag(input);
    });
    s3.on(CompleteMultipartUploadCommand).resolves({});
    s3.on(AbortMultipartUploadCommand).resolves({});
  });

  it('sends every byte once, each part with its MD5, and puts them together in order', async () => {
    const progress: number[] = [];
    await upload({
      contentType: 'application/zip',
      onProgress: (arrived) => progress.push(arrived),
    });

    expect(s3.commandCalls(CreateMultipartUploadCommand)[0]?.args[0].input).toEqual({
      ...TARGET,
      ContentType: 'application/zip',
    });
    const parts = sent();
    expect(parts.map((part) => [part.PartNumber, part.ContentLength])).toEqual([
      [1, 16 * MIB],
      [2, 16 * MIB],
      [3, 8 * MIB],
    ]);
    const body = parts.map((part) => part.Body as Buffer);
    expect(Buffer.concat(body).equals(bytes)).toBe(true);
    expect(parts.map((part) => part.ContentMD5)).toEqual(
      body.map((part) => createHash('md5').update(part).digest('base64')),
    );
    expect(s3.commandCalls(CompleteMultipartUploadCommand)[0]?.args[0].input).toEqual({
      ...UPLOAD,
      MultipartUpload: {
        Parts: [1, 2, 3].map((n) => ({ PartNumber: n, ETag: `"part-${n}"` })),
      },
    });
    expect(progress.at(-1)).toBe(bytes.length);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(0);
  });

  it('keeps no more than four parts on their way', async () => {
    const large = join(dir, 'large.zip');
    const content = Buffer.alloc(130 * MIB, 9);
    await writeFile(large, content);
    let now = 0;
    let most = 0;
    let gather = () => {};
    const four = new Promise<void>((resolve) => (gather = resolve));
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      now += 1;
      most = Math.max(most, now);
      if (now === 4) gather();
      // However long four of them take to be read; and then as long as a fifth would take.
      await four;
      await later(250);
      now -= 1;
      return etag(input);
    });
    await uploadInParts(client, TARGET, large, {
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    expect(sent()).toHaveLength(9);
    expect(most).toBe(4);
  });

  it('makes the parts larger for a file that would need more than 10,000 of them', () => {
    expect(partBytesFor(1)).toBe(16 * MIB);
    expect(partBytesFor(10_000 * 16 * MIB)).toBe(16 * MIB);
    const terabytes = 5 * 1024 ** 4;
    expect(partBytesFor(terabytes) % MIB).toBe(0);
    expect(Math.ceil(terabytes / partBytesFor(terabytes))).toBeLessThanOrEqual(10_000);
  });

  it('sends a part again when the connection drops or the bucket is busy, after a wait', async () => {
    const tries = new Map<number, number>();
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      const number = input.PartNumber ?? 0;
      const tried = (tries.get(number) ?? 0) + 1;
      tries.set(number, tried);
      if (number === 2 && tried < 3) throw new Error('connection reset');
      if (number === 3 && tried === 1) throw answered(503, 'SlowDown');
      return etag(input);
    });
    const progress: number[] = [];
    await upload({ onProgress: (arrived) => progress.push(arrived) });
    expect(Object.fromEntries(tries)).toEqual({ 1: 1, 2: 3, 3: 2 });
    expect([...waits].sort((a, b) => a - b)).toEqual([1_000, 1_000, 5_000]);
    expect(progress).toHaveLength(3);
    expect(s3.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(1);
  });

  it('puts the parts together again after a dropped connection too', async () => {
    s3.on(CompleteMultipartUploadCommand).rejectsOnce(new Error('connection reset')).resolves({});
    await upload();
    expect(waits).toEqual([1_000]);
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(0);
  });

  it('gives up at once when the bucket refuses', async () => {
    s3.on(UploadPartCommand).rejects(answered(403, 'AccessDenied'));
    await expect(upload()).rejects.toThrow('AccessDenied');
    expect(waits).toEqual([]);
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
  });

  it('stops waiting when it is told to', async () => {
    const stop = new AbortController();
    s3.on(UploadPartCommand).callsFake(async () => {
      setTimeout(() => stop.abort(new Error('stopped by hand')), 5);
      throw new Error('connection reset');
    });
    const began = performance.now();
    // The real wait, which would take a second.
    const stopped = uploadInParts(client, TARGET, file, { sha256, signal: stop.signal });
    await expect(stopped).rejects.toThrow('stopped by hand');
    expect(performance.now() - began).toBeLessThan(900);
  });

  it.each([1, 2, 3])(
    'stores nothing when part %i cannot be sent, however the others go',
    async (failing) => {
      s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
        // At once, so it fails while the file is still being read.
        if (input.PartNumber === failing) throw new Error('connection reset');
        await later(2);
        return etag(input);
      });
      await expect(upload()).rejects.toThrow('connection reset');
      expect(waits).toEqual([1_000, 5_000, 15_000, 30_000]);
      expect(s3.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
      expect(s3.commandCalls(AbortMultipartUploadCommand)[0]?.args[0].input).toEqual(UPLOAD);
    },
  );

  it('clears away only once every part has come to an end', async () => {
    const order: string[] = [];
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      if (input.PartNumber === 1) throw answered(403, 'AccessDenied');
      await later(20);
      order.push(`part ${input.PartNumber}`);
      return etag(input);
    });
    s3.on(AbortMultipartUploadCommand).callsFake(async () => {
      order.push('cleared away');
      return {};
    });
    await expect(upload()).rejects.toThrow('AccessDenied');
    expect(order.at(-1)).toBe('cleared away');
  });

  it('says what went wrong first, even when clearing away fails too', async () => {
    s3.on(UploadPartCommand).rejects(new Error('connection reset'));
    s3.on(AbortMultipartUploadCommand).rejects(new Error('still no connection'));
    await expect(upload()).rejects.toThrow('connection reset');
  });

  it('stores nothing when the file is not the one that was hashed', async () => {
    await expect(upload({ sha256: 'f'.repeat(64) })).rejects.toThrow(FileChangedError);
    expect(sent()).toHaveLength(3);
    expect(s3.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
  });

  it('stops when it is told to', async () => {
    const stop = new AbortController();
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      if (input.PartNumber === 2) stop.abort(new Error('stopped by hand'));
      return etag(input);
    });
    await expect(upload({ signal: stop.signal })).rejects.toThrow('stopped by hand');
    expect(s3.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
  });

  it('is done when the bucket put the parts together and only its answer was lost', async () => {
    s3.on(CompleteMultipartUploadCommand).rejects(new Error('socket hang up'));
    s3.on(HeadObjectCommand, TARGET).resolves({ ContentLength: bytes.length });
    await expect(upload()).resolves.toBeUndefined();
    expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(0);
  });

  it('fails when the last step failed and the bucket has no such object', async () => {
    s3.on(CompleteMultipartUploadCommand).rejects(new Error('socket hang up'));
    for (const head of [
      () => s3.on(HeadObjectCommand).rejects(notFound()),
      () => s3.on(HeadObjectCommand).resolves({ ContentLength: 12 }),
      () => s3.on(HeadObjectCommand).rejects(new Error('still no connection')),
    ]) {
      s3.resetHistory();
      head();
      await expect(upload()).rejects.toThrow('socket hang up');
      expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
    }
  });

  it('refuses an answer without the IDs that the next step needs', async () => {
    s3.on(UploadPartCommand).resolves({});
    await expect(upload()).rejects.toThrow(/no ETag for part/);
    s3.on(CreateMultipartUploadCommand).resolves({});
    await expect(upload()).rejects.toThrow(/no upload ID/);
  });

  it('knows the file under a key, no file, and a failure apart', async () => {
    const writtenAt = new Date('2027-05-03T09:00:00Z');
    const head = { ContentLength: 7, ETag: '"a-3"', LastModified: writtenAt };
    s3.on(HeadObjectCommand).resolves(head);
    expect(await storedFile(client, TARGET)).toEqual({
      ...{ size: 7, tag: '"a-3"', version: null, writtenAt },
    });
    // A bucket that keeps versions, and a service that gives no mark: then the time has to do.
    s3.on(HeadObjectCommand, { ...TARGET, VersionId: 'v1' }).resolves({
      ...{ ContentLength: 7, LastModified: writtenAt, VersionId: 'v1' },
    });
    expect(await storedFile(client, { ...TARGET, VersionId: 'v1' })).toEqual({
      ...{ size: 7, tag: '2027-05-03T09:00:00.000Z', version: 'v1', writtenAt },
    });
    s3.on(HeadObjectCommand).rejects(notFound());
    expect(await storedFile(client, TARGET)).toBeNull();
    s3.on(HeadObjectCommand).rejects(answered(403, 'Forbidden'));
    await expect(storedFile(client, TARGET)).rejects.toThrow('Forbidden');
  });
});

/** An error as the client throws it for an answer of the bucket. */
const answered = (httpStatusCode: number, name: string) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
const notFound = () => answered(404, 'NotFound');
