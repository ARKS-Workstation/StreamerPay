import { randomBytes, randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import {
  CHECK_CLAIM_MINUTES,
  claimBuildCheck,
  doubtBuild,
  dropBuildCheck,
  keepBuildCheck,
  liveBuilds,
  MISSING_AGAIN_MINUTES,
  recordBuildCheck,
  type BuildCheck,
} from './release-checks';
import { currentRelease, publishRelease, registerRelease, type NewRelease } from './releases';
import { atOnce, unsignedRelease, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-05-03T09:00:00Z');
const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);

describe('checking stored builds, and publishing (plan 8.4)', () => {
  const db = useMigratedDatabase();
  /** Two workers, each with a connection pool of its own, as the app's role. */
  let sql: postgres.Sql;
  let other: postgres.Sql;
  let ada = '';
  beforeAll(async () => {
    const connect = () =>
      postgres(db.url, {
        max: 4,
        connection: { options: '-c role=sp_app' },
        onnotice: () => undefined,
      });
    sql = connect();
    other = connect();
    ada = (await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now: NOW })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql.end();
    await other.end();
  });

  /** Each release gets a channel to itself, and a version that no other build has. */
  const everyPlace = () =>
    ['horror', 'cozy', 'szr'].flatMap((game) =>
      (['windows', 'macos'] as const).flatMap((platform) =>
        (['stable', 'playtest', 'early'] as const).map((channel) => ({ game, platform, channel })),
      ),
    );
  let places = everyPlace();
  const place = () => {
    const version = `1.${places.length}.0`;
    const next = places.shift();
    if (!next) throw new Error('more releases than channels');
    return { ...next, version };
  };

  async function add(change: Partial<NewRelease> = {}, now = NOW) {
    const sha256 = change.sha256 ?? randomBytes(32).toString('hex');
    const release = unsignedRelease({ sizeBytes: 1000, ...change, sha256 });
    const result = await registerRelease(sql, release, {
      founderId: ada,
      releaseTokenId: randomUUID(),
      now,
    });
    if (result.status !== 'registered') throw new Error(result.status);
    return { ...release, id: result.id };
  }
  const right = ({ sizeBytes, sha256 }: { sizeBytes: number; sha256: string }) => ({
    sizeBytes,
    sha256,
  });
  const row = async (id: string) => {
    const [found] = await db.sql`
      SELECT hash_verified_at AS verified, hash_failure AS failure, hash_failed_at AS failed,
             hash_checking_at AS checking
      FROM releases WHERE id = ${id}
    `;
    return found;
  };
  const claim = async (now = NOW, from = sql): Promise<BuildCheck> => {
    const check = await claimBuildCheck(from, now);
    if (!check) throw new Error('nothing to check');
    return check;
  };
  const verify = async (now = NOW) => {
    const check = await claim(now);
    expect(await recordBuildCheck(sql, check, right(check), now)).toBe('verified');
  };
  const publish = (releaseId: string, now = NOW, from = sql) =>
    publishRelease(from, { releaseId, founderId: ada, reason: 'Patch day', now });

  it('takes each new build once, the oldest first, and verifies only the right file', async () => {
    const target = place();
    const first = await add(target);
    const second = await add(place(), minutes(1));
    const third = await add(place(), minutes(2));
    const check = await claim();
    expect(check).toEqual({
      releaseIds: [first.id],
      objectKey: first.objectKey,
      sha256: first.sha256,
      sizeBytes: 1000,
      aliveAt: NOW,
    });
    expect(await recordBuildCheck(sql, check, right(first), minutes(3))).toBe('verified');
    expect(await row(first.id)).toEqual({
      verified: minutes(3),
      failure: null,
      failed: null,
      checking: null,
    });

    // Another hash; and the right hash with another size, whatever that would mean.
    for (const [release, found] of [
      [second, { sizeBytes: 1000, sha256: 'cd'.repeat(32) }],
      [third, { sizeBytes: 1001, sha256: third.sha256 }],
    ] as const) {
      const next = await claim();
      expect(next.releaseIds).toEqual([release.id]);
      expect(await recordBuildCheck(sql, next, found, minutes(4))).toBe('different');
      expect(await row(release.id)).toEqual({
        verified: null,
        failure: 'different',
        failed: minutes(4),
        checking: null,
      });
    }
    // A wrong file stays wrong until someone uploads it again.
    expect(await claimBuildCheck(sql, minutes(60 * 24))).toBeNull();
  });

  it('gives workers who ask at once a build each', async () => {
    const releases = [await add(place()), await add(place()), await add(place())];
    const claims = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM releases WHERE hash_verified_at IS NULL FOR UPDATE`,
      [sql, other, sql].map((from) => () => claimBuildCheck(from, NOW)),
    );
    const taken = claims.map((check) => check?.releaseIds.join());
    expect(taken.sort()).toEqual(releases.map(({ id }) => id).sort());
    expect(await claimBuildCheck(sql, NOW)).toBeNull();
    for (const check of claims) {
      if (check) await recordBuildCheck(sql, check, right(check), NOW);
    }
  });

  it('leaves out what a worker has just failed to read, and gives it back at once', async () => {
    const broken = await add(place());
    const fine = await add(place(), minutes(1));
    const check = await claim();
    expect(check.releaseIds).toEqual([broken.id]);
    await dropBuildCheck(sql, check);
    expect(await row(broken.id)).toMatchObject({ checking: null, failure: null });
    const next = await claimBuildCheck(sql, NOW, [broken.objectKey]);
    expect(next?.releaseIds).toEqual([fine.id]);
    if (next) await recordBuildCheck(sql, next, right(next), NOW);
    expect(await claimBuildCheck(sql, NOW, [broken.objectKey])).toBeNull();
    await verify();
  });

  it('gives a dead worker’s build to another, whose word then counts', async () => {
    const release = await add(place());
    const slow = await claim();
    expect(await claimBuildCheck(other, minutes(CHECK_CLAIM_MINUTES - 0.1))).toBeNull();
    // Still reading: the time starts again.
    const kept = await keepBuildCheck(sql, slow, minutes(4));
    expect(kept).toEqual({ ...slow, aliveAt: minutes(4) });
    expect(await claimBuildCheck(other, minutes(CHECK_CLAIM_MINUTES + 0.1))).toBeNull();
    const taken = await claim(minutes(4 + CHECK_CLAIM_MINUTES), other);
    expect(taken.releaseIds).toEqual([release.id]);

    // The first one was only slow. It hears that the build is not its own any more.
    if (!kept) throw new Error('lost too early');
    expect(await keepBuildCheck(sql, kept, minutes(10))).toBeNull();
    expect(await recordBuildCheck(sql, kept, null, minutes(10))).toBe('lost');
    await dropBuildCheck(sql, kept);
    expect(await row(release.id)).toMatchObject({ checking: taken.aliveAt, failure: null });
    expect(await recordBuildCheck(other, taken, right(release), minutes(11))).toBe('verified');
    // And a verdict stands: whoever comes too late changes nothing.
    expect(await recordBuildCheck(other, taken, null, minutes(12))).toBe('lost');
    expect(await row(release.id)).toMatchObject({ verified: minutes(11), failure: null });
  });

  it('looks for a missing file again, but only for the newest release of a channel', async () => {
    const target = place();
    const release = await add(target);
    expect(await recordBuildCheck(sql, await claim(), null, NOW)).toBe('missing');
    expect(await row(release.id)).toMatchObject({ verified: null, failure: 'missing' });
    expect(await claimBuildCheck(sql, minutes(MISSING_AGAIN_MINUTES - 1))).toBeNull();
    const again = await claim(minutes(MISSING_AGAIN_MINUTES));
    expect(again.releaseIds).toEqual([release.id]);
    expect(await recordBuildCheck(sql, again, null, minutes(MISSING_AGAIN_MINUTES))).toBe(
      'missing',
    );

    // Something new comes first, even if it was registered later.
    const other = await add(place(), minutes(59));
    const first = await claim(minutes(59));
    expect(first.releaseIds).toEqual([other.id]);
    await recordBuildCheck(sql, first, right(other), minutes(59));

    // Once its channel has a newer release, nobody needs the old one.
    const newer = await add({ ...target, manifestSeq: 2 }, minutes(60));
    const next = await claim(minutes(60));
    expect(next.releaseIds).toEqual([newer.id]);
    expect(await recordBuildCheck(sql, next, right(newer), minutes(61))).toBe('verified');
    expect(await claimBuildCheck(sql, minutes(120))).toBeNull();
  });

  it('settles every release that waits for the same file, a repaired one too', async () => {
    const target = place();
    const wrong = await add(target);
    await recordBuildCheck(sql, await claim(), { sizeBytes: 1000, sha256: 'cd'.repeat(32) }, NOW);
    const same = { sha256: wrong.sha256, objectKey: wrong.objectKey };
    const repaired = await add({ ...target, ...same, manifestSeq: 2 });
    const elsewhere = await add({ ...place(), ...same });
    // The same key in a manifest that names another size is a file of its own.
    const odd = await add({ ...place(), ...same, sizeBytes: 5 }, minutes(1));
    const check = await claim();
    expect(check.releaseIds.sort()).toEqual([wrong.id, repaired.id, elsewhere.id].sort());
    expect(await recordBuildCheck(sql, check, right(wrong), minutes(2))).toBe('verified');
    for (const { id } of [wrong, repaired, elsewhere]) {
      expect(await row(id)).toMatchObject({ verified: minutes(2), failure: null, failed: null });
    }
    const last = await claim();
    expect(last.releaseIds).toEqual([odd.id]);
    expect(await recordBuildCheck(sql, last, right(wrong), minutes(2))).toBe('different');
  });

  describe('the file of a build that players have', () => {
    const file = async (id: string) => {
      const [found] = await db.sql`
        SELECT file_tag AS tag, file_version AS version, file_problem AS problem,
               hash_verified_at IS NOT NULL AS verified
        FROM releases WHERE id = ${id}
      `;
      return found;
    };
    const watched = async (objectKey: string) => {
      const build = (await liveBuilds(sql)).find((one) => one.objectKey === objectKey);
      if (!build) throw new Error('nobody has this build');
      return build;
    };
    /** Players of a channel have a build, whose file had this mark when it was read. */
    const out = async (seen: { tag: string; version?: string }) => {
      const target = place();
      const release = await add(target);
      const check = await claim();
      expect(await recordBuildCheck(sql, check, { ...right(check), ...seen }, NOW)).toBe(
        'verified',
      );
      expect(await publish(release.id)).toMatchObject({ status: 'published' });
      return { ...release, target };
    };
    const given = ({ target }: { target: Parameters<typeof currentRelease>[1] }) =>
      currentRelease(sql, target);

    it('is watched, and not given while it is in doubt or found to be another one', async () => {
      const release = await out({ tag: 'a' });
      const { id, objectKey, sha256 } = release;
      expect(await watched(objectKey)).toEqual({
        ...{ objectKey, tag: 'a', version: null, problem: null },
      });
      expect(await given(release)).toMatchObject({ id, fileVersion: null });

      // Somebody writes there. Nobody gets that before it was read.
      const before = await watched(objectKey);
      await doubtBuild(sql, before, { problem: 'changed', lost: false }, minutes(1));
      expect(await given(release)).toBeNull();
      const check = await claim(minutes(1));
      expect(check).toMatchObject({ releaseIds: [id], objectKey });
      const other = { sizeBytes: 1000, sha256: 'cd'.repeat(32), tag: 'b' };
      expect(await recordBuildCheck(sql, check, other, minutes(1))).toBe('different');
      expect(await file(id)).toEqual({
        ...{ tag: 'b', version: null, problem: 'different', verified: true },
      });
      expect(await given(release)).toBeNull();
      // It is not read again while it stays the same, and nothing is due for it.
      expect(await claimBuildCheck(sql, minutes(60 * 24))).toBeNull();

      // Sent again, it is read again, and players have it back without another release.
      await doubtBuild(
        sql,
        await watched(objectKey),
        { problem: 'changed', lost: false },
        minutes(2),
      );
      const again = await claim(minutes(2));
      const mended = { sizeBytes: 1000, sha256, tag: 'c' };
      expect(await recordBuildCheck(sql, again, mended, minutes(2))).toBe('verified');
      expect(await file(id)).toMatchObject({ tag: 'c', problem: null });
      expect(await given(release)).toMatchObject({ id });
      // Whoever looked before that has nothing to say any more.
      await doubtBuild(sql, before, { problem: 'missing', lost: false }, minutes(3));
      expect(await file(id)).toMatchObject({ problem: null });
    });

    it('is not given as soon as anybody has found another one there', async () => {
      const release = await out({ tag: 'a' });
      const { sha256, objectKey, version, target } = release;
      // It is signed for another year, and its file is read for that.
      const renewed = await add({ ...target, version, sha256, objectKey, manifestSeq: 2 });
      const check = await claim();
      expect(check.releaseIds).toEqual([renewed.id]);
      const other = { sizeBytes: 1000, sha256: 'cd'.repeat(32), tag: 'b' };
      expect(await recordBuildCheck(sql, check, other, minutes(1))).toBe('different');
      expect(await given(release)).toBeNull();
      // The same for one that is gone.
      const third = await add({ ...target, version, sha256, objectKey, manifestSeq: 3 });
      const next = await claim(minutes(2));
      expect(next.releaseIds).toContain(third.id);
      expect(await recordBuildCheck(sql, next, null, minutes(2))).toBe('missing');
      expect(await file(release.id)).toMatchObject({ tag: null, problem: 'missing' });
      // And the right one helps them all.
      const last = await claim(minutes(2 + MISSING_AGAIN_MINUTES));
      await recordBuildCheck(sql, last, { ...right(last), tag: 'c' }, minutes(20));
      expect(await given(release)).toMatchObject({ id: release.id });
    });

    it('goes on being given in the version that was checked, where the bucket keeps them', async () => {
      const release = await out({ tag: 'a', version: 'v1' });
      const { id, objectKey } = release;
      const kept = { id, fileVersion: 'v1' };
      expect(await given(release)).toMatchObject(kept);
      await doubtBuild(
        sql,
        await watched(objectKey),
        { problem: 'changed', lost: false },
        minutes(1),
      );
      expect(await given(release)).toMatchObject(kept);
      const other = { sizeBytes: 1000, sha256: 'cd'.repeat(32), tag: 'b', version: 'v2' };
      expect(await recordBuildCheck(sql, await claim(minutes(1)), other, minutes(1))).toBe(
        'different',
      );
      expect(await file(id)).toMatchObject({ tag: 'b', version: 'v1', problem: 'different' });
      expect(await given(release)).toMatchObject(kept);
      // Until that version is gone as well.
      await doubtBuild(
        sql,
        await watched(objectKey),
        { problem: 'changed', lost: true },
        minutes(2),
      );
      expect(await given(release)).toBeNull();
      await recordBuildCheck(sql, await claim(minutes(2)), other, minutes(2));
    });
  });

  describe('publishing', () => {
    // The channels are used up by now.
    beforeAll(async () => {
      await db.sql`DELETE FROM releases`;
      places = everyPlace();
    });

    it('AT-34 is refused until the stored file is the one that the manifest names', async () => {
      const release = await add(place());
      const refused = { status: 'not_verified', failure: null };
      expect(await publish(release.id)).toEqual(refused);
      const check = await claim();
      expect(await publish(release.id)).toEqual(refused);
      await recordBuildCheck(sql, check, { sizeBytes: 1000, sha256: 'cd'.repeat(32) }, NOW);
      expect(await publish(release.id)).toEqual({ ...refused, failure: 'different' });
      // The table insists on it as well, whoever asks.
      await expect(
        sql`UPDATE releases SET published_at = ${NOW} WHERE id = ${release.id}`,
      ).rejects.toThrow(/releases_check/);
      const [audits] = await db.sql<{ count: string }[]>`
        SELECT count(*)::text AS count FROM audit_log
        WHERE action = 'release.publish' AND entity = ${`release:${release.id}`}
      `;
      expect(audits?.count).toBe('0');
    });

    it('happens once, with its audit row, however many ask', async () => {
      const release = await add(place());
      await verify(minutes(1));
      const answers = await Promise.all(
        [sql, other, sql].map((from) => publish(release.id, minutes(2), from)),
      );
      expect(answers.filter((one) => one.status === 'published' && !one.repeated)).toHaveLength(1);
      for (const answer of answers) {
        expect(answer).toMatchObject({ status: 'published', at: minutes(2) });
      }
      const audits = await db.sql`
        SELECT actor, reason, before, after, at FROM audit_log
        WHERE action = 'release.publish' AND entity = ${`release:${release.id}`}
      `;
      expect([...audits]).toEqual([
        {
          actor: `founder:${ada}`,
          reason: 'Patch day',
          before: { publishedAt: null, players: null },
          after: {
            publishedAt: minutes(2).toISOString(),
            game: release.game,
            platform: release.platform,
            channel: release.channel,
            sha256: release.sha256,
            players: { version: release.version, manifestSeq: 1, required: false },
          },
          at: minutes(2),
        },
      ]);
      expect(await publish(randomUUID())).toEqual({ status: 'not_found' });
    });

    it('holds when the clock of the worker is ahead of the console’s', async () => {
      const release = await add(place());
      await verify(minutes(5));
      expect(await publish(release.id, minutes(4))).toMatchObject({ at: minutes(5) });
    });

    it('never puts an older release behind what players have', async () => {
      const target = place();
      const older = await add(target);
      const newer = await add({ ...target, manifestSeq: 7, version: '2.0.0' });
      await verify();
      await verify();
      expect(await publish(newer.id)).toMatchObject({ status: 'published' });
      expect(await publish(older.id)).toEqual({ status: 'superseded', latestSeq: 7 });
    });

    it('lets one of two builds have a version, on any channel, even when both go out at once', async () => {
      const { game, platform } = { game: 'szr', platform: 'macos' } as const;
      const builds = await Promise.all(
        (['stable', 'early'] as const).map((channel, index) =>
          add({ game, platform, channel, version: `3.0.0+${index}`, manifestSeq: 50 }),
        ),
      );
      await verify();
      await verify();
      const answers = await Promise.all(
        builds.map(({ id }, index) => publish(id, NOW, index ? sql : other)),
      );
      expect(answers.map(({ status }) => status).sort()).toEqual(['published', 'version_taken']);
      // The same build under that version is no other build.
      const winner = builds[answers.findIndex(({ status }) => status === 'published')];
      if (!winner) throw new Error('neither was published');
      const { sha256, objectKey, version } = winner;
      const again = await add({
        ...{ game, platform, sha256, objectKey, version },
        channel: 'playtest',
        manifestSeq: 50,
      });
      await verify();
      expect(await publish(again.id)).toMatchObject({ status: 'published' });
    });
  });
});
