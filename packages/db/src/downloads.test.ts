import { randomBytes, randomUUID } from 'node:crypto';

import { DOWNLOAD_URL_MINUTES, DOWNLOADS_PER_LICENCE } from '@sp/config';
import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { giveDownload, type BuildStore, type WantedDownload } from './downloads';
import { publishRelease, registerRelease, type NewRelease } from './releases';
import { atOnce, unsignedRelease, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-06-01T18:00:00.700Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

describe('downloads (plan 6.5)', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  beforeAll(async () => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    for (const version of ['1.0.0', '1.1.0']) await release({ version });
    await release({ version: '1.2.0-beta.1', channel: 'playtest' });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  let sequence = 0;
  /** A build that players can have: the horror game for Windows unless told otherwise. */
  async function release(change: Partial<NewRelease>) {
    sequence += 1;
    const added = unsignedRelease({
      sha256: randomBytes(32).toString('hex'),
      sizeBytes: 5_368_709_120,
      manifestSeq: sequence,
      ...change,
    });
    const by = { founderId: randomUUID(), releaseTokenId: randomUUID(), now: NOW };
    const registered = await registerRelease(sql, added, by);
    if (registered.status !== 'registered') throw new Error(registered.status);
    await db.sql`UPDATE releases SET hash_verified_at = ${NOW} WHERE id = ${registered.id}`;
    const { status } = await publishRelease(sql, {
      releaseId: registered.id,
      founderId: randomUUID(),
      reason: 'Patch day',
      now: NOW,
    });
    expect(status).toBe('published');
    return { ...added, id: registered.id };
  }

  let people = 0;
  /** Somebody with a creator's copy of the horror game. */
  async function licence() {
    people += 1;
    const email = `downloader${people}@example.test`;
    const [made] = await db.sql<{ id: string; user_id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'creator' FROM person, games WHERE slug = 'horror'
      RETURNING id, user_id
    `;
    return { entitlementId: made?.id ?? '', userId: made?.user_id ?? '' };
  }
  const setStatus = (id: string, status: 'suspended' | 'revoked') => db.sql`
    UPDATE entitlements
    SET status = ${status}, revoked_at = ${status === 'revoked' ? NOW : null} WHERE id = ${id}
  `;

  const signed: Parameters<BuildStore['presignGet']>[] = [];
  const builds: BuildStore = {
    presignGet: async (...asked) => {
      signed.push(asked);
      return `https://builds.example.test/${asked[0]}`;
    },
  };
  const download = (
    entitlementId: string,
    change: Partial<WantedDownload> = {},
    { now = NOW, from = builds }: { now?: Date; from?: BuildStore | null } = {},
  ) => {
    const wanted = { entitlementId, platform: 'windows', channel: 'stable', ...change } as const;
    return sql.begin((tx) => giveDownload(tx, from, wanted, now));
  };
  const log = async (id: string) => [
    ...(await db.sql<{ release_id: string; created_at: Date }[]>`
      SELECT release_id, created_at FROM downloads WHERE entitlement_id = ${id} ORDER BY created_at
    `),
  ];

  it('gives the current build for 15 minutes, and logs which one', async () => {
    const { entitlementId, userId } = await licence();
    const current = await release({ version: '1.1.1' });
    signed.length = 0;
    const given = await download(entitlementId, { userId });
    expect(given).toEqual({
      status: 'given',
      download: {
        url: `https://builds.example.test/${current.objectKey}`,
        // A signature counts in whole seconds, and this says what it does.
        expiresAt: new Date('2027-06-01T18:15:00Z'),
        fileName: current.objectKey.split('/').at(-1),
        version: '1.1.1',
        sizeBytes: 5_368_709_120,
        sha256: current.sha256,
      },
    });
    expect(DOWNLOAD_URL_MINUTES).toBe(15);
    expect(signed).toEqual([
      [
        current.objectKey,
        {
          from: new Date('2027-06-01T18:00:00Z'),
          expiresInSeconds: 900,
          downloadName: current.objectKey.split('/').at(-1),
        },
      ],
    ]);
    expect(await log(entitlementId)).toEqual([{ release_id: current.id, created_at: NOW }]);
  });

  it('gives a game the version it asked for only while that is the current one', async () => {
    const { entitlementId } = await licence();
    const good = await release({ version: '1.4.0' });
    expect(await download(entitlementId, { version: '1.4.0' })).toMatchObject({ status: 'given' });
    const bad = await release({ version: '1.5.0' });
    expect(await download(entitlementId, { version: '1.4.0' })).toEqual({ status: 'no_release' });
    // Taken back: the build that players had to leave is not given to anybody any more.
    const { sha256, objectKey } = good;
    const back = await release({ version: '1.4.0', sha256, objectKey });
    expect(await download(entitlementId, { version: '1.5.0' })).toEqual({ status: 'no_release' });
    const given = await download(entitlementId);
    expect(given).toMatchObject({ status: 'given', download: { version: '1.4.0', sha256 } });
    const releases = (await log(entitlementId)).map((row) => row.release_id);
    expect(releases).toEqual([good.id, back.id]);
    expect(releases).not.toContain(bad.id);
  });

  it('is refused without a live licence that gets the channel, and logs nothing', async () => {
    const mine = await licence();
    const theirs = await licence();
    const refused = async (id: string, change: Partial<WantedDownload>, status: string) => {
      expect(await download(id, change)).toEqual({ status });
      expect(await log(id)).toEqual([]);
    };
    signed.length = 0;
    await refused(randomUUID(), {}, 'no_licence');
    await refused(theirs.entitlementId, { userId: mine.userId }, 'no_licence');
    await refused(mine.entitlementId, { channel: 'playtest' }, 'wrong_kind');
    await refused(mine.entitlementId, { channel: 'early' }, 'wrong_kind');
    await refused(mine.entitlementId, { platform: 'macos' }, 'no_release');
    await setStatus(mine.entitlementId, 'suspended');
    await refused(mine.entitlementId, {}, 'suspended');
    await setStatus(mine.entitlementId, 'revoked');
    await refused(mine.entitlementId, {}, 'ended');
    expect(signed).toEqual([]);
  });

  describe('the limit for one licence', () => {
    const { limit, windowSeconds } = DOWNLOADS_PER_LICENCE;
    /** Downloads that started so many seconds after NOW. */
    const started = (id: string, seconds: number[]) => db.sql`
      INSERT INTO downloads (entitlement_id, release_id, created_at)
      SELECT ${id}, (SELECT id FROM releases LIMIT 1), at
      FROM unnest(${seconds.map((s) => later(s).toISOString())}::timestamptz[]) AS at
    `;
    const oneADay = Array.from({ length: limit }, (_, i) => -86_400 * (i + 2));

    it('is a number of downloads in some hours, whatever was refused in between', async () => {
      const { entitlementId, userId } = await licence();
      await started(entitlementId, oneADay);
      for (let i = 0; i < limit; i += 1) {
        // From the website and the game in turn. What is refused uses nothing up.
        const change = i % 2 ? { userId } : {};
        const { status } = await download(entitlementId, change, { now: later(i * 60) });
        expect(status).toBe('given');
        await download(entitlementId, { version: '0.9.0' }, { now: later(i * 60) });
      }
      const full = (seconds: number) =>
        download(entitlementId, { userId }, { now: later(seconds) });
      expect(await full(limit * 60)).toEqual({
        status: 'rate_limited',
        retryAfterSeconds: windowSeconds - limit * 60,
      });
      expect(await full(windowSeconds - 0.4)).toEqual({
        status: 'rate_limited',
        retryAfterSeconds: 1,
      });
      expect(await log(entitlementId)).toHaveLength(2 * limit);
      const other = await licence();
      expect(await download(other.entitlementId, {}, { now: later(limit * 60) })).toMatchObject({
        status: 'given',
      });
      // The first has left the window, and the second leaves it a minute later.
      expect(await full(windowSeconds)).toMatchObject({ status: 'given' });
      expect(await full(windowSeconds)).toEqual({ status: 'rate_limited', retryAfterSeconds: 60 });
    });

    it('lets only one of two at once be the last', async () => {
      const { entitlementId } = await licence();
      await started(
        entitlementId,
        Array.from({ length: limit - 1 }, (_, i) => -i - 1),
      );
      // Slow enough that both would have counted before either is in the log.
      const slow: BuildStore = {
        presignGet: async (...asked) => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return builds.presignGet(...asked);
        },
      };
      const ask = () => download(entitlementId, {}, { from: slow });
      const results = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM entitlements WHERE id = ${entitlementId} FOR UPDATE`,
        [ask, ask],
      );
      expect(results.map(({ status }) => status).sort()).toEqual(['given', 'rate_limited']);
      expect(await log(entitlementId)).toHaveLength(limit);
    });
  });

  it('gives nobody a file that is not the one that was checked', async () => {
    const { entitlementId } = await licence();
    const current = await release({ version: '1.1.2' });
    const stored = async (change: Record<string, string | Date | null>) =>
      db.sql`UPDATE releases SET ${db.sql(change)} WHERE id = ${current.id}`;
    await stored({ file_problem: 'different', file_problem_at: NOW });
    // Not that of the release before it either: a game never goes back by itself.
    expect(await download(entitlementId)).toEqual({ status: 'no_release' });
    expect(await download(entitlementId, { version: '1.1.2' })).toEqual({ status: 'no_release' });
    expect(await log(entitlementId)).toEqual([]);

    // A bucket that keeps versions still has the right one, so the link is for that.
    await stored({ file_version: 'v-1' });
    signed.length = 0;
    expect(await download(entitlementId)).toMatchObject({ status: 'given' });
    expect(signed[0]?.[1]).toMatchObject({ version: 'v-1' });
    await stored({ file_version: null, file_problem: null, file_problem_at: null });
    signed.length = 0;
    expect(await download(entitlementId)).toMatchObject({ status: 'given' });
    expect(signed[0]?.[1]).not.toHaveProperty('version');
  });

  it('either sees a refund of the same moment, or is in the log before it', async () => {
    const refunded = await licence();
    const [late] = await atOnce(
      db.sql,
      (tx) => tx`
        UPDATE entitlements SET status = 'revoked', revoked_at = ${NOW}
        WHERE id = ${refunded.entitlementId}
      `,
      [() => download(refunded.entitlementId)],
    );
    expect(late).toEqual({ status: 'ended' });
    expect(await log(refunded.entitlementId)).toEqual([]);

    const { entitlementId } = await licence();
    const wanted = { entitlementId, platform: 'windows', channel: 'stable' } as const;
    await sql.begin(async (tx) => {
      expect(await giveDownload(tx, builds, wanted, NOW)).toMatchObject({ status: 'given' });
      const refund = db.sql.begin(async (other) => {
        await other`SET LOCAL lock_timeout = '100ms'`;
        await other`
          UPDATE entitlements SET status = 'revoked', revoked_at = ${NOW} WHERE id = ${entitlementId}
        `;
      });
      await expect(refund).rejects.toThrow('lock timeout');
    });
    expect(await log(entitlementId)).toHaveLength(1);
  });

  it('logs nothing when no URL could be signed, and says what is missing', async () => {
    const { entitlementId } = await licence();
    await expect(download(entitlementId, {}, { from: null })).rejects.toThrow(
      'BUILDS_ACCESS_KEY_ID is not set',
    );
    const broken = { presignGet: () => Promise.reject(new Error('no such region')) };
    await expect(download(entitlementId, {}, { from: broken })).rejects.toThrow('no such region');
    expect(await log(entitlementId)).toEqual([]);
  });

  it('are a log the app can only add to', async () => {
    const { entitlementId } = await licence();
    await download(entitlementId);
    await expect(sql`UPDATE downloads SET created_at = now()`).rejects.toThrow('permission denied');
    await expect(sql`DELETE FROM downloads`).rejects.toThrow('permission denied');
    expect(await sql`SELECT 1 FROM downloads WHERE entitlement_id = ${entitlementId}`).toHaveLength(
      1,
    );
  });
});
