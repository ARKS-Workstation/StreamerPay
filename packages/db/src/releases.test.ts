import { randomBytes, randomUUID } from 'node:crypto';

import { RELEASE_TOKEN_HOURS } from '@sp/config';
import { newOpaqueToken } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueConsoleInvite, revokePasskey, signOutFounderEverywhere } from './console';
import {
  endOwnReleaseToken,
  issueReleaseToken,
  liveReleaseToken,
  readReleaseToken,
} from './release-tokens';
import {
  currentRelease,
  findRelease,
  listReleases,
  liveReleases,
  mayFollow,
  publishRelease,
  registeredReleases,
  registerRelease,
  type NewRelease,
} from './releases';
import { asApp, atOnce, unsignedRelease as release, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-05-03T09:00:00Z');
const minutes = (count: number, from = NOW) => new Date(from.getTime() + count * 60_000);

describe('releases and who registers them (plan 8.4)', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  /** Two founders. */
  let ada = '';
  let grace = '';
  beforeAll(async () => {
    sql = postgres(db.url, {
      prepare: false,
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ada = (await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now: NOW })).userId;
    grace = (await issueConsoleInvite(db.sql, { email: 'grace@owner.test', now: NOW })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  const make = (founderId = ada, now = NOW) =>
    issueReleaseToken(sql, { founderId, reason: 'Horror 1.0.3', now });

  describe('release tokens', () => {
    it('stand for the founder who made one, for a few hours, and are kept only as a hash', async () => {
      const { token, expiresAt } = await make();
      expect(token).toMatch(/^sprt_[A-Za-z0-9_-]{64}$/);
      expect(expiresAt).toEqual(minutes(RELEASE_TOKEN_HOURS * 60));
      const read = await readReleaseToken(sql, token, minutes(5));
      expect(read).toEqual({ id: expect.any(String) as string, founderId: ada });
      expect(await liveReleaseToken(sql, ada, minutes(6))).toEqual({
        createdAt: NOW,
        expiresAt,
        lastUsedAt: minutes(5),
      });
      expect(await readReleaseToken(sql, token, expiresAt)).toBeNull();
      expect(await liveReleaseToken(sql, ada, expiresAt)).toBeNull();

      const [row] = await db.sql<{ all: string }[]>`
        SELECT row_to_json(t)::text AS all FROM release_tokens t WHERE id = ${read?.id ?? ''}
      `;
      expect(row?.all).not.toContain(token.slice(26));
      const [audit] = await db.sql`
        SELECT actor, action, reason, after FROM audit_log
        WHERE entity = ${`release_token:${read?.id}`}
      `;
      expect(audit).toEqual({
        actor: `founder:${ada}`,
        action: 'release_token.make',
        reason: 'Horror 1.0.3',
        after: { expiresAt: expiresAt.toISOString() },
      });
    });

    it('are refused when they are not whole, not ours or of another kind', async () => {
      const { token } = await make();
      const forged = token.replace(/.{8}$/, 'AAAAAAAA');
      for (const other of [
        null,
        '',
        token.slice(0, -1),
        forged,
        newOpaqueToken('release_token').token,
        newOpaqueToken('refresh_token').token,
      ]) {
        expect(await readReleaseToken(sql, other, minutes(1))).toBeNull();
      }
      expect(await readReleaseToken(sql, token, minutes(1))).not.toBeNull();
    });

    it('are one for each founder: another one ends the one before', async () => {
      const first = await make();
      const other = await make(grace);
      const second = await make();
      expect(await readReleaseToken(sql, first.token, minutes(1))).toBeNull();
      expect(await readReleaseToken(sql, second.token, minutes(1))).not.toBeNull();
      expect(await readReleaseToken(sql, other.token, minutes(1))).not.toBeNull();
    });

    it('two made at once leave one that works', async () => {
      const made = await Promise.all([make(), make(), make()]);
      const read = await Promise.all(
        made.map(({ token }) => readReleaseToken(sql, token, minutes(1))),
      );
      expect(read.filter((one) => one !== null)).toHaveLength(1);
    });

    it('end when their founder ends them, once', async () => {
      const { token } = await make();
      expect(await endOwnReleaseToken(sql, { founderId: ada, now: minutes(2) })).toBe(true);
      expect(await readReleaseToken(sql, token, minutes(3))).toBeNull();
      expect(await endOwnReleaseToken(sql, { founderId: ada, now: minutes(4) })).toBe(false);
      const [audit] = await db.sql`
        SELECT actor, at FROM audit_log WHERE action = 'release_token.end'
      `;
      expect(audit).toEqual({ actor: `founder:${ada}`, at: minutes(2) });
    });

    it('end with everything else when a founder is signed out everywhere or loses a passkey', async () => {
      const { token } = await make();
      await signOutFounderEverywhere(sql, {
        actorId: grace,
        userId: ada,
        reason: 'Laptop stolen',
        now: minutes(1),
      });
      expect(await readReleaseToken(sql, token, minutes(2))).toBeNull();

      const again = await make(ada, minutes(3));
      const passkeyId = 'P'.repeat(43);
      await db.sql`
        INSERT INTO passkey_credentials (id, user_id, public_key, sign_count, transports,
                                         device_type, backed_up, name, created_at)
        VALUES (${passkeyId}, ${ada}, ${randomBytes(77)}, 0, '{internal}', 'multiDevice', true,
                'Phone', ${NOW})
      `;
      await revokePasskey(sql, {
        actorId: grace,
        userId: ada,
        passkeyId,
        reason: 'Phone lost',
        now: minutes(4),
      });
      expect(await readReleaseToken(sql, again.token, minutes(5))).toBeNull();
    });

    it('stop working when their founder’s account is deleted', async () => {
      const { userId } = await issueConsoleInvite(db.sql, { email: 'gone@owner.test', now: NOW });
      const { token } = await make(userId);
      await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${userId}`;
      expect(await readReleaseToken(sql, token, minutes(1))).toBeNull();
      await expect(make(userId)).rejects.toThrow(/only an owner has a release token/);
    });

    it('cannot be made for anyone else, made without an audit row, revived or extended', async () => {
      const row = (userId: string) => (tx: postgres.TransactionSql) => tx`
        INSERT INTO release_tokens (id, user_id, token_hash, created_at, expires_at)
        VALUES (${randomUUID()}, ${userId}, ${'c'.repeat(64)}, ${NOW}, ${minutes(60)})
      `;
      const [stranger] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('s@player.test', 's@player.test')
        RETURNING id
      `;
      await expect(sql.begin(row(stranger?.id ?? ''))).rejects.toThrow(
        /only an owner has a release token/,
      );
      const { userId } = await issueConsoleInvite(db.sql, { email: 'third@owner.test', now: NOW });
      await expect(sql.begin(row(userId))).rejects.toThrow(/made without an audit row/);

      const { token } = await make();
      const id = (await readReleaseToken(sql, token, minutes(1)))?.id ?? '';
      await endOwnReleaseToken(sql, { founderId: ada, now: minutes(2) });
      await expect(sql`UPDATE release_tokens SET ended_at = NULL WHERE id = ${id}`).rejects.toThrow(
        /a release token only ends, once/,
      );
      await expect(
        asApp(
          db.sql,
          (tx) => tx`UPDATE release_tokens SET expires_at = ${minutes(600)} WHERE id = ${id}`,
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM release_tokens WHERE id = ${id}`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe('registering', () => {
    const by = () => ({ founderId: ada, releaseTokenId: randomUUID(), now: NOW });
    const publish = (id: string) =>
      db.sql`
      WITH checked AS (UPDATE releases SET hash_verified_at = ${NOW} WHERE id = ${id} RETURNING id)
      SELECT id FROM checked
    `.then(() => db.sql`UPDATE releases SET published_at = ${NOW} WHERE id = ${id}`);

    it('keeps the signed bytes as they came, unverified and unpublished, and audits it', async () => {
      const new_ = release({ manifest: Buffer.from('{ "spaces" : "kept" }\n') });
      const who = by();
      const result = await registerRelease(sql, new_, who);
      expect(result).toEqual({
        status: 'registered',
        id: expect.any(String) as string,
        repeated: false,
      });
      const listed = await listReleases(sql, { game: 'horror', platform: 'windows' });
      expect(listed).toEqual([
        {
          id: result.status === 'registered' ? result.id : '',
          channel: 'stable',
          version: '1.0.0',
          manifestSeq: 1,
          sha256: new_.sha256,
          objectKey: new_.objectKey,
          manifest: new_.manifest,
          signature: new_.signature,
          keyId: new_.keyId,
          verifiedAt: null,
          failure: null,
          fileProblem: null,
          fileVersion: null,
          publishedAt: null,
        },
      ]);
      const [audit] = await db.sql`
        SELECT actor, entity, after FROM audit_log WHERE action = 'release.register'
      `;
      expect(audit).toEqual({
        actor: `founder:${ada}`,
        entity: `release:${result.status === 'registered' ? result.id : ''}`,
        after: {
          game: 'horror',
          platform: 'windows',
          channel: 'stable',
          version: '1.0.0',
          manifestSeq: 1,
          required: false,
          sha256: new_.sha256,
          keyId: new_.keyId,
          releaseToken: who.releaseTokenId,
        },
      });
    });

    it('gives the same manifest the same answer again, at once or later', async () => {
      const same = release({ channel: 'playtest', manifestSeq: 4 });
      const answers = await Promise.all(
        [by(), by(), by()].map((who) => registerRelease(sql, same, who)),
      );
      const ids = new Set(answers.map((one) => (one.status === 'registered' ? one.id : one)));
      expect(ids.size).toBe(1);
      expect(answers.filter((one) => one.status === 'registered' && !one.repeated)).toHaveLength(1);
      expect(await registerRelease(sql, same, by())).toMatchObject({ repeated: true });
      const [rows] = await db.sql<{ audits: string }[]>`
        SELECT count(*)::text AS audits FROM audit_log
        WHERE action = 'release.register' AND after ->> 'channel' = 'playtest'
      `;
      expect(rows?.audits).toBe('1');
    });

    it('takes one of two releases that were signed with the same sequence', async () => {
      const [one, two] = await Promise.all([
        registerRelease(sql, release({ channel: 'early', version: '2.0.0' }), by()),
        registerRelease(sql, release({ channel: 'early', version: '2.0.1' }), by()),
      ]);
      const refused = [one, two].filter((result) => result.status !== 'registered');
      expect(refused).toEqual([{ status: 'sequence_taken', latestSeq: 1 }]);
      // A lower one is no better, and a gap is fine.
      const early = (manifestSeq: number) =>
        registerRelease(sql, release({ channel: 'early', version: '2.0.2', manifestSeq }), by());
      expect(await early(9)).toMatchObject({ status: 'registered' });
      expect(await early(5)).toEqual({ status: 'sequence_taken', latestSeq: 9 });
    });

    it('never lets two builds carry a version that players already have', async () => {
      const first = await registerRelease(
        sql,
        release({ game: 'cozy', version: '1.4.0+7', manifestSeq: 1 }),
        by(),
      );
      const changed = release({
        game: 'cozy',
        channel: 'playtest',
        version: '1.4.0+8',
        sha256: 'cd'.repeat(32),
      });
      // Not published yet: a mistake can still be put right under the same version.
      expect(await registerRelease(sql, changed, by())).toMatchObject({ status: 'registered' });
      await publish(first.status === 'registered' ? first.id : '');
      expect(await registerRelease(sql, { ...changed, manifestSeq: 2 }, by())).toEqual({
        status: 'version_taken',
      });
      // The same build on another channel, and a new version, are fine. So is the other platform.
      for (const fine of [
        release({ game: 'cozy', channel: 'early', version: '1.4.0+7' }),
        { ...changed, version: '1.4.1', manifestSeq: 3 },
        release({ ...changed, platform: 'macos', manifestSeq: 1 }),
      ]) {
        expect(await registerRelease(sql, fine, by())).toMatchObject({ status: 'registered' });
      }
    });

    it('knows only the games there are', async () => {
      expect(await registerRelease(sql, release({ game: 'solitaire' }), by())).toEqual({
        status: 'unknown_game',
      });
      expect(await listReleases(sql, { game: 'solitaire', platform: 'windows' })).toBeNull();
      expect(await listReleases(sql, { game: 'szr', platform: 'macos' })).toEqual([]);
    });

    it('lists the newest of every channel, however many there are of another', async () => {
      await db.sql`
        INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                              min_supported, size_bytes, sha256, object_key, manifest, signature,
                              key_id)
        SELECT g.id, 'macos', CASE WHEN n = 1 THEN 'early' ELSE 'stable' END, '1.0.' || n, n,
               false, '1.0.0', 1, ${'ab'.repeat(32)}, 'builds/' || n || '.zip', '{}', 's', 'release-1'
        FROM games g, generate_series(1, 130) AS n
        WHERE g.slug = 'szr'
        ORDER BY n
      `;
      const listed = (await listReleases(sql, { game: 'szr', platform: 'macos' })) ?? [];
      const of = (channel: string) =>
        listed.filter((one) => one.channel === channel).map((one) => one.manifestSeq);
      expect(of('stable')).toEqual(Array.from({ length: 100 }, (_, i) => 130 - i));
      expect(of('early')).toEqual([1]);
    });
  });
});

describe('what the players of a channel get (plan 8.2)', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  beforeAll(() => {
    sql = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  const horror = { game: 'horror', platform: 'windows', channel: 'stable' } as const;
  const now = (target: Partial<Parameters<typeof currentRelease>[1]> = {}) =>
    currentRelease(sql, { ...horror, ...target });
  const add = async (change: Partial<NewRelease>) => {
    const added = release({ sha256: randomBytes(32).toString('hex'), sizeBytes: 1000, ...change });
    const by = { founderId: randomUUID(), releaseTokenId: randomUUID(), now: NOW };
    const result = await registerRelease(sql, added, by);
    if (result.status !== 'registered') throw new Error(result.status);
    return { ...added, id: result.id };
  };
  const verify = ({ id }: { id: string }) =>
    db.sql`UPDATE releases SET hash_verified_at = ${NOW} WHERE id = ${id}`;
  const publish = async ({ id }: { id: string }) => {
    const by = { founderId: randomUUID(), reason: 'Patch day', now: NOW };
    expect(await publishRelease(sql, { releaseId: id, ...by })).toMatchObject({
      status: 'published',
    });
  };

  it('is the last release that was published there, a rollback too', async () => {
    expect(await now()).toBeNull();
    const first = await add({ version: '1.0.0' });
    // Neither one that is only registered, nor one that is only verified.
    expect(await now()).toBeNull();
    await verify(first);
    expect(await now()).toBeNull();
    await publish(first);
    const { sha256, objectKey, version, manifest, signature, keyId } = first;
    expect(await now()).toEqual({
      ...{ id: first.id, version, sha256, sizeBytes: 1000, fileVersion: null },
      ...{ objectKey, manifest, signature, keyId },
    });

    const second = await add({ manifestSeq: 2, version: '1.1.0' });
    await verify(second);
    expect(await now()).toMatchObject({ id: first.id });
    await publish(second);
    expect(await now()).toMatchObject({ id: second.id });
    // Back to the first build: a new manifest, with a sequence of its own.
    const back = await add({ manifestSeq: 3, version, sha256, objectKey });
    await verify(back);
    await publish(back);
    expect(await now()).toMatchObject({ id: back.id, version: '1.0.0' });
  });

  it('is its own for each game, platform and channel', async () => {
    const places = [
      { game: 'cozy' },
      { game: 'horror', platform: 'macos' },
      { game: 'horror', channel: 'playtest' },
    ] as const;
    for (const place of places) expect(await now(place)).toBeNull();
    for (const [index, place] of places.entries()) {
      const added = await add({ ...place, version: `2.${index}.0` });
      await verify(added);
      await publish(added);
    }
    const versions = await Promise.all(places.map((place) => now(place)));
    expect(versions.map((one) => one?.version)).toEqual(['2.0.0', '2.1.0', '2.2.0']);
    expect(await now({ game: 'nothing-of-ours' })).toBeNull();
    expect(await now({ channel: 'early' })).toBeNull();
  });

  it('is `stable` for every licence, `playtest` for playtesters, and `early` for creator copies', () => {
    const kinds = ['purchase', 'creator', 'playtest', 'review'] as const;
    const followers = (channel: NewRelease['channel']) =>
      kinds.filter((kind) => mayFollow(kind, channel));
    expect(followers('stable')).toEqual(kinds);
    expect(followers('playtest')).toEqual(['playtest']);
    expect(followers('early')).toEqual(['creator']);
  });
});

describe('the releases on the console’s page (plan 14.2)', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  beforeAll(() => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  const founderId = randomUUID();
  const add = async (change: Partial<NewRelease>, { verified = true } = {}) => {
    const added = release({ sha256: randomBytes(32).toString('hex'), ...change });
    const by = { founderId, releaseTokenId: randomUUID(), now: NOW };
    const result = await registerRelease(sql, added, by);
    if (result.status !== 'registered') throw new Error(result.status);
    if (verified) {
      await db.sql`UPDATE releases SET hash_verified_at = ${NOW} WHERE id = ${result.id}`;
    }
    return { ...added, id: result.id };
  };
  const publish = (releaseId: string, replaces?: string | null) =>
    publishRelease(sql, {
      releaseId,
      founderId,
      reason: 'Patch day',
      now: minutes(5),
      ...(replaces === undefined ? {} : { replaces }),
    });

  it('come one by one, with their game and what players have now', async () => {
    expect(await findRelease(sql, randomUUID())).toBeNull();
    const first = await add({ version: '1.0.0', required: true });
    expect(await findRelease(sql, first.id)).toEqual({
      ...{ id: first.id, game: 'horror', title: expect.any(String) as string },
      ...{ platform: 'windows', channel: 'stable', version: '1.0.0', manifestSeq: 1 },
      ...{ required: true, sha256: first.sha256, objectKey: first.objectKey },
      ...{ manifest: first.manifest, signature: first.signature, keyId: first.keyId },
      ...{ registeredAt: NOW, verifiedAt: NOW, failure: null, publishedAt: null },
      ...{ fileProblem: null, fileVersion: null },
      ...{ live: null, versionTaken: false, mendedBy: null, sameFile: null },
    });
    await publish(first.id);
    const live = {
      ...{ id: first.id, version: '1.0.0', manifestSeq: 1, required: true, minSupported: '1.0.0' },
    };
    expect(await findRelease(sql, first.id)).toMatchObject({ publishedAt: minutes(5), live });
    const second = await add({ version: '1.1.0', manifestSeq: 2 });
    expect(await findRelease(sql, second.id)).toMatchObject({ publishedAt: null, live });
    // Another build under a version that players know.
    const same = await add({ version: '1.1.0', manifestSeq: 1, channel: 'playtest' });
    await publish(second.id);
    expect(await findRelease(sql, same.id)).toMatchObject({ live: null, versionTaken: true });
    expect(await findRelease(sql, second.id)).toMatchObject({ versionTaken: false });
  });

  it('are listed as they came, the newest first, a page at a time', async () => {
    const [one, two, three] = [
      await add({ game: 'cozy', version: '3.0.0' }),
      await add({ game: 'szr', version: '3.0.0' }, { verified: false }),
      await add({ game: 'cozy', platform: 'macos', version: '3.0.0' }),
    ];
    const ids = async (page: Parameters<typeof registeredReleases>[1]) =>
      (await registeredReleases(sql, page)).map(({ id }) => id);
    expect(await ids({ limit: 3 })).toEqual([three.id, two.id, one.id]);
    expect(await ids({ limit: 1, before: three.id })).toEqual([two.id]);
    expect((await ids({ limit: 100, before: two.id }))[0]).toBe(one.id);
    // Before all of them.
    const oldest = '00000000-0000-7000-8000-000000000000';
    expect(await ids({ limit: 100, before: oldest })).toEqual([]);
  });

  it('say for each channel what its players have, and what they had before', async () => {
    const put = async (change: Partial<NewRelease>) => {
      const added = await add(change);
      expect(await publish(added.id)).toMatchObject({ status: 'published', repeated: false });
      return added;
    };
    const target = { game: 'szr', platform: 'windows', channel: 'playtest' } as const;
    const first = await put({ ...target, version: '0.1.0', manifestSeq: 1 });
    await put({ ...target, version: '0.2.0', manifestSeq: 2 });
    // The same build, signed again: not one to go back to.
    const { sha256, objectKey } = await put({ ...target, version: '0.3.0', manifestSeq: 3 });
    await put({ ...target, version: '0.3.0', sha256, objectKey, manifestSeq: 4 });
    // Never published, so players never had it.
    await add({ ...target, version: '0.4.0', manifestSeq: 5 });
    // The other channels have their own.
    await put({ ...target, channel: 'early', version: '0.5.0' });
    await put({ ...target, channel: 'stable', version: '0.6.0', manifestSeq: 2 });
    const mac = await put({ game: 'szr', platform: 'macos', version: '0.3.0' });
    const cozy = await put({ game: 'cozy', platform: 'macos', manifestSeq: 9, version: '1.0.0' });

    const had = (...versions: string[]) =>
      versions.map((version) => ({ version, keyIds: ['release-1'] }));
    const live = await liveReleases(sql);
    expect(
      live.map((one) => [one.game, one.platform, one.channel, one.version, one.earlier]),
    ).toEqual([
      ['horror', 'windows', 'stable', '1.1.0', had('1.0.0')],
      ['cozy', 'macos', 'stable', '1.0.0', []],
      ['szr', 'windows', 'stable', '0.6.0', []],
      ['szr', 'windows', 'playtest', '0.3.0', had('0.2.0', '0.1.0')],
      ['szr', 'windows', 'early', '0.5.0', []],
      ['szr', 'macos', 'stable', '0.3.0', []],
    ]);
    expect(live.map(({ id }) => id)).toEqual(expect.arrayContaining([mac.id, cozy.id]));
    expect(live.every((one) => one.live?.id === one.id)).toBe(true);

    // Back to the first: then the ones after it are what they had before.
    const again = { ...target, version: '0.1.0', sha256: first.sha256 };
    await put({ ...again, manifestSeq: 6, keyId: 'release-2' });
    const back = (await liveReleases(sql)).find(({ channel }) => channel === 'playtest');
    expect([back?.version, back?.earlier]).toEqual(['0.1.0', had('0.3.0', '0.2.0')]);
    // Whoever goes on from there hears of every key that has signed this build.
    await put({ ...target, version: '0.7.0', manifestSeq: 7 });
    const [last] = (await liveReleases(sql)).filter(({ version }) => version === '0.7.0');
    expect(last?.earlier[0]).toEqual({
      ...{ version: '0.1.0', keyIds: ['release-1', 'release-2'] },
    });

    // After a long life, the last twenty.
    for (let minor = 0; minor <= 21; minor += 1) {
      await put({ game: 'cozy', version: `2.${minor}.0`, manifestSeq: minor + 2 });
    }
    const long = (await liveReleases(sql)).find(({ version }) => version === '2.21.0');
    expect(long?.earlier).toEqual(had(...Array.from({ length: 20 }, (_, i) => `2.${20 - i}.0`)));
  });

  it('know a build that was mended before anybody had it, and never put it out', async () => {
    const target = { game: 'szr', platform: 'macos', channel: 'early' } as const;
    const faulty = await add({ ...target, version: '8.0.0', manifestSeq: 1 });
    const mended = await add({ ...target, version: '8.0.0+2', manifestSeq: 2 });
    expect(await findRelease(sql, faulty.id)).toMatchObject({ mendedBy: 2 });
    expect(await findRelease(sql, mended.id)).toMatchObject({ mendedBy: null });
    expect(await publish(faulty.id)).toEqual({ status: 'mended', mendedBy: 2 });
    // It was the right one after all: signed again, it is the latest.
    const { sha256, objectKey, version } = faulty;
    const after = await add({ ...target, version, sha256, objectKey, manifestSeq: 3 });
    expect(await publish(mended.id)).toEqual({ status: 'mended', mendedBy: 3 });

    // Whoever registers a mended build at the same moment is seen.
    const [refused] = await atOnce(
      db.sql,
      async (tx) => {
        await tx`
          SELECT pg_advisory_xact_lock(hashtextextended(
            'release:' || id::text || ':macos:early', 0)) FROM games WHERE slug = 'szr'
        `;
        await tx`
          INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                                min_supported, size_bytes, sha256, object_key, manifest, signature,
                                key_id)
          SELECT id, 'macos', 'early', '8.0.0', 4, false, '1.0.0', 1, ${'ef'.repeat(32)},
                 'builds/x.zip', '{}', 's', 'release-1' FROM games WHERE slug = 'szr'
        `;
      },
      [() => publish(after.id)],
    );
    expect(refused).toEqual({ status: 'mended', mendedBy: 4 });
  });

  it('know what else their file is to players', async () => {
    const file = randomBytes(32).toString('hex');
    const horror = { platform: 'macos', sha256: file, objectKey: 'builds/horror.dmg' } as const;
    const first = await add({ ...horror, version: '9.0.0' });
    const other = await add({ ...horror, game: 'cozy', channel: 'early', version: '9.0.0' });
    // Nobody has it yet.
    expect(await findRelease(sql, other.id)).toMatchObject({ sameFile: null });
    await publish(first.id);
    const title = (await findRelease(sql, first.id))?.title;
    const sameFile = { title, platform: 'macos', version: '9.0.0' };
    expect(await findRelease(sql, other.id)).toMatchObject({ sameFile });
    const wrong = await add({ ...horror, version: '9.0.1', manifestSeq: 2 });
    expect(await findRelease(sql, wrong.id)).toMatchObject({ sameFile });
    // The same build of the same version once more, on any channel, is no other one.
    const again = await add({ ...horror, channel: 'playtest', version: '9.0.0+4' });
    expect(await findRelease(sql, again.id)).toMatchObject({ sameFile: null });
  });

  it('are published only in place of the one that the founder saw', async () => {
    const target = { game: 'cozy', channel: 'early' } as const;
    const first = await add({ ...target, version: '7.0.0', manifestSeq: 1 });
    expect(await publish(first.id, randomUUID())).toEqual({ status: 'replaces_another' });
    expect(await publish(first.id, null)).toMatchObject({ status: 'published', repeated: false });
    const second = await add({ ...target, version: '7.1.0', manifestSeq: 2 });
    const third = await add({ ...target, version: '7.2.0', manifestSeq: 3 });
    // Nothing was there when the page was opened, or something else.
    for (const stale of [null, second.id]) {
      expect(await publish(third.id, stale)).toEqual({ status: 'replaces_another' });
    }
    // Two founders at once, each in place of the first.
    const answers = await atOnce(
      db.sql,
      (tx) => tx`
        SELECT pg_advisory_xact_lock(hashtextextended(
          'release_publish:' || id::text || ':windows', 0)) FROM games WHERE slug = 'cozy'
      `,
      [() => publish(second.id, first.id), () => publish(third.id, first.id)],
    );
    expect(answers.filter(({ status }) => status === 'published')).toHaveLength(1);
    const [refused] = answers.filter(({ status }) => status !== 'published');
    expect(refused?.status).toMatch(/^(?:replaces_another|superseded)$/);
    // Whoever publishes it again hears that it is out, whatever they saw.
    expect(await publish(first.id, null)).toMatchObject({ status: 'published', repeated: true });

    const audits = await db.sql<{ before: unknown; after: unknown }[]>`
      SELECT before, after FROM audit_log
      WHERE action = 'release.publish' AND entity = ANY (${[second, third].map(
        ({ id }) => `release:${id}`,
      )})
    `;
    expect(audits).toHaveLength(1);
    expect(audits[0]?.before).toEqual({
      publishedAt: null,
      players: { version: '7.0.0', manifestSeq: 1, required: false },
    });
  });
});
