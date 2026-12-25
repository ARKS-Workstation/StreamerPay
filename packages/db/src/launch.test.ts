import { randomUUID } from 'node:crypto';

import { LAUNCH_NEWS_DAYS } from '@sp/config';
import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import { FreeCopyError, openPlaytest, syncFreeCopies, tellOfPlaytest } from './free-copies';
import {
  countDueLaunchMails,
  dueLaunchMails,
  gameLaunches,
  launchForLeads,
  LaunchError,
  launchGameOf,
  launchMail,
  launchMailsLeft,
  noteLaunchMail,
  putOnSale,
} from './launch';
import { cancelMessage, queueMessage } from './messages';
import { notifyListOpen } from './notify';
import type { MessageCancelReason } from './schema/messages';
import { e3LaunchOutlook, e3Outlook, newsForLeads } from './sequence';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-04-01T09:00:00Z');
const HOUR = 3_600_000;
const days = (count: number) => new Date(NOW.getTime() + count * 24 * HOUR);
const hours = (count: number) => new Date(NOW.getTime() + count * HOUR);
const LIMITS = { now: NOW, maxAttempts: 3 };

/** Putting a game on sale, and who hears of it (plan 9.5, 11.2 E3, 15 Launch gate), as the app's role. */
describe('a launch', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let ada = '';
  beforeAll(async () => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ada = (await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now: NOW })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());
  // A game goes on sale once, so each test begins with games that never were.
  beforeEach(async () => {
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE games SET status = 'announced', launched_at = NULL, launch_mail_hours = NULL,
          notify_closed_at = NULL, playtest_ends_at = NULL, playtest_told_at = NULL,
          platforms = '{windows}'
      `;
      await tx`DELETE FROM launch_mails`;
      await tx`DELETE FROM messages`;
      await tx`DELETE FROM notify_signups`;
      await tx`DELETE FROM releases`;
      await tx`UPDATE creators SET status = 'closed'`;
      await tx`UPDATE entitlements SET status = 'revoked', revoked_at = coalesce(revoked_at, now())`;
    });
  });

  const by = (now = NOW) => ({ founderId: ada, reason: 'It is ready', now });
  const PRICE = { horror: 2999n, cozy: 999n, szr: 1299n } as const;
  type Game = keyof typeof PRICE;
  let releases = 0;
  /** A build that everybody who has the game gets. */
  const build = async (game: Game = 'horror', platform = 'windows', expires = days(365)) => {
    releases += 1;
    await db.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id)
      SELECT id, ${platform}, 'stable', ${`1.${releases}.0`}, ${releases}, false,
             ${`1.${releases}.0`}, 1000, ${'ab'.repeat(32)}, ${`builds/${releases}.zip`},
             ${Buffer.from(JSON.stringify({ expires_at: expires.toISOString() }))},
             ${Buffer.from('s')}, 'release-test'
      FROM games WHERE slug = ${game}
    `;
    await db.sql`UPDATE releases SET hash_verified_at = ${NOW} WHERE hash_verified_at IS NULL`;
    await db.sql`UPDATE releases SET published_at = ${NOW} WHERE published_at IS NULL`;
  };
  const launch = async (game: Game = 'horror', { mailHours = 24, now = NOW } = {}) => {
    await build(game);
    return putOnSale(sql, { game, mailHours, priceCents: PRICE[game] }, by(now));
  };
  const refusal = async (game: string, priceCents = 2999n) => {
    const error = await putOnSale(sql, { game, mailHours: 24, priceCents }, by()).catch(
      (thrown: unknown) => thrown,
    );
    if (!(error instanceof LaunchError)) throw new Error('it was not refused', { cause: error });
    return error.code;
  };

  let people = 0;
  /** Somebody on a game's list. */
  const listed = async (
    more: {
      game?: Game;
      codeId?: string | null;
      confirmed?: Date | null;
      left?: Date | null;
      email?: string;
    } = {},
  ) => {
    people += 1;
    const { game = 'horror', codeId = null, confirmed = days(-10), left = null } = more;
    const email = more.email ?? `viewer${people}@example.test`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO notify_signups (game_id, email, email_normalized, creator_code_id,
        confirm_token_hash, confirmed_at, unsubscribed_at, consent_version)
      SELECT id, ${email}, ${email}, ${codeId}, ${randomUUID().replaceAll('-', '').repeat(2)},
             ${confirmed}, ${left}, 1
      FROM games WHERE slug = ${game} RETURNING id
    `;
    return { id: row?.id ?? '', email };
  };
  /** A streamer with a code. */
  const streamer = async () => {
    people += 1;
    const { creatorId, userId } = await seedCreator(db.sql, `launch_${people}`);
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${`LAUNCH${people}`}, ${creatorId}, true) RETURNING id
    `;
    return { creatorId, userId, codeId: code?.id ?? '', code: `LAUNCH${people}` };
  };
  const due = (more: Partial<Parameters<typeof dueLaunchMails>[1]> = {}) =>
    sql.begin((tx) => dueLaunchMails(tx, { ...LIMITS, limit: 500, ...more }));
  const dueEmails = async (now = NOW) => (await due({ now })).map(({ email }) => email);
  /** Queues the email to a sign-up as the worker does. */
  const queued = async (signup: { id: string; email: string }, now = NOW, before = 0) => {
    const { id } = await sql.begin((tx) =>
      queueMessage(
        tx,
        { send: async () => null },
        {
          ...{ kind: 'launch', recipient: signup.email, notifySignupId: signup.id },
          ...{ templateId: 'launch', idempotencyKey: `launch:${signup.id}:${before + 1}` },
          ...{ requestId: 'test', now },
        },
      ),
    );
    return id;
  };
  const ends = (messageId: string, how: 'sent' | MessageCancelReason, now = NOW) =>
    how === 'sent'
      ? db.sql`UPDATE messages SET sent_at = ${now} WHERE id = ${messageId}`
      : sql.begin((tx) => cancelMessage(tx, messageId, how, now));
  const owns = async (email: string, game: Game = 'horror') => {
    await db.sql`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      ) INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, g.id, 'review' FROM person, games g WHERE g.slug = ${game}
    `;
  };
  const approve = (step: string) => db.sql`
    UPDATE message_variants SET status = 'approved', signature = 'Ada', approved_by = ${ada},
                                approved_at = ${NOW}
    WHERE step = ${step} AND status = 'draft'
  `;

  describe('putting a game on sale', () => {
    it('opens its checkout and closes its list, once, with a reason in the audit log', async () => {
      await listed();
      await listed({ confirmed: null });
      expect(await launch('horror', { mailHours: 48 })).toEqual({ listed: 1 });
      const [game] = await db.sql`
        SELECT status, launched_at AS at, launch_mail_hours AS hours FROM games WHERE slug = 'horror'
      `;
      expect(game).toEqual({ status: 'on_sale', at: NOW, hours: 48 });
      expect(await notifyListOpen(sql, 'horror')).toBe(false);
      const [entry] = await db.sql`
        SELECT actor, before, after, reason FROM audit_log
        WHERE action = 'game.launch' AND entity = 'game:horror' ORDER BY id DESC LIMIT 1
      `;
      expect(entry).toEqual({
        ...{ actor: `founder:${ada}`, before: { status: 'announced' }, reason: 'It is ready' },
        after: {
          ...{ status: 'on_sale', price: '2999', listed: 1, mailHours: 48 },
          playtestCopiesEnded: 0,
        },
      });
      expect(await refusal('horror')).toBe('on_sale');
      // Nobody writes another launch over it, and nobody takes it back.
      await expect(
        sql`UPDATE games SET launched_at = ${days(1)} WHERE slug = 'horror'`,
      ).rejects.toThrow('a game goes on sale once');
      await expect(
        sql`UPDATE games SET status = 'announced' WHERE slug = 'horror'`,
      ).rejects.toThrow('games_launch');
    });

    it('waits for a build on every platform it runs on, whose manifest is still good', async () => {
      expect(await refusal('horror')).toBe('no_build');
      await build('horror', 'windows', days(-1));
      expect(await refusal('horror')).toBe('no_build');
      await build('horror');
      await db.sql`UPDATE games SET platforms = '{windows,mac}' WHERE slug = 'horror'`;
      expect(await refusal('horror')).toBe('no_build');
      const [horror] = await gameLaunches(sql, LIMITS);
      expect(horror).toMatchObject({ slug: 'horror', missingBuilds: ['mac'] });
      await build('horror', 'macos');
      expect((await gameLaunches(sql, LIMITS))[0]?.missingBuilds).toEqual([]);
      expect(await launch()).toEqual({ listed: 0 });
    });

    it('is refused for a game that is not there, has left, or costs something else by now', async () => {
      expect(await refusal('nothing')).toBe('unknown_game');
      await build('horror');
      expect(await refusal('horror', 1999n)).toBe('price_changed');
      await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
      expect(await refusal('horror')).toBe('retired');
    });

    it('ends its playtest and the copies for it, and no other one can begin', async () => {
      const one = await streamer();
      await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${one.creatorId}`;
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        VALUES (${one.creatorId}, 'twitch', ${one.creatorId}, 'oauth')
      `;
      await openPlaytest(sql, { game: 'horror', endsAt: days(20) }, by());
      await syncFreeCopies(sql, NOW);
      const copies = async () => {
        const rows = await db.sql<{ kind: string }[]>`
          SELECT e.kind FROM entitlements e JOIN games g ON g.id = e.game_id
          WHERE e.user_id = ${one.userId} AND g.slug = 'horror' AND e.status = 'active'
          ORDER BY e.kind
        `;
        return rows.map(({ kind }) => kind);
      };
      expect(await copies()).toEqual(['creator', 'playtest']);
      await launch();
      expect(await copies()).toEqual(['creator']);
      await expect(openPlaytest(sql, { game: 'horror', endsAt: days(30) }, by())).rejects.toThrow(
        FreeCopyError,
      );
    });

    it('is done once by two founders at the same moment', async () => {
      await build();
      const both = await atOnce(
        db.sql,
        (tx) => tx`SELECT FROM games WHERE slug = 'horror' FOR UPDATE`,
        [1, 2].map(
          () => () =>
            putOnSale(sql, { game: 'horror', mailHours: 24, priceCents: 2999n }, by()).then(
              () => 'on sale',
              (error: LaunchError) => error.code,
            ),
        ),
      );
      expect(both.sort()).toEqual(['on sale', 'on_sale']);
    });
  });

  describe('who hears of it', () => {
    it('is everybody on its list, once: not who left, never confirmed, or has the game', async () => {
      const [first, second] = [await listed({ confirmed: days(-20) }), await listed()];
      await listed({ confirmed: null });
      await listed({ left: days(-1) });
      await listed({ game: 'cozy' });
      const buyer = await listed();
      await owns(buyer.email);
      expect(await dueEmails()).toEqual([]);
      await launch();
      // Those who asked first hear first.
      expect(await dueEmails()).toEqual([first.email, second.email]);
      const messageId = await queued(first);
      expect(await dueEmails()).toEqual([second.email]);
      await ends(messageId, 'sent');
      expect(await dueEmails(days(5))).toEqual([second.email]);
    });

    it('has three tries at most when the email is refused, and another turn after coming back', async () => {
      const [refused, away] = [await listed(), await listed()];
      await launch();
      for (let before = 0; before < 3; before += 1) {
        expect((await due()).find(({ email }) => email === refused.email)?.before).toBe(before);
        await ends(await queued(refused, NOW, before), 'refused');
      }
      expect(await dueEmails()).toEqual([away.email]);
      // They left before it went, and turn our news on again.
      await ends(await queued(away), 'unsubscribed');
      expect(await dueEmails()).toEqual([away.email]);
      const ago = (count: number) => new Date(NOW.getTime() + LAUNCH_NEWS_DAYS * 24 * HOUR + count);
      expect(await dueEmails(ago(-1))).toEqual([away.email]);
      // A month after the launch it is no news any more.
      expect(await dueEmails(ago(0))).toEqual([]);
    });

    it('gets the code of the streamer who brought them, while a buyer can use it', async () => {
      const [maya, sam, kim] = [await streamer(), await streamer(), await streamer()];
      const from = (one: { codeId: string }) => listed({ codeId: one.codeId });
      const [viaMaya, viaSam, viaKim, alone] = [
        await from(maya),
        await from(sam),
        await from(kim),
        await listed(),
      ];
      // Maya goes by another code now, Sam is suspended, and Kim has not agreed again.
      await db.sql.begin(async (tx) => {
        await tx`UPDATE creator_codes SET is_primary = false WHERE id = ${maya.codeId}`;
        await tx`
          INSERT INTO creator_codes (code, creator_id, is_primary)
          VALUES ('MAYANEW', ${maya.creatorId}, true)
        `;
      });
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${sam.creatorId}`;
      await db.sql`DELETE FROM terms_acceptances WHERE user_id = ${kim.userId}`;
      await launch();
      const codes = async (input: { code?: boolean } = {}) =>
        Object.fromEntries((await due(input)).map(({ email, code }) => [email, code]));
      expect(await codes()).toEqual({
        ...{ [viaMaya.email]: 'MAYANEW', [viaSam.email]: null },
        ...{ [viaKim.email]: null, [alone.email]: null },
      });
      expect(await codes({ code: true })).toEqual({ [viaMaya.email]: 'MAYANEW' });
      expect(Object.keys(await codes({ code: false }))).toHaveLength(3);
      expect(await countDueLaunchMails(sql, LIMITS)).toEqual({ withCode: 1, withoutCode: 3 });
    });

    it('is told by one of two runs at the same moment, not by both', async () => {
      const [first, second] = [await listed({ confirmed: days(-20) }), await listed()];
      await launch();
      const found = (tx: postgres.TransactionSql, limit: number) =>
        dueLaunchMails(tx, { ...LIMITS, limit });
      // One run holds whom it found until it is done, and the other finds somebody else.
      await sql.begin(async (one) => {
        expect(await found(one, 1)).toMatchObject([{ email: first.email }]);
        await sql.begin(async (other) => {
          expect(await found(other, 2)).toMatchObject([{ email: second.email }]);
        });
      });
    });
  });

  describe('the pace', () => {
    /** So many people on a game's list, at once. */
    const crowd = (count: number, game: Game = 'horror') => db.sql`
      INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash, confirmed_at,
                                  consent_version)
      SELECT g.id, address, address, md5(address) || md5(address || g.slug), ${days(-3)}, 1
      FROM games g, generate_series(1, ${count}) i,
           LATERAL (SELECT 'crowd' || i || '@example.test') a (address)
      WHERE g.slug = ${game}
    `;

    it('spreads a list over the hours that the founder chose, a hundred an hour at least', async () => {
      await crowd(2400);
      expect(await launchMailsLeft(sql, NOW)).toBe(0);
      await launch('horror', { mailHours: 6 });
      expect(await launchMailsLeft(sql, NOW)).toBe(400);
      // Another launch on the same day has its own share.
      await crowd(30, 'cozy');
      await launch('cozy', { mailHours: 24 });
      expect(await launchMailsLeft(sql, NOW)).toBe(500);
    });

    it('counts what was queued within the hour, whatever became of it', async () => {
      await crowd(120);
      await launch();
      const [one, two] = await due({ limit: 2 });
      await ends(await queued({ id: one?.signupId ?? '', email: one?.email ?? '' }), 'sent');
      await queued({ id: two?.signupId ?? '', email: two?.email ?? '' }, hours(-1));
      expect(await launchMailsLeft(sql, NOW)).toBe(99);
      expect(await launchMailsLeft(sql, hours(1))).toBe(100);
    });
  });

  it('says what an email is about as it goes, and whether there is still something to say', async () => {
    const maya = await streamer();
    const viewer = await listed({ codeId: maya.codeId });
    await db.sql`
      INSERT INTO game_media (game_id, kind, file, alt)
      SELECT id, 'key_art', 'games/horror/key-art.jpg', 'A hall with one lamp' FROM games
      WHERE slug = 'horror' ON CONFLICT DO NOTHING
    `;
    await launch();
    const messageId = await queued(viewer);
    expect(await launchMail(sql, messageId)).toEqual({
      game: { slug: 'horror', title: 'Horror game' },
      keyArt: { file: 'games/horror/key-art.jpg', alt: 'A hall with one lamp' },
      ...{ code: maya.code, stands: true },
    });
    await owns(viewer.email);
    expect((await launchMail(sql, messageId))?.stands).toBe(false);
    expect(await launchMail(sql, randomUUID())).toBeNull();
  });

  describe('E3 to leads (11.2)', () => {
    it('is about the latest launch before any playtest', async () => {
      expect(await newsForLeads(sql, NOW)).toBeNull();
      await openPlaytest(sql, { game: 'szr', endsAt: days(20) }, by());
      await db.sql`UPDATE games SET playtest_told_at = ${NOW} WHERE slug = 'szr'`;
      expect(await newsForLeads(sql, NOW)).toMatchObject({ about: 'playtest' });
      await approve('e3_playtest');
      expect(await e3Outlook(sql, { endsAt: days(20), now: NOW })).toBe('other_playtest');

      await launch('cozy', { now: days(-2) });
      await launch('horror');
      const [horror] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      expect(await newsForLeads(sql, NOW)).toEqual({
        ...{ about: 'launch', gameId: horror?.id, toldAt: NOW },
      });
      // Whoever tells people of a playtest reads that leads hear of the launch.
      expect(await e3Outlook(sql, { endsAt: days(20), now: NOW })).toBe('launch');
      expect(await e3LaunchOutlook(sql, NOW)).toBe('no_wording');
      await approve('e3_launch');
      expect(await e3LaunchOutlook(sql, NOW)).toBe(0);
      // It stays worth an email for as long as the game is on sale.
      expect(await launchForLeads(sql, days(400))).toMatchObject({ gameId: horror?.id });
    });

    it('knows which game an email was about, for good', async () => {
      await launch();
      const [horror] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const viewer = await listed();
      const messageId = await queued(viewer);
      const gameId = horror?.id ?? '';
      expect(await launchGameOf(sql, messageId)).toBeNull();
      await sql.begin(async (tx) => {
        await noteLaunchMail(tx, { messageId, gameId });
        await noteLaunchMail(tx, { messageId, gameId });
      });
      expect(await launchGameOf(sql, messageId)).toBe('Horror game');
      await expect(sql`UPDATE launch_mails SET game_id = game_id`).rejects.toThrow('permission');
      await expect(sql`DELETE FROM launch_mails`).rejects.toThrow('permission');
    });
  });

  it('shows a founder what a game needs, and how far the news of it has come', async () => {
    const [one, two, left] = [await listed(), await listed(), await listed()];
    const checkout = (on: boolean) =>
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE runtime_switches SET is_on = ${on} WHERE name = 'checkout:horror'`;
      });
    await checkout(false);
    const horror = async (now = NOW) =>
      (await gameLaunches(sql, { ...LIMITS, now })).find(({ slug }) => slug === 'horror');
    try {
      expect(await horror()).toMatchObject({
        ...{ title: 'Horror game', status: 'announced', listPriceCents: 2999n, listed: 3 },
        ...{ missingBuilds: ['windows'], checkoutOn: false, launch: null },
      });
    } finally {
      await checkout(true);
    }
    await launch('horror', { mailHours: 72 });
    await ends(await queued(one), 'sent');
    await ends(await queued(two), 'refused');
    await db.sql`UPDATE notify_signups SET unsubscribed_at = ${NOW} WHERE id = ${left.id}`;
    expect(await horror()).toMatchObject({
      ...{ status: 'on_sale', missingBuilds: [], checkoutOn: true, listed: 2 },
      launch: { at: NOW, mailHours: 72, news: true, told: 1, waiting: 1, leads: 0 },
    });
    expect((await horror(days(LAUNCH_NEWS_DAYS)))?.launch).toMatchObject({
      news: false,
      waiting: 0,
    });
    // A game that has left the store is on no list of launches.
    await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
    expect(await horror()).toBeUndefined();
  });

  it('tells nobody of a playtest that a launch has ended', async () => {
    await openPlaytest(sql, { game: 'horror', endsAt: days(20) }, by());
    await launch();
    await expect(tellOfPlaytest(sql, 'horror', by())).rejects.toThrow(FreeCopyError);
  });
});
