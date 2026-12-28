import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedPlay, seedStreamer } from './fixtures';
import { placeHold } from './holds';
import type { MessageCancelReason } from './schema/messages';
import { seedBoost, seedPayout, seedSale, seedTakenBack } from './money-fixtures';
import {
  gameEarnings,
  nothingSold,
  NO_SALE_TEMPLATE_ID,
  ownContent,
  quietStreamers,
  STALL_TEMPLATE_ID,
  stalledSeries,
  unsoldStreamers,
} from './series';
import { useMigratedDatabase } from './test-helpers';

const DAY = 86_400_000;
const NOW = new Date('2027-05-01T16:17:00Z');
/** So many days before the look, over by a quarter past four like the look itself. */
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000);

/** What the two daily triggers go by (plan 11.4, T33, P24), as the application role. */
describe('what a streamer has had about our games', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    await db.sql`UPDATE games SET status = 'announced', last_chapter = NULL`;
    await onSale('horror', ago(200));
  });

  const onSale = (slug: string, since: Date) =>
    db.sql`UPDATE games SET status = 'on_sale', notify_closed_at = ${since} WHERE slug = ${slug}`;
  const streamer = () => seedStreamer(db.sql, `series_${(made += 1)}`);
  type Streamer = Awaited<ReturnType<typeof streamer>>;

  interface Shown {
    game?: string | null;
    /** What made it ours. */
    by?: string;
    link?: string;
    title?: string;
  }
  /** A stream of three hours that ended so many days ago; null while it is on. */
  const stream = async (
    { creatorId }: Streamer,
    days: number,
    { game = 'horror', by = 'category', link = 'ok', on = false }: Shown & { on?: boolean } = {},
  ): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                           title, started_at, ended_at, evidence, link_status, link_status_at)
      VALUES (${creatorId}, 'twitch', '77', ${randomUUID()},
        (SELECT id FROM games WHERE slug = ${game}), 'Night', ${ago(days, 3)},
        ${on ? null : ago(days)}, ${db.sql.json({ seen: [{ by, at: ago(days, 3) }] })}, ${link},
        ${link === 'unknown' ? null : ago(days)})
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const video = async (
    { creatorId }: Streamer,
    days: number,
    { game = 'horror', by = 'title', link = 'ok', short = false }: Shown & { short?: boolean } = {},
  ): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                          title, published_at, evidence, link_status, link_status_at, is_short)
      VALUES (${creatorId}, 'youtube', ${`UC${'s'.repeat(22)}`}, ${randomUUID().slice(0, 11)},
        (SELECT id FROM games WHERE slug = ${game}), 'Part one', ${ago(days)},
        ${db.sql.json({ seen: [{ by, at: ago(days) }] })}, ${short ? 'unknown' : link},
        ${short || link === 'unknown' ? null : ago(days)}, ${short})
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const sale = ({ code }: Streamer, days: number, game = 'horror') =>
    seedSale(db.sql, { code, game, at: ago(days) });
  const hold = ({ orderId }: { orderId: string }, days: number) =>
    db.sql.begin((tx) =>
      placeHold(tx, { orderId }, { reason: 'fraud_review', actor: 'system:test', now: ago(days) }),
    );
  /** An email of ours to them that went so many days ago, or was stopped for this reason. */
  const wrote = (
    { creatorId }: Streamer,
    template: string,
    days: number,
    stopped: MessageCancelReason | null = null,
  ) =>
    db.sql.begin(async (tx) => {
      // The database lets no nudge go in its past.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, created_at,
                              sent_at, gate_until, cancelled_at, cancel_reason)
        VALUES ('someone@example.test', ${creatorId}, 'nudge', ${template},
                ${`nudge:${randomUUID()}`}, ${ago(days)}, ${stopped ? null : ago(days)},
                ${stopped ? null : ago(days - 14)}, ${stopped ? ago(days) : null}, ${stopped})
      `;
    });

  describe('a series that came to a stop', () => {
    const stalled = ({ creatorId }: Streamer, now = NOW) => stalledSeries(sql, { creatorId, now });

    it('says since when, what the game is called and brought them, and which could be next', async () => {
      const maya = await streamer();
      await stream(maya, 16);
      const last = await video(maya, 14);
      expect(await stalled(maya)).toEqual({
        ...{ lastContentId: last, lastAt: ago(14), since: NOW, title: 'Horror game' },
        ...{ sales: 0, cents: 0n },
        next: expect.objectContaining({ slug: 'cozy', status: 'announced' }),
      });
      expect(await stalled(maya, new Date(NOW.getTime() - 1))).toBeNull();
      expect(await quietStreamers(sql, NOW)).toEqual([maya.creatorId]);
    });

    it('takes two of one game, and nothing of ours after them, whatever it is', async () => {
      const [one, back, live, later] = [
        ...[await streamer(), await streamer(), await streamer(), await streamer()],
      ];
      if (!one || !back || !live || !later) throw new Error('not made');
      await stream(one, 30);
      for (const them of [back, live, later]) for (const days of [31, 30]) await stream(them, days);
      expect(await stalled(back)).toMatchObject({ title: 'Horror game' });
      // A Short, or a stream that only had their code in its title, is something too.
      await video(back, 5, { short: true });
      await stream(live, 0, { on: true });
      await stream(later, 13, { game: null, by: 'code' });
      for (const them of [one, back, live, later]) expect(await stalled(them)).toBeNull();
    });

    it('leaves out a video that may not be about our game, and one that is not out yet', async () => {
      const maya = await streamer();
      for (const days of [31, 30]) await stream(maya, days);
      await video(maya, 3, { by: 'played', link: 'missing' });
      await video(maya, -2);
      expect(await stalled(maya)).toMatchObject({ lastAt: ago(30) });
      // Their link under it says that it is.
      await video(maya, 2, { by: 'played' });
      expect(await stalled(maya)).toBeNull();
    });

    it('is over at once with its last chapter, reached on stream in their own copy', async () => {
      const [alone, bought, off, other] = [
        ...[await streamer(), await streamer(), await streamer(), await streamer()],
      ];
      if (!alone || !bought || !off || !other) throw new Error('not made');
      /** Reaches a chapter so many hours before the stream of 20 days ago ended. */
      const reach = async (them: Streamer, chapter: string, hours: number, kind = 'creator') => {
        await stream(them, 20);
        const play = { creatorId: them.creatorId, kind, from: ago(20, 3), minutes: 60 } as const;
        await seedPlay(db.sql, play as Parameters<typeof seedPlay>[1]);
        await db.sql`
          INSERT INTO game_events (event_id, entitlement_id, type, chapter_id, occurred_at)
          SELECT gen_random_uuid(), e.id, 'chapter', ${chapter}, ${ago(20, hours)}
          FROM entitlements e JOIN creators c ON c.user_id = e.user_id
          WHERE c.id = ${them.creatorId}
        `;
      };
      await reach(alone, 'ch9', 1);
      await reach(bought, 'ch9', 1, 'review');
      await reach(off, 'ch9', 4);
      await reach(other, 'ch8', 1);
      // Nobody has said yet which chapter is the last.
      expect(await stalled(alone)).toBeNull();
      await db.sql`UPDATE games SET last_chapter = 'ch9' WHERE slug = 'horror'`;
      expect(await stalled(alone)).toMatchObject({ title: 'Horror game', since: ago(6) });
      for (const them of [bought, off, other]) expect(await stalled(them)).toBeNull();
    });

    it('suggests a game they have shown nobody: on sale first, then in the order of the store', async () => {
      const maya = await streamer();
      for (const days of [32, 31]) await stream(maya, days);
      const next = async () => (await stalled(maya))?.next.slug;
      expect(await next()).toBe('cozy');
      await onSale('szr', ago(10));
      expect(await next()).toBe('szr');
      await video(maya, 33, { game: 'szr' });
      expect(await next()).toBe('cozy');
      await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'cozy'`;
      expect(await stalled(maya)).toBeNull();
    });

    it('counts what the ledger has of that game: not what was refunded or is on hold', async () => {
      const maya = await streamer();
      for (const days of [21, 20]) await stream(maya, days);
      const earned = () =>
        gameEarnings(sql, { creatorId: maya.creatorId, game: 'horror', now: NOW });
      expect(await earned()).toEqual({ sales: 0, cents: 0n });
      const first = await sale(maya, 60);
      await seedBoost(db.sql, first);
      const refunded = await sale(maya, 50);
      await seedTakenBack(db.sql, refunded, 'refund', ago(48));
      const held = await sale(maya, 30);
      await sale(maya, 2);
      await sale(maya, 2, 'cozy');
      await hold(held, 29);
      // $7.62 and the boost of the first, and $7.62 of the last.
      expect(await earned()).toEqual({ sales: 2, cents: 762n + 508n + 762n });
      expect(await stalled(maya)).toMatchObject({ sales: 2, cents: 2032n });
      // Of a game that has left the store, nobody can say that viewers still buy it.
      await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
      expect(await stalled(maya)).toMatchObject({ title: 'Horror game', sales: 0, cents: 0n });
      // Somebody else's are theirs alone.
      const alex = await streamer();
      expect(
        await gameEarnings(sql, { creatorId: alex.creatorId, game: 'horror', now: NOW }),
      ).toEqual({ sales: 0, cents: 0n });
    });

    it('is looked for after two quiet weeks and for a year, and not again once they were told', async () => {
      const [fresh, quiet, told, toldBefore, gone, paused, suspended] = await Promise.all(
        Array.from({ length: 7 }, streamer),
      );
      if (!fresh || !quiet || !told || !toldBefore || !gone || !paused || !suspended) return;
      await stream(fresh, 13.9);
      for (const them of [quiet, told, toldBefore, paused, suspended]) await stream(them, 20);
      await stream(gone, 367);
      await wrote(told, STALL_TEMPLATE_ID, 5);
      await wrote(toldBefore, STALL_TEMPLATE_ID, 40);
      await wrote(quiet, 'nudge.missing_link', 5);
      await db.sql`UPDATE creators SET status = 'paused' WHERE id = ${paused.creatorId}`;
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${suspended.creatorId}`;
      expect((await quietStreamers(sql, NOW)).sort()).toEqual(
        [quiet, toldBefore, paused].map(({ creatorId }) => creatorId).sort(),
      );
      // One that was stopped before it went told them nothing. One that may have arrived counts.
      await wrote(quiet, STALL_TEMPLATE_ID, 4, 'streamer_action');
      await wrote(paused, STALL_TEMPLATE_ID, 4, 'maybe_sent');
      expect((await quietStreamers(sql, NOW)).sort()).toEqual(
        [quiet, toldBefore].map(({ creatorId }) => creatorId).sort(),
      );
    });

    it('is without a sale that was paid out and taken back, whatever is on hold', async () => {
      const maya = await streamer();
      const sales = [];
      for (const days of [90, 80, 70, 60]) sales.push(await sale(maya, days));
      const { creatorId } = maya;
      await seedPayout(db.sql, { creatorId, period: '2027-04-01', at: ago(30) });
      const [gone, ...stand] = sales;
      if (!gone) throw new Error('no sale');
      await seedTakenBack(db.sql, gone, 'dispute_withdrawn', ago(20));
      const earned = () => gameEarnings(sql, { creatorId, game: 'horror', now: NOW });
      const left = { sales: stand.length, cents: 762n * BigInt(stand.length) };
      expect(await earned()).toEqual(left);
      // Two more have cleared since, and all of their payouts wait: what was taken back as well.
      for (const days of [18, 17]) await sale(maya, days);
      expect(await earned()).toEqual({ sales: 5, cents: 762n * 5n });
      await db.sql.begin((tx) =>
        placeHold(tx, { creatorId }, { reason: 'bank_change', actor: 'system:test', now: ago(1) }),
      );
      expect(await earned()).toEqual(left);
    });
  });

  describe('three streams or videos without a sale', () => {
    const unsold = ({ creatorId }: Streamer, now = NOW) => nothingSold(sql, { creatorId, now });

    it('says on how many of the last three their link worked, and which game to paste for', async () => {
      const maya = await streamer();
      await stream(maya, 9, { link: 'ok' });
      await stream(maya, 7, { link: 'missing' });
      expect(await unsold(maya)).toBeNull();
      await video(maya, 5, { link: 'fixed' });
      const game = expect.objectContaining({ slug: 'horror', title: 'Horror game' });
      expect(await unsold(maya)).toEqual({ checked: 3, working: 2, game });
      await stream(maya, 3, { link: 'missing' });
      expect(await unsold(maya)).toEqual({ checked: 3, working: 1, game });
      expect(await unsoldStreamers(sql, NOW)).toEqual([maya.creatorId]);
    });

    it('says how it was then: a viewer days later puts the link right, and no stream before', async () => {
      const maya = await streamer();
      const streams = [];
      for (const days of [9, 7, 5]) streams.push(await stream(maya, days, { link: 'missing' }));
      expect(await unsold(maya)).toMatchObject({ checked: 3, working: 0 });
      const fixed = (id: string | undefined, at: Date) => db.sql`
        UPDATE streams SET link_status = 'fixed', link_status_at = ${at} WHERE id = ${id ?? ''}
      `;
      // As one visit leaves them (`linkWorked`), two days after the last.
      for (const id of streams) await fixed(id, ago(3));
      expect(await unsold(maya)).toMatchObject({ checked: 3, working: 0 });
      // Whoever comes within two hours of its end came from that stream, and a look says so a bit later.
      await fixed(streams[0], ago(9, -2.05));
      await fixed(streams[1], ago(7, -0.5));
      expect(await unsold(maya)).toMatchObject({ checked: 3, working: 2 });
      // Under a video a link that was put right stands there now.
      const alex = await streamer();
      for (const days of [9, 7, 5]) await video(alex, days, { link: 'fixed' });
      await db.sql`UPDATE videos SET link_status_at = ${ago(1)} WHERE creator_id = ${alex.creatorId}`;
      expect(await unsold(alex)).toMatchObject({ checked: 3, working: 3 });
    });

    it('counts what shows a game that was on sale by then', async () => {
      const maya = await streamer();
      for (const days of [9, 8]) await stream(maya, days);
      // Before its launch, only named in passing, a Short, and one for which nothing speaks.
      await onSale('cozy', ago(6));
      await stream(maya, 7, { game: 'cozy' });
      await video(maya, 6, { by: 'description' });
      await video(maya, 5, { short: true });
      await stream(maya, 4, { by: 'title' });
      expect(await unsold(maya)).toBeNull();
      await stream(maya, 3, { game: 'cozy', by: 'played', link: 'missing' });
      expect(await unsold(maya)).toMatchObject({ working: 2, game: { slug: 'cozy' } });
      // With their code in its title, a stream can be about any game of ours.
      await stream(maya, 2, { game: null, by: 'code' });
      expect(await unsold(maya)).toMatchObject({ working: 2, game: { slug: 'horror' } });
    });

    it('waits for a day after the last one, and while they are on', async () => {
      const maya = await streamer();
      for (const days of [9, 8, 1]) await stream(maya, days);
      expect(await unsold(maya)).not.toBeNull();
      expect(await unsold(maya, new Date(NOW.getTime() - 1))).toBeNull();
      await stream(maya, 0, { on: true });
      expect(await unsold(maya)).toBeNull();
    });

    it('is none once somebody bought a game with their code, unless that was taken back', async () => {
      const maya = await streamer();
      for (const days of [9, 8, 7]) await stream(maya, days);
      const sold = await sale(maya, 6, 'cozy');
      expect(await unsold(maya)).toBeNull();
      await seedTakenBack(db.sql, sold, 'refund', ago(5));
      expect(await unsold(maya)).toMatchObject({ checked: 3 });
      // One that is on hold was bought all the same.
      const held = await sale(maya, 4);
      await hold(held, 3);
      expect(await unsold(maya)).toBeNull();
    });

    it('is looked for while the last one is new, once ever, and only with a game on sale', async () => {
      const [due, few, old, told] = [
        ...[await streamer(), await streamer(), await streamer(), await streamer()],
      ];
      if (!due || !few || !old || !told) throw new Error('not made');
      for (const days of [40, 39, 29]) await stream(due, days);
      for (const days of [3, 2]) await stream(few, days);
      await video(few, 1, { short: true });
      for (const days of [40, 39, 31]) await stream(old, days);
      for (const days of [4, 3, 2]) await stream(told, days);
      await wrote(told, NO_SALE_TEMPLATE_ID, 200);
      expect(await unsoldStreamers(sql, NOW)).toEqual([due.creatorId]);
      // It was stopped before it went, so they have heard nothing. It may have arrived, or it waits.
      await wrote(due, NO_SALE_TEMPLATE_ID, 2, 'streamer_action');
      expect(await unsoldStreamers(sql, NOW)).toEqual([due.creatorId]);
      await wrote(due, NO_SALE_TEMPLATE_ID, 1, 'send_failed');
      expect(await unsoldStreamers(sql, NOW)).toEqual([]);
      await db.sql`DELETE FROM messages WHERE cancel_reason = 'send_failed'`;
      await db.sql`UPDATE games SET status = 'announced'`;
      expect(await unsoldStreamers(sql, NOW)).toEqual([]);
      expect(await unsold(due)).toBeNull();
    });
  });

  it('is read the oldest first, a stream by its start', async () => {
    const maya = await streamer();
    const ids = [await stream(maya, 1), await video(maya, 1.1), await stream(maya, 5)];
    const content = await ownContent(sql, { creatorId: maya.creatorId, now: NOW });
    expect(content.map(({ id }) => ids.indexOf(id))).toEqual([2, 0, 1]);
  });
});
