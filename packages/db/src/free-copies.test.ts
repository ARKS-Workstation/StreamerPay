import { randomUUID } from 'node:crypto';

import { CREATOR_COPIES_FOR } from '@sp/config';
import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { approveActivation, startActivation } from './activation';
import { issueConsoleInvite } from './console';
import {
  countPlaytesters,
  endPlaytest,
  FreeCopyError,
  giveFreeCopies,
  giveReviewCopy,
  listGameCopies,
  listReviewCopies,
  openPlaytest,
  PLAYTEST_MAX_DAYS,
  syncFreeCopies,
  takeBackReviewCopy,
} from './free-copies';
import { atOnce, leftAndCameBack, seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-04-01T09:00:00Z');
const days = (count: number) => new Date(NOW.getTime() + count * 86_400_000);

describe('free copies of the games (plan 4.1, 9.2, T36, P14)', () => {
  const db = useMigratedDatabase();
  /** Two processes, each with connections of its own, as the app's role. */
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
    [sql, other] = [connect(), connect()];
    ada = (await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now: NOW })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => Promise.all([sql.end(), other.end()]));
  afterEach(async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    await db.sql`UPDATE games SET status = 'announced', playtest_ends_at = NULL`;
    await syncFreeCopies(sql, NOW);
    earlier = (await db.sql<{ id: string }[]>`SELECT id FROM audit_log`).map(({ id }) => id);
  });

  const by = (reason = 'Launch week', now = NOW) => ({ founderId: ada, reason, now });

  let creators = 0;
  /** A creator whose account works, unless the test says otherwise. */
  async function creator({ tier = 'full', status = 'active', channel = true, agreed = true } = {}) {
    creators += 1;
    const handle = `free_${creators}`;
    const { userId, creatorId } = await seedCreator(db.sql, handle);
    await db.sql`UPDATE creators SET tier = ${tier}, status = ${status} WHERE id = ${creatorId}`;
    if (channel) await addChannel(creatorId);
    if (!agreed) await db.sql`DELETE FROM terms_acceptances WHERE user_id = ${userId}`;
    return { userId, creatorId };
  }
  const addChannel = (creatorId: string) => db.sql`
    INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
    VALUES (${creatorId}, 'twitch', ${creatorId}, 'oauth')
  `;
  const agree = (userId: string) => db.sql`
    INSERT INTO terms_acceptances (user_id, document, version) VALUES (${userId}, 'creator', '1.0.0')
  `;
  const set = (creatorId: string, change: { tier?: string; status?: string }) =>
    db.sql`UPDATE creators SET ${db.sql(change)} WHERE id = ${creatorId}`;

  /** The copies someone has now, such as `creator horror`. */
  const copies = async (userId: string, kind: string | null = null) => {
    const rows = await db.sql<{ copy: string }[]>`
      SELECT e.kind || ' ' || g.slug AS copy FROM entitlements e JOIN games g ON g.id = e.game_id
      WHERE e.user_id = ${userId} AND e.status <> 'revoked'
        AND (${kind}::text IS NULL OR e.kind = ${kind})
      ORDER BY 1
    `;
    return rows.map(({ copy }) => copy);
  };
  const ALL = ['creator cozy', 'creator horror', 'creator szr'];
  /** What this test has added to the audit log. */
  let earlier: string[] = [];
  const audits = (entity: string) => db.sql`
    SELECT actor, action, before, after, reason, at FROM audit_log
    WHERE entity = ${entity} AND id <> ALL (${earlier}::uuid[])
    ORDER BY at, id
  `;
  const problem = async (change: Promise<unknown>) => {
    try {
      await change;
    } catch (error) {
      if (error instanceof FreeCopyError) return error.code;
      throw error;
    }
    return 'none';
  };

  describe('creator copies', () => {
    it('are given for all three games as soon as the account works, and not before', async () => {
      const signedIn = await creator({ channel: false, agreed: false });
      const proved = await creator({ agreed: false });
      const agreed = await creator({ channel: false });
      const working = await creator();
      const paused = await creator({ status: 'paused' });
      const suspended = await creator({ status: 'suspended' });
      expect(await syncFreeCopies(sql, NOW)).toEqual({
        playtestsEnded: [],
        ended: { creator: 0, playtest: 0 },
        given: { creator: 6, playtest: 0 },
      });
      for (const { userId } of [working, paused]) expect(await copies(userId)).toEqual(ALL);
      for (const { userId } of [signedIn, proved, agreed, suspended]) {
        expect(await copies(userId)).toEqual([]);
      }

      // The last step of a sign-up gives them without waiting for anyone, and to nobody else.
      await agree(proved.userId);
      await addChannel(agreed.creatorId);
      expect(await giveFreeCopies(sql, NOW, proved.userId)).toEqual({ creator: 3, playtest: 0 });
      expect(await copies(proved.userId)).toEqual(ALL);
      expect(await copies(agreed.userId)).toEqual([]);
      expect(await giveFreeCopies(sql, NOW, proved.userId)).toEqual({ creator: 0, playtest: 0 });
    });

    it('wait for the full tier, or anybody with a new Twitch account would have the games', async () => {
      expect(CREATOR_COPIES_FOR).toBe('full_tier');
      const limited = await creator({ tier: 'limited' });
      expect(await giveFreeCopies(sql, NOW, limited.userId)).toEqual({ creator: 0, playtest: 0 });
      // They come with the tier, and stay if it falls again.
      await set(limited.creatorId, { tier: 'full' });
      expect((await syncFreeCopies(sql, NOW)).given.creator).toBe(3);
      await set(limited.creatorId, { tier: 'limited' });
      expect((await syncFreeCopies(sql, days(1))).ended.creator).toBe(0);
      expect(await copies(limited.userId)).toEqual(ALL);
      // The other answer to the owners' question.
      const another = await creator({ tier: 'limited' });
      expect((await giveFreeCopies(sql, NOW, another.userId, 'every_creator')).creator).toBe(3);
    });

    it('are one each, however many give them at once', async () => {
      const people = [await creator(), await creator(), await creator()];
      const runs = await atOnce(db.sql, (tx) => tx`SELECT FROM creators FOR UPDATE`, [
        () => giveFreeCopies(sql, NOW),
        () => giveFreeCopies(other, NOW),
        () => giveFreeCopies(sql, NOW, people[2]?.userId),
      ]);
      expect(runs.reduce((sum, given) => sum + given.creator, 0)).toBe(9);
      for (const { userId } of people) expect(await copies(userId)).toEqual(ALL);
      await expect(
        db.sql`
          INSERT INTO entitlements (user_id, game_id, kind)
          SELECT ${people[0]?.userId ?? ''}, id, 'creator' FROM games WHERE slug = 'horror'
        `,
      ).rejects.toThrow(/entitlements_one_live_free_copy/);
    });

    it('end when the account closes, and stay as they are while it is suspended', async () => {
      const leaving = await creator();
      const suspended = await creator();
      await syncFreeCopies(sql, NOW);
      await set(leaving.creatorId, { status: 'closed' });
      await set(suspended.creatorId, { status: 'suspended' });
      expect((await syncFreeCopies(sql, days(1))).ended).toEqual({ creator: 3, playtest: 0 });
      expect(await copies(leaving.userId)).toEqual([]);
      expect(await copies(suspended.userId)).toEqual(ALL);
      const [row] = await db.sql`
        SELECT DISTINCT status, revoked_at FROM entitlements WHERE user_id = ${leaving.userId}
      `;
      expect(row).toEqual({ status: 'revoked', revoked_at: days(1) });
    });

    it('do not come back by themselves once one was taken away', async () => {
      const { userId } = await creator();
      await syncFreeCopies(sql, NOW);
      await db.sql`
        UPDATE entitlements SET status = 'revoked', revoked_at = now()
        WHERE user_id = ${userId} AND game_id = (SELECT id FROM games WHERE slug = 'szr')
      `;
      expect((await syncFreeCopies(sql, NOW)).given.creator).toBe(0);
      expect(await copies(userId)).toEqual(['creator cozy', 'creator horror']);
    });

    it('take no longer to look for with many creators (a plan, not a time)', async () => {
      // With an OR over the two accounts of somebody who came back, every creator was compared with
      // every copy: four minutes at 20,000, which is all the time the job has.
      await db.sql`
        WITH people AS (
          INSERT INTO users (email, email_normalized)
          SELECT 'many' || n || '@creator.test', 'many' || n || '@creator.test'
          FROM generate_series(1, 3000) AS n RETURNING id),
        made AS (
          INSERT INTO creators (user_id, handle, tier)
          SELECT id, 'many_' || row_number() OVER (), 'full' FROM people RETURNING id, user_id),
        channel AS (
          INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
          SELECT id, 'twitch', id::text, 'oauth' FROM made),
        agreed AS (
          INSERT INTO terms_acceptances (user_id, document, version)
          SELECT user_id, 'creator', '1.0.0' FROM made)
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT made.user_id, g.id, 'creator' FROM made CROSS JOIN games g
      `;
      await db.sql`ANALYZE`;
      const began = performance.now();
      expect((await giveFreeCopies(sql, NOW)).creator).toBe(0);
      expect(performance.now() - began).toBeLessThan(3000);
    });

    it('come back with an account that was left, but not one that a founder stopped (30.7)', async () => {
      const { userId, creatorId } = await creator();
      await syncFreeCopies(sql, NOW);
      const stop = (slug: string, change: { status: string; stopped: string }) => db.sql`
        UPDATE entitlements SET ${db.sql(change)},
          revoked_at = CASE ${change.status} WHEN 'revoked' THEN ${NOW}::timestamptz END
        WHERE user_id = ${userId} AND game_id = (SELECT id FROM games WHERE slug = ${slug})
      `;
      await stop('horror', { status: 'suspended', stopped: 'paused' });
      await stop('cozy', { status: 'revoked', stopped: 'ended' });
      await set(creatorId, { status: 'closed' });
      expect((await syncFreeCopies(sql, days(1))).ended.creator).toBe(2);
      const back = await leftAndCameBack(
        db.sql,
        { creatorId, userId },
        { left: NOW, back: days(2) },
      );
      expect(await giveFreeCopies(sql, days(2), back)).toEqual({ creator: 1, playtest: 0 });
      expect(await copies(back)).toEqual(['creator szr']);
    });

    it('come for a new game too, but not for one that is retired', async () => {
      const { userId } = await creator();
      await syncFreeCopies(sql, NOW);
      const added = await db.sql<{ id: string }[]>`
        INSERT INTO games (slug, title, status, list_price_cents, refund_window_days,
                           refund_max_play_minutes, publisher_id)
        SELECT t.slug, t.slug, t.status, 999, 14, 120, g.publisher_id
        FROM games g, (VALUES ('fourth', 'announced'), ('gone', 'retired')) AS t (slug, status)
        WHERE g.slug = 'horror'
        RETURNING id
      `;
      expect((await syncFreeCopies(sql, NOW)).given.creator).toBe(1);
      expect(await copies(userId)).toEqual([...ALL, 'creator fourth'].sort());
      const ids = added.map(({ id }) => id);
      await db.sql`DELETE FROM entitlements WHERE game_id = ANY (${ids}::uuid[])`;
      await db.sql`DELETE FROM games WHERE id = ANY (${ids}::uuid[])`;
    });
  });

  describe('playtest copies', () => {
    const open = (endsAt = days(21), now = NOW, game = 'horror') =>
      openPlaytest(sql, { game, endsAt }, by('The build is ready', now));

    it('go only to full-tier creators with a verified channel (M3a exit)', async () => {
      const full = await creator();
      const paused = await creator({ status: 'paused' });
      const others = [
        await creator({ tier: 'limited' }),
        await creator({ channel: false }),
        await creator({ agreed: false }),
        await creator({ status: 'suspended' }),
      ];
      expect(await countPlaytesters(sql)).toBe(2);
      expect(await open()).toEqual({ given: 2 });
      await syncFreeCopies(sql, NOW);
      for (const { userId } of [full, paused]) {
        expect(await copies(userId, 'playtest')).toEqual(['playtest horror']);
      }
      for (const { userId } of others) expect(await copies(userId, 'playtest')).toEqual([]);
      expect(await audits('game:horror')).toMatchObject([
        {
          actor: `founder:${ada}`,
          action: 'game.open_playtest',
          before: { status: 'announced', playtestEndsAt: null },
          after: { status: 'playtest', playtestEndsAt: days(21).toISOString() },
          reason: 'The build is ready',
          at: NOW,
        },
      ]);
    });

    it('come back with an account that was left, but not one that a founder stopped (30.7)', async () => {
      const [stopped, left] = [await creator(), await creator()];
      await openPlaytest(sql, { game: 'horror', endsAt: days(20) }, by());
      await db.sql`
        UPDATE entitlements SET status = 'suspended', stopped = 'paused'
        WHERE user_id = ${stopped.userId} AND kind = 'playtest'
      `;
      for (const { creatorId } of [stopped, left]) await set(creatorId, { status: 'closed' });
      await syncFreeCopies(sql, days(1));
      const when = { left: NOW, back: days(2) };
      const [one, other] = [
        await leftAndCameBack(db.sql, stopped, when),
        await leftAndCameBack(db.sql, left, when),
      ];
      await giveFreeCopies(sql, days(2));
      expect(await copies(one, 'playtest')).toEqual([]);
      expect(await copies(other, 'playtest')).toEqual(['playtest horror']);
    });

    it('are refused by the table to anyone else, whatever asks for them', async () => {
      await open();
      const insert = (userId: string, status = 'active') => sql`
        INSERT INTO entitlements (user_id, game_id, kind, status, revoked_at)
        SELECT ${userId}, id, 'playtest', ${status}, ${status === 'revoked' ? NOW : null}
        FROM games WHERE slug = 'horror' RETURNING id
      `;
      const refused = /a playtest copy is for a full-tier creator with a verified channel/;
      const limited = await creator({ tier: 'limited' });
      for (const { userId } of [
        limited,
        await creator({ channel: false }),
        await creator({ status: 'suspended' }),
        await creator({ status: 'closed' }),
        { userId: ada },
      ]) {
        await expect(insert(userId)).rejects.toThrow(refused);
      }
      const [ended] = await insert(limited.userId, 'revoked');
      await expect(
        sql`UPDATE entitlements SET status = 'active', revoked_at = NULL WHERE id = ${ended?.id}`,
      ).rejects.toThrow(refused);
      expect(await insert((await creator()).userId)).toHaveLength(1);
    });

    it('follow the tier while the playtest runs, up and down', async () => {
      const rising = await creator({ tier: 'limited' });
      const falling = await creator();
      const suspended = await creator();
      await open();
      await set(rising.creatorId, { tier: 'full' });
      await set(falling.creatorId, { tier: 'limited' });
      await set(suspended.creatorId, { status: 'suspended' });
      expect(await syncFreeCopies(sql, days(1))).toMatchObject({
        given: { playtest: 1 },
        ended: { playtest: 2, creator: 0 },
      });
      expect(await copies(rising.userId, 'playtest')).toEqual(['playtest horror']);
      for (const { userId } of [falling, suspended]) {
        expect(await copies(userId, 'playtest')).toEqual([]);
      }
      // Back at full tier, they get another one.
      await set(falling.creatorId, { tier: 'full' });
      expect((await syncFreeCopies(sql, days(2))).given.playtest).toBe(1);
    });

    it('are not given to someone who loses the tier at that moment', async () => {
      const { userId, creatorId } = await creator();
      await openPlaytest(sql, { game: 'cozy', endsAt: days(21) }, by());
      await db.sql`UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE user_id = ${userId}`;
      const [given] = await atOnce(
        db.sql,
        (tx) => tx`UPDATE creators SET tier = 'limited' WHERE id = ${creatorId}`,
        [() => giveFreeCopies(sql, NOW)],
      );
      expect(given?.playtest).toBe(0);
      expect(await copies(userId, 'playtest')).toEqual([]);
    });

    it('end by themselves on the day that creators were told', async () => {
      const { userId } = await creator();
      await open(days(21));
      expect((await syncFreeCopies(sql, days(20.9))).playtestsEnded).toEqual([]);
      expect(await copies(userId, 'playtest')).toEqual(['playtest horror']);
      expect(await syncFreeCopies(sql, days(21))).toMatchObject({
        playtestsEnded: ['horror'],
        ended: { playtest: 1, creator: 0 },
      });
      expect(await copies(userId)).toEqual(ALL);
      const [horror] = await listGameCopies(sql);
      expect(horror).toMatchObject({ status: 'announced', playtestEndsAt: days(21), playtest: 0 });
      expect((await audits('game:horror')).slice(1)).toEqual([
        {
          actor: 'system:free-copies',
          action: 'game.end_playtest',
          before: { status: 'playtest', playtestEndsAt: days(21).toISOString() },
          after: { status: 'announced', playtestEndsAt: days(21).toISOString() },
          reason: null,
          at: days(21),
        },
      ]);
    });

    it('are not given once it is over, even before the job has seen that', async () => {
      await open(days(21));
      const { userId } = await creator();
      expect(await giveFreeCopies(sql, days(21), userId)).toEqual({ creator: 3, playtest: 0 });
      expect(await giveFreeCopies(sql, days(20), userId)).toEqual({ creator: 0, playtest: 1 });
    });

    it('end when a founder ends the playtest, and when the game goes on sale', async () => {
      const { userId } = await creator();
      await open();
      expect(await endPlaytest(sql, 'horror', by('It crashes', days(2)))).toEqual({ ended: 1 });
      expect(await copies(userId, 'playtest')).toEqual([]);
      expect((await audits('game:horror')).at(-1)).toMatchObject({
        actor: `founder:${ada}`,
        action: 'game.end_playtest',
        before: { status: 'playtest', playtestEndsAt: days(21).toISOString() },
        after: { status: 'announced', playtestEndsAt: days(2).toISOString() },
        reason: 'It crashes',
      });
      expect(await problem(endPlaytest(sql, 'horror', by()))).toBe('not_running');

      await open(days(30), days(3));
      await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
      expect((await syncFreeCopies(sql, days(4))).ended.playtest).toBe(1);
      expect(await problem(open(days(40)))).toBe('after_launch');
    });

    it('need an end that makes sense, which a founder can move', async () => {
      const { userId } = await creator();
      expect(await problem(open(NOW))).toBe('in_past');
      expect(await problem(open(days(PLAYTEST_MAX_DAYS + 0.01)))).toBe('too_far');
      expect(await problem(open(days(21), NOW, 'chess'))).toBe('unknown_game');
      expect(await problem(endPlaytest(sql, 'chess', by()))).toBe('unknown_game');
      await open();
      expect(await problem(open())).toBe('unchanged');
      expect(await open(days(28), days(1))).toEqual({ given: 0 });
      expect(await copies(userId, 'playtest')).toEqual(['playtest horror']);
      expect(await audits('game:horror')).toMatchObject([
        { after: { playtestEndsAt: days(21).toISOString() } },
        {
          action: 'game.open_playtest',
          before: { status: 'playtest', playtestEndsAt: days(21).toISOString() },
          after: { status: 'playtest', playtestEndsAt: days(28).toISOString() },
        },
      ]);
      // A playtest without an end is not one, whoever writes it.
      await expect(
        sql`UPDATE games SET playtest_ends_at = NULL WHERE slug = 'horror'`,
      ).rejects.toThrow(/games_playtest_ends/);
    });
  });

  describe('review copies', () => {
    it('go to whoever has the address, and make an account when nobody has', async () => {
      const given = await giveReviewCopy(sql, { email: ' Press@News.test ', game: 'cozy' }, by());
      expect(given).toEqual({ id: given.id, email: 'press@news.test', newAccount: true });
      const [account] = await db.sql<{ id: string }[]>`
        SELECT id FROM users WHERE email = 'press@news.test'
      `;
      expect(await copies(account?.id ?? '')).toEqual(['review cozy']);
      expect(await audits(`entitlement:${given.id}`)).toEqual([
        {
          actor: `founder:${ada}`,
          action: 'review_copy.give',
          before: null,
          after: { kind: 'review', game: 'cozy', userId: account?.id, newAccount: true },
          reason: 'Launch week',
          at: NOW,
        },
      ]);

      // The same mailbox, written another way, is the same person.
      const more = { email: 'press+games@news.test', game: 'horror' };
      const second = await giveReviewCopy(sql, more, by());
      expect(second).toMatchObject({ email: 'press@news.test', newAccount: false });
      // The job leaves them alone.
      expect((await syncFreeCopies(sql, days(400))).ended).toEqual({ creator: 0, playtest: 0 });
      expect(await copies(account?.id ?? '')).toEqual(['review cozy', 'review horror']);
    });

    it('are one per game, however many founders press at once', async () => {
      const to = { email: 'twice@news.test', game: 'szr' };
      const answers = await Promise.allSettled(
        [sql, other, sql].map((from) => giveReviewCopy(from, to, by())),
      );
      const kept = answers.filter(({ status }) => status === 'fulfilled');
      expect(kept).toHaveLength(1);
      expect(await problem(giveReviewCopy(sql, to, by()))).toBe('has_one');
      const rows = await db.sql`SELECT 1 FROM users WHERE email = 'twice@news.test'`;
      expect(rows).toHaveLength(1);
    });

    it('are refused without a real address or game, and then nothing is kept', async () => {
      for (const email of ['', 'press', 'press@news', 'a b@news.test']) {
        expect(await problem(giveReviewCopy(sql, { email, game: 'cozy' }, by()))).toBe('email');
      }
      const lost = { email: 'nobody@news.test', game: 'chess' };
      expect(await problem(giveReviewCopy(sql, lost, by()))).toBe('unknown_game');
      expect(await db.sql`SELECT 1 FROM users WHERE email = 'nobody@news.test'`).toHaveLength(0);
    });

    it('can be taken back while nobody has used them', async () => {
      const wrong = { email: 'typo@news.test', game: 'cozy' };
      const { id } = await giveReviewCopy(sql, wrong, by());
      await takeBackReviewCopy(sql, id, by('Mistyped', days(1)));
      expect(await listReviewCopies(sql, 1)).toEqual([
        {
          id,
          email: 'typo@news.test',
          game: 'Cozy platformer',
          givenAt: NOW,
          givenBy: 'ada@owner.test',
          reason: 'Launch week',
          endedAt: days(1),
          used: false,
          devices: 0,
        },
      ]);
      expect((await audits(`entitlement:${id}`)).at(-1)).toMatchObject({
        actor: `founder:${ada}`,
        action: 'review_copy.take_back',
        before: { status: 'active' },
        after: { status: 'revoked' },
        reason: 'Mistyped',
      });
      expect(await problem(takeBackReviewCopy(sql, id, by()))).toBe('ended');
      expect(await problem(takeBackReviewCopy(sql, randomUUID(), by()))).toBe('unknown_copy');
      expect(await problem(takeBackReviewCopy(sql, 'x', by()))).toBe('unknown_copy');
      // A creator's own copy is not a founder's to take back here.
      const { userId } = await creator();
      await giveFreeCopies(sql, NOW, userId);
      const [own] = await db.sql<{ id: string }[]>`
        SELECT id FROM entitlements WHERE user_id = ${userId} LIMIT 1
      `;
      expect(await problem(takeBackReviewCopy(sql, own?.id ?? '', by()))).toBe('unknown_copy');
      // Given again, once the mistake is mended.
      expect(await giveReviewCopy(sql, wrong, by())).toMatchObject({ newAccount: false });
    });

    /** A game that waits for someone to approve it. */
    async function waiting(game: string) {
      const codes = await sql.begin((tx) =>
        startActivation(tx, {
          game,
          installId: randomUUID(),
          platform: 'windows',
          deviceName: 'PC',
        }),
      );
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM device_codes WHERE user_code = ${codes?.userCode ?? ''}
      `;
      return row?.id ?? '';
    }
    const holder = async (id: string) => {
      const [row] = await db.sql<{ user_id: string }[]>`
        SELECT user_id FROM entitlements WHERE id = ${id}
      `;
      return row?.user_id ?? '';
    };

    it('stay once someone has used them, even from a device that is gone', async () => {
      const { id } = await giveReviewCopy(sql, { email: 'critic@news.test', game: 'szr' }, by());
      const userId = await holder(id);
      const activationId = await waiting('szr');
      expect(await approveActivation(sql, { activationId, userId })).toEqual({
        status: 'approved',
      });
      expect(await problem(takeBackReviewCopy(sql, id, by()))).toBe('in_use');
      expect((await listReviewCopies(sql, 1))[0]).toMatchObject({ used: true, devices: 1 });
      await db.sql`UPDATE devices SET removed_at = now() WHERE entitlement_id = ${id}`;
      expect((await listReviewCopies(sql, 1))[0]).toMatchObject({ used: true, devices: 0 });

      // The device plays under another copy now; what it did under this one still counts.
      await db.sql`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
        SELECT ${randomUUID()}, 'licence-1', ${id}, install_id, now(), now() + interval '30 days'
        FROM devices WHERE entitlement_id = ${id}
      `;
      await db.sql`DELETE FROM devices WHERE entitlement_id = ${id}`;
      expect(await problem(takeBackReviewCopy(sql, id, by()))).toBe('in_use');
      expect((await listReviewCopies(sql, 1))[0]).toMatchObject({ used: true, devices: 0 });
    });

    it('are either used or taken back when both happen at once', async () => {
      const { id } = await giveReviewCopy(sql, { email: 'race@news.test', game: 'szr' }, by());
      const userId = await holder(id);
      const activationId = await waiting('szr');
      const [approval, taken] = await atOnce(
        db.sql,
        (tx) => tx`SELECT FROM entitlements WHERE id = ${id} FOR UPDATE`,
        [
          () => approveActivation(sql, { activationId, userId }).then(({ status }) => status),
          () => problem(takeBackReviewCopy(other, id, by())),
        ],
      );
      expect([
        ['approved', 'in_use'],
        ['no_licence', 'none'],
      ]).toContainEqual([approval, taken]);
    });
  });

  it('counts what each game has', async () => {
    await creator();
    await creator({ tier: 'limited' });
    await openPlaytest(sql, { game: 'cozy', endsAt: days(14) }, by());
    await syncFreeCopies(sql, NOW);
    const review = (await listReviewCopies(sql)).filter(
      ({ game, endedAt }) => game === 'Cozy platformer' && !endedAt,
    ).length;
    expect(await listGameCopies(sql)).toMatchObject([
      { slug: 'horror', status: 'announced', playtestEndsAt: null, creator: 2, playtest: 0 },
      {
        slug: 'cozy',
        status: 'playtest',
        playtestEndsAt: days(14),
        creator: 2,
        playtest: 1,
        review,
      },
      { slug: 'szr', creator: 2, playtest: 0 },
    ]);
  });
});
