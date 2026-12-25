import { randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import {
  endPlaytest,
  FreeCopyError,
  listGameCopies,
  openPlaytest,
  syncFreeCopies,
  tellOfPlaytest,
} from './free-copies';
import { cancelMessage, queueMessage } from './messages';
import {
  countDuePlaytestMails,
  duePlaytestMails,
  notePlaytestMail,
  playtestForLeads,
  playtestGameOf,
  playtestMail,
  playtestReach,
  type DuePlaytestMail,
  type PlaytestNews,
} from './playtest-mail';
import { blockAddress } from './provider-events';
import type { MessageCancelReason } from './schema/messages';
import { e3Outlook } from './sequence';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-04-01T09:00:00Z');
const days = (count: number) => new Date(NOW.getTime() + count * 86_400_000);
const LIMITS = { now: NOW, maxAttempts: 3 };

/** Telling people of a playtest (plan 11.2 E3, T36; Game Licence 10.6), as the app's role. */
describe('telling people of a playtest', () => {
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
  beforeEach(async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    await db.sql`
      UPDATE games SET status = 'announced', playtest_ends_at = NULL, playtest_told_at = NULL
    `;
    await db.sql`DELETE FROM releases`;
    await syncFreeCopies(sql, NOW);
  });

  const by = (now = NOW) => ({ founderId: ada, reason: 'The build is ready', now });
  const open = (endsAt: Date, now = NOW, game = 'horror') =>
    openPlaytest(sql, { game, endsAt }, by(now));

  let people = 0;
  /** A creator who gets playtest builds, unless their tier says otherwise. */
  async function creator(tier: 'full' | 'limited' = 'full') {
    people += 1;
    const { userId, creatorId } = await seedCreator(db.sql, `tell_${people}`);
    await db.sql`UPDATE creators SET tier = ${tier} WHERE id = ${creatorId}`;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${creatorId}, 'twitch', ${creatorId}, 'oauth')
    `;
    return { userId, creatorId };
  }

  let sequence = 0;
  /** A build that the players of a channel have. */
  async function build(channel = 'playtest', game = 'horror', expires = days(365)) {
    sequence += 1;
    await db.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id)
      SELECT id, 'windows', ${channel}, ${`0.${sequence}.0`}, ${sequence}, false,
             ${`0.${sequence}.0`}, 1000, ${'ab'.repeat(32)}, ${`builds/${sequence}.zip`},
             ${Buffer.from(JSON.stringify({ expires_at: expires.toISOString() }))},
             ${Buffer.from('s')}, 'release-test'
      FROM games WHERE slug = ${game}
    `;
    await db.sql`UPDATE releases SET hash_verified_at = ${NOW} WHERE hash_verified_at IS NULL`;
    await db.sql`UPDATE releases SET published_at = ${NOW} WHERE published_at IS NULL`;
  }
  const approve = (step: string) => db.sql`
    UPDATE message_variants SET status = 'approved', signature = 'Ada', approved_by = ${ada},
                                approved_at = ${NOW}
    WHERE step = ${step} AND status = 'draft'
  `;
  /** Marks a playtest as told of, without what that asks for. */
  const told = (at = NOW, game = 'horror') =>
    db.sql`UPDATE games SET playtest_told_at = ${at} WHERE slug = ${game}`;

  const due = (news: PlaytestNews, now = NOW) =>
    sql.begin((tx) => duePlaytestMails(tx, news, { ...LIMITS, now, limit: 100 }));
  /** Whose turn it is, for each kind of news. */
  const turns = async (now = NOW) => ({
    invite: (await due('invite', now)).map(({ creatorId }) => creatorId),
    moved: (await due('moved', now)).map(({ creatorId }) => creatorId),
    over: (await due('over', now)).map(({ creatorId }) => creatorId),
  });
  const NOBODY = { invite: [], moved: [], over: [] };

  /** Queues what is due as the worker does. */
  const queued = (mail: DuePlaytestMail, news: PlaytestNews = 'invite', now = NOW) =>
    sql.begin(async (tx) => {
      const { id: messageId } = await queueMessage(
        tx,
        { send: async () => null },
        {
          kind: 'playtest_invite',
          recipient: mail.email,
          templateId: `playtest.${news}`,
          idempotencyKey: `playtest:${mail.copyId}:${mail.before + 1}`,
          creatorId: mail.creatorId,
          requestId: 'test',
          now,
        },
      );
      await notePlaytestMail(tx, { messageId, ...mail });
      return messageId;
    });
  const send = (messageId: string, at = NOW) =>
    db.sql`UPDATE messages SET sent_at = ${at} WHERE id = ${messageId}`;
  /** Queues what is due to a creator, and has it sent or cancelled. */
  const goes = async (news: PlaytestNews, outcome: 'sent' | MessageCancelReason, now = NOW) => {
    const [mail] = await due(news, now);
    if (!mail) throw new Error(`no ${news} is due`);
    const id = await queued(mail, news, now);
    if (outcome === 'sent') await send(id, now);
    else await sql.begin((tx) => cancelMessage(tx, id, outcome, now));
    return id;
  };

  describe('starts when a founder says so', () => {
    const problem = async (change: Promise<unknown>) => {
      try {
        await change;
      } catch (error) {
        if (error instanceof FreeCopyError) return error.code;
        throw error;
      }
      return 'none';
    };
    const tell = (game = 'horror', now = NOW) => problem(tellOfPlaytest(sql, game, by(now)));

    it('once there is a playtest, a build and approved words, and once only', async () => {
      expect(await tell('chess')).toBe('unknown_game');
      expect(await tell()).toBe('not_running');
      await open(days(21));
      expect(await tell('horror', days(21))).toBe('not_running');
      expect(await tell()).toBe('no_build');
      // A build for everybody is none for a playtest, and neither is another game's, nor one whose
      // manifest has expired: the game would refuse it.
      await build('stable');
      await build('playtest', 'cozy');
      await build('playtest', 'horror', NOW);
      expect(await tell()).toBe('no_build');
      await build();
      expect(await tell()).toBe('no_wording');
      await approve('playtest_invite');
      const before = (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log`)[0]
        ?.n;
      expect(await tell()).toBe('none');
      expect(await tell('horror', days(1))).toBe('told');
      const audits = await db.sql`SELECT * FROM audit_log ORDER BY at, id OFFSET ${before ?? 0}`;
      expect(audits).toMatchObject([
        {
          ...{ actor: `founder:${ada}`, action: 'game.tell_playtest', entity: 'game:horror' },
          ...{ reason: 'The build is ready', before: { toldAt: null } },
          after: { toldAt: NOW.toISOString(), playtestEndsAt: days(21).toISOString() },
        },
      ]);
    });

    it('and holds when its end moves, but not for the next playtest', async () => {
      const toldAt = async () =>
        (await listGameCopies(sql)).find(({ slug }) => slug === 'horror')?.playtestToldAt;
      await open(days(21));
      expect(await toldAt()).toBeNull();
      await told();
      await open(days(28));
      expect(await toldAt()).toEqual(NOW);
      await endPlaytest(sql, 'horror', by(days(2)));
      expect(await toldAt()).toEqual(NOW);
      await open(days(30), days(3));
      expect(await toldAt()).toBeNull();
    });
  });

  describe('tells creators who have a copy', () => {
    it('of the playtest once, whoever gets their copy later too, and nobody else', async () => {
      const [first, second, limited] = [await creator(), await creator(), await creator('limited')];
      await open(days(21));
      expect(await turns()).toEqual(NOBODY);
      await told();
      expect(await turns()).toEqual({
        ...NOBODY,
        invite: expect.arrayContaining([first.creatorId, second.creatorId]) as string[],
      });
      const mails = await due('invite');
      expect(mails).toHaveLength(2);
      expect(mails[0]).toMatchObject({ endsAt: days(21), before: 0 });
      expect(await countDuePlaytestMails(sql, 'invite', LIMITS)).toBe(2);
      // One on its way is one, sent or not.
      await queued(mails[0] as DuePlaytestMail);
      expect(await due('invite')).toEqual([mails[1]]);
      await send(await queued(mails[1] as DuePlaytestMail));
      expect(await turns()).toEqual(NOBODY);

      await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${limited.creatorId}`;
      await syncFreeCopies(sql, NOW);
      expect(await turns()).toEqual({ ...NOBODY, invite: [limited.creatorId] });
      // An account that is suspended, or a copy that ended, hears nothing.
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${limited.creatorId}`;
      expect(await turns()).toEqual(NOBODY);
      // Nor anybody once the playtest has run out, or the game is out.
      await db.sql`UPDATE creators SET status = 'active' WHERE id = ${limited.creatorId}`;
      expect(await turns(days(21))).toEqual(NOBODY);
      await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
      expect(await turns()).toEqual(NOBODY);
      expect(await playtestForLeads(sql, { now: NOW, daysLeft: 3 })).toBeNull();
      await db.sql`UPDATE games SET status = 'playtest' WHERE slug = 'horror'`;
      await db.sql`UPDATE creators SET tier = 'limited' WHERE id = ${limited.creatorId}`;
      await syncFreeCopies(sql, NOW);
      expect(await turns()).toEqual(NOBODY);
    });

    it('of a new end when it moves, against the one they heard last', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      const invitation = await goes('invite', 'sent');
      await open(days(28));
      const [move] = await due('moved');
      expect(move).toMatchObject({ creatorId, endsAt: days(28), before: 1 });
      expect(await turns()).toEqual({ ...NOBODY, moved: [creatorId] });
      // Moved back before anybody heard: there is nothing to say.
      await open(days(21));
      expect(await turns()).toEqual(NOBODY);
      await open(days(28));
      const news = await goes('moved', 'sent');
      expect(await turns()).toEqual(NOBODY);
      expect(await playtestMail(sql, news, NOW)).toMatchObject({ toldEnd: days(28) });
      // Back again: now that is news.
      await open(days(21));
      expect((await due('moved'))[0]).toMatchObject({ endsAt: days(21), before: 2 });
      expect(await playtestMail(sql, invitation, NOW)).toMatchObject({ endsAt: days(21) });
    });

    it('that it is over, when it ended before the day they were told', async () => {
      const [knows, left] = [await creator(), await creator()];
      await open(days(21));
      await told();
      for (const mail of await due('invite')) await send(await queued(mail));
      const late = await creator();
      await syncFreeCopies(sql, NOW);
      // One is no playtester any more, and one never heard of a day.
      await db.sql`UPDATE creators SET tier = 'limited' WHERE id = ${left.creatorId}`;
      await syncFreeCopies(sql, days(1));
      await endPlaytest(sql, 'horror', by(days(2)));
      expect(await turns(days(2))).toEqual({ ...NOBODY, over: [knows.creatorId] });
      expect((await due('over', days(2)))[0]).toMatchObject({ endsAt: days(2), before: 1 });
      // On the day they were told it is no news.
      expect(await turns(days(21))).toEqual(NOBODY);
      await goes('over', 'sent', days(2));
      expect(await turns(days(2))).toEqual(NOBODY);
      expect(late.creatorId).not.toBe(knows.creatorId);
    });

    it('nothing of the end when it came on the day they were told', async () => {
      await creator();
      await open(days(21));
      await told();
      await goes('invite', 'sent');
      expect((await syncFreeCopies(sql, days(21))).playtestsEnded).toEqual(['horror']);
      expect(await turns(days(21))).toEqual(NOBODY);
    });

    it('that it is over by itself, when the end came nearer and they had not heard yet', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      await goes('invite', 'sent');
      await open(days(1));
      expect((await syncFreeCopies(sql, days(1.1))).playtestsEnded).toEqual(['horror']);
      expect(await turns(days(1.1))).toEqual({ ...NOBODY, over: [creatorId] });
    });

    it('of the next playtest anew', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      await goes('invite', 'sent');
      await endPlaytest(sql, 'horror', by(days(2)));
      await open(days(30), days(3));
      expect(await turns(days(3))).toEqual(NOBODY);
      await told(days(3));
      expect(await turns(days(3))).toEqual({ ...NOBODY, invite: [creatorId] });
      expect((await due('invite', days(3)))[0]?.before).toBe(0);
    });
  });

  describe('goes by what became of an email', () => {
    it('that never went: it is tried again, three times when it was refused', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      await goes('invite', 'overtaken');
      expect(await turns()).toEqual({ ...NOBODY, invite: [creatorId] });
      for (const left of [2, 1, 0]) {
        await goes('invite', 'refused');
        expect((await due('invite')).length).toBe(left > 0 ? 1 : 0);
      }
      // A new end is new news.
      await open(days(28));
      expect(await turns()).toEqual({ ...NOBODY, invite: [creatorId] });
    });

    it('that nobody wanted: not again until there is something new to say', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      for (const reason of ['unsubscribed', 'opted_out', 'complaint'] as const) {
        await goes('invite', reason);
        expect(await turns()).toEqual(NOBODY);
        const { playtestEndsAt } = (await listGameCopies(sql))[0] ?? {};
        await open(new Date((playtestEndsAt ?? NOW).getTime() + 86_400_000));
        expect(await turns()).toEqual({ ...NOBODY, invite: [creatorId] });
      }
    });

    it('that bounced: once mail reaches them again, at a new address or at the same', async () => {
      const [moves, writes] = [await creator(), await creator()];
      const key = async ({ userId }: { userId: string }) => {
        const [user] = await db.sql<{ key: string }[]>`
          SELECT email_normalized AS key FROM users WHERE id = ${userId}
        `;
        return user?.key ?? '';
      };
      await open(days(21));
      await told();
      const mails = await due('invite');
      expect(mails).toHaveLength(2);
      for (const mail of mails) {
        const id = await queued(mail);
        await send(id);
        await db.sql`UPDATE messages SET provider_id = ${`re_${id}`} WHERE id = ${id}`;
        await db.sql`
          INSERT INTO email_harm (provider_id, reason, at) VALUES (${`re_${id}`}, 'bounce', ${NOW})
        `;
      }
      for (const who of [moves, writes]) {
        const block = { address: await key(who), reason: 'bounce', source: 'test' } as const;
        await sql.begin((tx) => blockAddress(tx, { ...block, now: NOW }));
      }
      // It went, and they have not heard. The next one finds the address blocked, and that is all.
      for (const mail of await due('invite')) {
        const id = await queued(mail);
        await sql.begin((tx) => cancelMessage(tx, id, 'bounce', NOW));
      }
      expect(await turns(days(1))).toEqual(NOBODY);
      expect(await playtestReach(sql, NOW)).toMatchObject([{ creators: 0 }]);

      await db.sql`
        UPDATE users SET email = 'new.kai@example.com', email_normalized = 'new.kai@example.com'
        WHERE id = ${moves.userId}
      `;
      expect(await turns(days(1))).toEqual({ ...NOBODY, invite: [moves.creatorId] });
      expect(await due('invite', days(1))).toMatchObject([{ email: 'new.kai@example.com' }]);
      await db.sql`DELETE FROM suppressions WHERE email_normalized = ${await key(writes)}`;
      expect((await turns(days(1))).invite).toHaveLength(2);
      await goes('invite', 'sent', days(1));
      await goes('invite', 'sent', days(1));
      expect(await turns(days(1))).toEqual(NOBODY);
    });

    it('that they had about a copy that a suspension ended: the next copy brings no second one', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      const first = await goes('invite', 'sent');
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
      expect((await syncFreeCopies(sql, days(1))).ended.playtest).toBe(1);
      await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
      expect((await syncFreeCopies(sql, days(2))).given.playtest).toBe(1);
      expect(await turns(days(2))).toEqual(NOBODY);
      // They hear of a new end against the one that they were told, and only once.
      await open(days(28), days(3));
      expect(await turns(days(3))).toEqual({ ...NOBODY, moved: [creatorId] });
      const moved = await goes('moved', 'sent', days(3));
      expect(moved).not.toBe(first);
      expect(await playtestMail(sql, moved, days(3))).toMatchObject({ state: 'runs' });
      expect(await turns(days(3))).toEqual(NOBODY);
    });

    it('that a pause held back: once the pause is over, if the playtest still runs', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      await db.sql`UPDATE creators SET paused_until = ${days(10)} WHERE id = ${creatorId}`;
      await goes('invite', 'paused');
      expect(await turns(days(9))).toEqual(NOBODY);
      expect(await turns(days(10))).toEqual({ ...NOBODY, invite: [creatorId] });
    });

    it('that may have arrived: it counts as one they got', async () => {
      const { creatorId } = await creator();
      await open(days(21));
      await told();
      await goes('invite', 'send_failed');
      expect(await turns()).toEqual(NOBODY);
      await open(days(28));
      expect(await turns()).toEqual({ ...NOBODY, moved: [creatorId] });
    });
  });

  it('gives two workers at once a creator each', async () => {
    await creator();
    await creator();
    await open(days(21));
    await told();
    const take = () => sql.begin((tx) => duePlaytestMails(tx, 'invite', { ...LIMITS, limit: 1 }));
    const [held, other] = await sql.begin(async (tx) => {
      const mine = await duePlaytestMails(tx, 'invite', { ...LIMITS, limit: 1 });
      return [mine, await take()];
    });
    expect([held?.length, other?.length]).toEqual([1, 1]);
    expect(held?.[0]?.creatorId).not.toBe(other?.[0]?.creatorId);
    // Two that saw the same creator make one email of it.
    const [mail] = await take();
    const ids = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${mail?.creatorId ?? ''} FOR UPDATE`,
      [() => queued(mail as DuePlaytestMail), () => queued(mail as DuePlaytestMail)],
    );
    expect(ids[0]).toBe(ids[1]);
    expect(await due('invite')).toHaveLength(1);
  });

  it('says what an email is about as it goes out, and when that is no longer so', async () => {
    const { creatorId } = await creator();
    await open(days(21));
    await told();
    const [mail] = await due('invite');
    const id = await queued(mail as DuePlaytestMail);
    const about = async (now = NOW) => playtestMail(sql, id, now);
    const title = (await listGameCopies(sql))[0]?.title;
    expect(await about()).toEqual({
      ...{ game: title, keyArt: null, endsAt: days(21), toldEnd: null, state: 'runs' },
    });
    await db.sql`
      INSERT INTO game_media (game_id, kind, file, alt)
      SELECT id, kind, 'games/horror/' || file, 'A hall with one lamp'
      FROM games, (VALUES ('capsule', 'capsule.jpg'), ('key_art', 'key-art.jpg'),
                          ('screenshot', 'one.jpg')) AS picture (kind, file)
      WHERE slug = 'horror'
    `;
    expect((await about())?.keyArt).toEqual({
      ...{ file: 'games/horror/key-art.jpg', alt: 'A hall with one lamp' },
    });
    expect((await about(days(21)))?.state).toBeNull();
    // The end moved, or the copy is gone.
    await open(days(28));
    expect((await about())?.state).toBeNull();
    await open(days(21));
    await db.sql`UPDATE creators SET tier = 'limited' WHERE id = ${creatorId}`;
    await syncFreeCopies(sql, NOW);
    expect((await about())?.state).toBeNull();
    expect(await playtestMail(sql, randomUUID(), NOW)).toBeNull();

    // Word that it is over holds until the next one opens.
    await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
    await syncFreeCopies(sql, NOW);
    await sql.begin((tx) => cancelMessage(tx, id, 'overtaken', NOW));
    await goes('invite', 'sent');
    await endPlaytest(sql, 'horror', by(days(2)));
    const [last] = await due('over', days(2));
    const over = await queued(last as DuePlaytestMail, 'over');
    const state = async () => (await playtestMail(sql, over, days(2)))?.state;
    expect(await state()).toBe('over');
    await open(days(30), days(2));
    expect(await state()).toBeNull();
  });

  it('gives E3 the playtest that was told first, unless that is nearly over', async () => {
    const about = async (daysLeft = 3) => {
      const news = await playtestForLeads(sql, { now: NOW, daysLeft });
      const [game] = news
        ? await db.sql<{ slug: string }[]>`SELECT slug FROM games WHERE id = ${news.gameId}`
        : [];
      return [game?.slug, news?.toldAt];
    };
    await open(days(21));
    await open(days(3), NOW, 'cozy');
    expect(await about()).toEqual([undefined, undefined]);
    await told(days(-1));
    await told(days(-2), 'cozy');
    expect(await about()).toEqual(['horror', days(-1)]);
    expect(await about(2)).toEqual(['cozy', days(-2)]);
  });

  it('says who of the leads would get E3 about it, or why nobody does', async () => {
    const outlook = (days_ = 21) => e3Outlook(sql, { endsAt: days(days_), now: NOW });
    await open(days(21));
    expect(await outlook()).toBe('no_wording');
    await approve('e3_playtest');
    expect(await outlook()).toBe(0);
    const email = `${randomUUID()}@lead.test`;
    await db.sql`
      WITH wave AS (INSERT INTO lead_waves (starts_at) VALUES (${days(-30)}) RETURNING id),
      lead AS (
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, wave_id, status)
        SELECT ${email}, ${email}, ${randomUUID()}, true, id, 'in_sequence' FROM wave RETURNING id
      )
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      SELECT ${email}, id, 'sequence', step, 'lead.e' || step, 'test:' || step || id, ${days(-20)}
      FROM lead, generate_series(1, 2) step
    `;
    expect(await outlook()).toBe(1);
    expect(await outlook(3)).toBe('ends_soon');
    await open(days(21), NOW, 'cozy');
    await told(NOW, 'cozy');
    expect(await outlook()).toBe('other_playtest');
  });

  it('counts who has heard, for the console', async () => {
    const [heard, waits] = [await creator(), await creator()];
    await open(days(21));
    expect(await playtestReach(sql, NOW)).toEqual([]);
    await told();
    expect(await playtestReach(sql, NOW)).toEqual([{ slug: 'horror', creators: 0, leads: 0 }]);
    const mails = await due('invite');
    const mine = mails.find(({ creatorId }) => creatorId === heard.creatorId) as DuePlaytestMail;
    await send(await queued(mine));
    // E3s about it: one that went, one that waits, and one about an earlier playtest of the game.
    const lead = async (sentAt: Date | null) => {
      const email = `${randomUUID()}@lead.test`;
      const [row] = await db.sql<{ id: string }[]>`
        WITH lead AS (
          INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
          VALUES (${email}, ${email}, ${randomUUID()}, true) RETURNING id
        )
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                              idempotency_key, sent_at)
        SELECT ${email}, id, 'sequence', 3, 'lead.e3', 'test:' || id, ${sentAt} FROM lead
        RETURNING id
      `;
      const messageId = row?.id ?? '';
      await sql.begin((tx) => notePlaytestMail(tx, { messageId, gameId: mine.gameId }));
      return messageId;
    };
    const [went] = [await lead(NOW), await lead(null), await lead(days(-60))];
    expect(await playtestReach(sql, NOW)).toEqual([{ slug: 'horror', creators: 1, leads: 1 }]);
    expect(await playtestGameOf(sql, went)).toBe((await listGameCopies(sql))[0]?.title);
    expect(await playtestGameOf(sql, randomUUID())).toBeNull();
    // Whoever heard of the old end has not heard of the new one.
    await open(days(28));
    expect(await playtestReach(sql, NOW)).toMatchObject([{ creators: 0 }]);
    expect(waits.creatorId).not.toBe(heard.creatorId);
  });

  it('keeps what an email said as it was, for as long as we keep the email', async () => {
    await creator();
    await open(days(21));
    await told();
    const id = await goes('invite', 'sent');
    await expect(sql`UPDATE playtest_mails SET ends_at = now()`).rejects.toThrow(/permission/);
    await expect(sql`DELETE FROM playtest_mails`).rejects.toThrow(/permission/);
    const left = () => db.sql`SELECT 1 FROM playtest_mails WHERE message_id = ${id}`;
    expect(await left()).toHaveLength(1);
    await db.sql`DELETE FROM messages WHERE id = ${id}`;
    expect(await left()).toHaveLength(0);
  });
});
