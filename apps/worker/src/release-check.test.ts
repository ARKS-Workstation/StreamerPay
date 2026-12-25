import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { claimBuildCheck, currentRelease, migrate, publishRelease, registerRelease } from '@sp/db';
import { createLogger } from '@sp/domain';
import { localDirectoryStorage, type ObjectStorage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { checkBuilds, releaseCheckJob } from './release-check';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('checking stored builds (plan 8.4)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let folder = '';
  let bucket: ObjectStorage;
  /** How often the worker opened each file. */
  const reads = new Map<string, number>();
  let builds: ObjectStorage;
  let lines: string[] = [];
  const log = createLogger(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    folder = await mkdtemp(join(tmpdir(), 'sp-builds-'));
    bucket = localDirectoryStorage(folder);
    builds = reading((key, options) => bucket.read(key, options));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
    await rm(folder, { recursive: true, force: true });
  });
  beforeEach(() => {
    lines = [];
    reads.clear();
  });

  /** The bucket, with something else for reading a file. */
  const reading = (read: ObjectStorage['read']): ObjectStorage => ({
    ...bucket,
    read: (key, options) => {
      reads.set(key, (reads.get(key) ?? 0) + 1);
      return read(key, options);
    },
  });
  const store = async (key: string, bytes: Buffer) => {
    await mkdir(dirname(join(folder, key)), { recursive: true });
    await writeFile(join(folder, key), bytes);
  };

  let seq = 0;
  /** Registers a release whose manifest names `build`, and stores `stored` under its key. */
  async function add(build: Buffer, stored: Buffer | null = build) {
    const hash = sha256(build);
    seq += 1;
    const version = `1.${seq}.0`;
    const objectKey = `builds/horror/windows/${hash}/horror-${version}-windows.zip`;
    if (stored) await store(objectKey, stored);
    const result = await registerRelease(
      app,
      {
        game: 'horror',
        platform: 'windows',
        channel: 'stable',
        version,
        manifestSeq: seq,
        required: false,
        minSupported: '1.0.0',
        sizeBytes: build.length,
        sha256: hash,
        objectKey,
        manifest: Buffer.from(`{"sha256":"${hash}"}`),
        signature: Buffer.from('signature'),
        keyId: 'release-1',
      },
      { founderId: randomUUID(), releaseTokenId: randomUUID(), now: new Date() },
    );
    if (result.status !== 'registered') throw new Error(result.status);
    return { id: result.id, objectKey };
  }
  const row = async (id: string) => {
    const [found] = await db.sql<{ verified: boolean; failure: string | null; free: boolean }[]>`
      SELECT hash_verified_at IS NOT NULL AS verified, hash_failure AS failure,
             hash_checking_at IS NULL AS free
      FROM releases WHERE id = ${id}
    `;
    return found;
  };
  const VERIFIED = { verified: true, failure: null, free: true };
  const WAITING = { verified: false, failure: null, free: true };
  const publish = (releaseId: string) =>
    publishRelease(app, {
      releaseId,
      founderId: randomUUID(),
      reason: 'Patch day',
      now: new Date(),
    });
  const run = (options: Partial<Parameters<typeof checkBuilds>[0]> = {}) =>
    checkBuilds({ sql: app, builds, log, ...options });

  it('AT-34 a build whose stored file is not the one in its manifest is never published', async () => {
    const build = randomBytes(200_000);
    const tampered = Buffer.from(build);
    tampered.writeUInt8(tampered.readUInt8(100_000) ^ 1, 100_000);
    const release = await add(build, tampered);
    expect(await publish(release.id)).toEqual({ status: 'not_verified', failure: null });
    await run();
    expect(await row(release.id)).toEqual({ verified: false, failure: 'different', free: true });
    expect(await publish(release.id)).toEqual({ status: 'not_verified', failure: 'different' });
    await expect(
      app`UPDATE releases SET published_at = now() WHERE id = ${release.id}`,
    ).rejects.toThrow(/releases_check/);
    expect(lines.join('')).toContain('the stored build is not what its manifest names');

    // Uploaded again and registered again, as `release-cli publish` does, it is fine.
    await store(release.objectKey, build);
    const again = await add(build);
    await run();
    expect(await row(again.id)).toEqual(VERIFIED);
    expect(await publish(again.id)).toMatchObject({ status: 'published' });
  });

  it('reads each build once, whatever its size, and leaves it alone afterwards', async () => {
    const large = await add(randomBytes(3_000_000));
    const small = await add(Buffer.from('a'));
    await run();
    expect([await row(large.id), await row(small.id)]).toEqual([VERIFIED, VERIFIED]);
    await run();
    expect([...reads.values()]).toEqual([1, 1]);
  });

  it('needs no reading to see that a file is missing or has another size', async () => {
    const missing = await add(randomBytes(1000), null);
    const short = await add(randomBytes(1000), randomBytes(999));
    await run();
    expect(await row(missing.id)).toMatchObject({ verified: false, failure: 'missing' });
    expect(await row(short.id)).toMatchObject({ verified: false, failure: 'different' });
    expect(reads.size).toBe(0);
  });

  it('takes a broken connection for what it is, and still checks the other builds', async () => {
    const bytes = randomBytes(300_000);
    const broken = await add(bytes);
    const cut = await add(randomBytes(300_000));
    const fine = await add(randomBytes(300_000));
    const failing = reading((key, options) => {
      if (key === broken.objectKey) {
        return Promise.resolve(
          Readable.from(
            (function* () {
              yield bytes.subarray(0, 1000);
              throw new Error('read ECONNRESET');
            })(),
          ),
        );
      }
      // Some connections end early and say nothing about it.
      if (key === cut.objectKey) return Promise.resolve(Readable.from([randomBytes(5)]));
      return bucket.read(key, options);
    });
    const error = await run({ builds: failing }).catch((thrown: unknown) => thrown);
    expect((error as AggregateError).errors.map(String)).toEqual([
      'Error: read ECONNRESET',
      `Error: the bucket sent 5 of the 300000 bytes of ${cut.objectKey}`,
    ]);
    expect([await row(broken.id), await row(cut.id)]).toEqual([WAITING, WAITING]);
    expect(await row(fine.id)).toEqual(VERIFIED);
    await run();
    expect([await row(broken.id), await row(cut.id)]).toEqual([VERIFIED, VERIFIED]);
  });

  it('reads no build twice when two runs overlap', async () => {
    const added = [];
    for (let count = 0; count < 4; count += 1) added.push(await add(randomBytes(500_000)));
    await Promise.all([run(), run(), run()]);
    expect([...reads.values()]).toEqual([1, 1, 1, 1]);
    for (const { id } of added) expect(await row(id)).toEqual(VERIFIED);
  });

  describe('a build that players have', () => {
    const given = async () =>
      (await currentRelease(app, { game: 'horror', platform: 'windows', channel: 'stable' }))?.id;
    /** Players have a build of these bytes. */
    const out = async (bytes: Buffer) => {
      const release = await add(bytes);
      await run();
      expect(await publish(release.id)).toMatchObject({ status: 'published' });
      expect(await given()).toBe(release.id);
      reads.clear();
      lines = [];
      return release;
    };

    it('is left alone while its file is the one that was read', async () => {
      await out(randomBytes(1000));
      await run();
      await run();
      expect([reads.size, lines]).toEqual([0, []]);
    });

    it('AT-34 is given to nobody once another file is in its place, until it is sent again', async () => {
      const build = randomBytes(200_000);
      const { id, objectKey } = await out(build);
      // As large as the right one, from somebody who has the key that writes to the bucket.
      await store(objectKey, randomBytes(200_000));
      await run();
      expect(await given()).toBeUndefined();
      expect(lines.join('')).toContain('somebody has written to a build that players get');
      expect(lines.join('')).toContain('the stored build is not what its manifest names');
      // It is read once, and not in every minute from then on.
      await run();
      expect([...reads.values()]).toEqual([1]);

      // `release-cli publish` sends the right one. Players have it back before anybody publishes.
      await store(objectKey, build);
      await run();
      expect(await given()).toBe(id);
    });

    it('is given to nobody while its file is gone, or cannot be read', async () => {
      const build = randomBytes(1000);
      const { id, objectKey } = await out(build);
      await rm(join(folder, objectKey));
      await run();
      await run();
      expect(await given()).toBeUndefined();
      expect(lines.filter((line) => line.includes('is gone from the bucket'))).toHaveLength(1);

      await store(objectKey, build);
      const failing = reading(() => Promise.reject(new Error('read ECONNRESET')));
      await expect(run({ builds: failing })).rejects.toThrow('ECONNRESET');
      expect(await given()).toBeUndefined();
      await run();
      expect(await given()).toBe(id);
    });

    it('does not keep the others waiting when the bucket says nothing of it', async () => {
      await out(randomBytes(1000));
      const waiting = await add(randomBytes(1000));
      let asked = 0;
      const silent = {
        ...builds,
        fileAt: (key: string) => {
          asked += 1;
          return asked === 1 ? Promise.reject(new Error('ETIMEDOUT')) : bucket.fileAt(key);
        },
      };
      await expect(run({ builds: silent })).rejects.toThrow('ETIMEDOUT');
      expect(await row(waiting.id)).toEqual(VERIFIED);
      expect(await given()).not.toBeUndefined();
    });

    it('is not taken for good when somebody writes there while it is read', async () => {
      const build = randomBytes(100_000);
      const release = await add(build);
      const swapping = reading(async (key, options) => {
        const body = await bucket.read(key, options);
        // The right bytes are on their way, and another file takes their place.
        body.once('end', () => writeFileSync(join(folder, key), randomBytes(100_000)));
        return body;
      });
      await expect(run({ builds: swapping })).rejects.toThrow('changed while it was being read');
      expect(await row(release.id)).toEqual(WAITING);
      await run();
      expect(await row(release.id)).toMatchObject({ verified: false, failure: 'different' });
    });

    it('comes in the version that was read, from a bucket that keeps versions', async () => {
      const bytes = randomBytes(1000);
      // Two writings of one key, the later one from somebody else.
      const writings: Buffer[] = [bytes];
      const at = (version?: string) => {
        const nth = version === undefined ? writings.length - 1 : Number(version.slice(1)) - 1;
        const file = writings[nth];
        return file && { file, version: `v${nth + 1}` };
      };
      const versioned: ObjectStorage = {
        ...bucket,
        fileAt: async (key, version) => {
          const found = at(version);
          if (!found || !key.includes(sha256(bytes))) return bucket.fileAt(key);
          const writtenAt = new Date();
          return {
            size: found.file.length,
            tag: sha256(found.file),
            version: found.version,
            writtenAt,
          };
        },
        read: async (_key, options) =>
          Readable.from([at(options?.version)?.file ?? Buffer.alloc(0)]),
      };
      const release = await add(bytes);
      await run({ builds: versioned });
      await publish(release.id);
      const current = () =>
        currentRelease(app, { game: 'horror', platform: 'windows', channel: 'stable' });
      expect(await current()).toMatchObject({ id: release.id, fileVersion: 'v1' });
      writings.push(randomBytes(1000));
      await run({ builds: versioned });
      expect(await current()).toMatchObject({ id: release.id, fileVersion: 'v1' });
      // Whoever comes next has the bucket without versions, which is another one to the worker.
      await run();
      expect(await current()).toMatchObject({ id: release.id, fileVersion: null });
    });
  });

  describe('a build that takes a long time', () => {
    /** A file that arrives in `count` pieces, with `between` run after each. */
    const slow = (bytes: Buffer, count: number, between: (piece: number) => Promise<void>) =>
      reading(() =>
        Promise.resolve(
          Readable.from(
            (async function* () {
              const size = Math.ceil(bytes.length / count);
              for (let piece = 0; piece < count; piece += 1) {
                yield bytes.subarray(piece * size, (piece + 1) * size);
                await between(piece);
              }
            })(),
          ),
        ),
      );

    it('stays with its worker for as long as that is still reading', async () => {
      const bytes = randomBytes(100_000);
      const release = await add(bytes);
      let now = Date.now();
      const clock = () => new Date(now);
      const offered: unknown[] = [];
      await run({
        clock,
        builds: slow(bytes, 20, async () => {
          now += 60_000;
          offered.push(await claimBuildCheck(app, clock()));
        }),
      });
      expect(offered).toEqual(Array.from({ length: 20 }, () => null));
      expect(await row(release.id)).toEqual(VERIFIED);
    });

    it('is given up when another worker has taken it, and says nothing about the file', async () => {
      const bytes = randomBytes(100_000);
      const release = await add(bytes);
      let now = Date.now();
      let pieces = 0;
      await run({
        clock: () => new Date(now),
        builds: slow(bytes, 20, async (piece) => {
          pieces += 1;
          if (piece !== 3) return;
          // The process stood still for ten minutes, and another one came by.
          expect(await claimBuildCheck(app, new Date(now + 10 * 60_000))).not.toBeNull();
          now += 11 * 60_000;
        }),
      });
      expect(pieces).toBeLessThan(20);
      expect(await row(release.id)).toEqual({ verified: false, failure: null, free: false });
      expect(lines.join('')).toContain('another worker has taken this build over');
      await db.sql`UPDATE releases SET hash_checking_at = NULL WHERE id = ${release.id}`;
      await run();
      expect(await row(release.id)).toEqual(VERIFIED);
    });

    it('is given back at once when the worker stops, even if the bucket sends nothing', async () => {
      const bytes = randomBytes(100_000);
      const release = await add(bytes);
      const stop = new AbortController();
      const silent = new Readable({ read: () => undefined });
      silent.push(bytes.subarray(0, 1000));
      const running = run({
        signal: stop.signal,
        builds: reading(() => {
          setTimeout(() => stop.abort(new Error('shutting down')), 50);
          return Promise.resolve(silent);
        }),
      });
      await expect(running).rejects.toThrow('shutting down');
      expect(await row(release.id)).toEqual(WAITING);
      await run();
      expect(await row(release.id)).toEqual(VERIFIED);
    });
  });

  it('runs every minute, and a long read does not keep the next run waiting', async () => {
    const release = await add(randomBytes(1000));
    const job = releaseCheckJob(app, builds);
    expect(job).toMatchObject({ cron: '* * * * *', concurrency: 2 });
    await job.handler({}, { log, signal: new AbortController().signal } as unknown as JobContext);
    expect(await row(release.id)).toEqual(VERIFIED);
  });
});
