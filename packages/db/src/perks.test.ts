import { randomUUID } from 'node:crypto';

import { LIVE_NOW_MOST, PROVEN_SELLER_MIN_CENTS } from '@sp/config';
import type { VideoSignal } from '@sp/domain';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { clearSales } from './clearing';
import { dashboardSettings } from './dashboard-settings';
import type { SeededOrder, SeededStreamer } from './fixtures';
import { placeHold, releaseHold } from './holds';
import { takeDownPagePart } from './page-takedowns';
import {
  creatorPerks,
  followsChannel,
  liveSellers,
  proveSeller,
  proveSellers,
  savePerk,
  type Perk,
} from './perks';
import { atOnce } from './test-helpers';
import { useSales } from './test-sales';

describe('a proven seller (plan 9.11, P16; Creator Terms 22.3)', () => {
  const sales = useSales();

  /** Sales of a streamer that cleared, a minute apart, each to somebody else unless said. */
  const sold = async (
    { code }: SeededStreamer,
    count: number,
    wanted: Parameters<typeof sales.sale>[0] = {},
  ) => {
    const orders: SeededOrder[] = [];
    for (let i = 0; i < count; i += 1) {
      orders.push(await sales.sale({ code, ...wanted }));
      sales.now = new Date(sales.now.getTime() + 60_000);
    }
    return orders;
  };
  /** What the hourly job does: how many sales cleared, and how many became proven sellers. */
  const hour = async () => {
    const { cleared, failed } = await clearSales(sales.app, sales.now);
    const sellers = await proveSellers(sales.app, sales.now);
    expect([failed, sellers.failed]).toEqual([[], []]);
    return [cleared, sellers.proven];
  };
  const clear = () => {
    sales.later(14);
    return hour();
  };
  const proven = async ({ creatorId }: SeededStreamer) =>
    (await creatorPerks(sales.app, creatorId)).proven;
  const milestones = ({ creatorId }: SeededStreamer) => sales.sql<{ at: Date; source: string }[]>`
    SELECT occurred_at AS at, source FROM funnel_events
    WHERE subject_id = ${creatorId} AND event = 'creator.proven_seller'
  `;

  it('has $100 of cleared commission, the launch boost with it, and is one from that sale on', async () => {
    const maya = await sales.streamer();
    // The plan's table (5.4): $12.70 on each of the first five, then $7.62.
    expect(5 * 1270 + 4 * 762).toBeLessThan(PROVEN_SELLER_MIN_CENTS);
    await sold(maya, 9);
    expect(await proven(maya)).toBe(false);
    expect(await clear()).toEqual([9, 0]);
    expect(await proven(maya)).toBe(false);
    const [last] = await sold(maya, 1);
    expect(await proven(maya)).toBe(false);
    expect(await clear()).toEqual([1, 1]);
    expect(await proven(maya)).toBe(true);
    expect([...(await milestones(maya))]).toEqual([{ at: sales.now, source: 'clearing' }]);

    // Once, whatever comes later: more sales, or one that the bank takes back.
    await sold(maya, 1);
    expect(await clear()).toEqual([1, 0]);
    if (!last) throw new Error('a sale');
    await sales.dispute(last, { status: 'lost' });
    await sales.settle(last);
    expect(await proven(maya)).toBe(true);
    expect(await milestones(maya)).toHaveLength(1);
  });

  it('has it from different people: a buyer’s other accounts do not count', async () => {
    const maya = await sales.streamer();
    // One person with a card, and twenty accounts.
    await sold(maya, 20, { cardFingerprint: `fp${randomUUID()}` });
    expect(await clear()).toEqual([20, 0]);
    // With eight others it is $93.98, and one of them bought all three games: each of those counts.
    const [first] = await sold(maya, 8);
    expect(await clear()).toEqual([8, 0]);
    const buyer = { userId: first?.buyerUserId ?? '' };
    await sold(maya, 1, { buyer, game: 'cozy', fee: 1n });
    await sold(maya, 1, { buyer, game: 'szr', fee: 1n });
    expect(await clear()).toEqual([2, 1]);
  });

  it('counts what is left of their sales, and nothing that has not cleared', async () => {
    const maya = await sales.streamer();
    const [gone, lost] = await sold(maya, 10);
    if (!gone || !lost) throw new Error('two sales');
    await sales.refundAll(gone);
    // $93.98 from nine; then the bank takes one of them back, with its boost.
    expect(await clear()).toEqual([9, 0]);
    await sales.dispute(lost, { status: 'lost' });
    await sales.settle(lost);
    await sold(maya, 1);
    expect(await clear()).toEqual([1, 0]);
    await sold(maya, 2);
    expect(await proven(maya)).toBe(false);
    expect(await clear()).toEqual([2, 1]);
  });

  it('goes by their own sales, and not by their share in those of somebody they invited', async () => {
    const bo = await sales.streamer();
    const maya = await sales.streamer(bo);
    // $1.27 of each of eighty, from eighty different buyers. Of his own he has over $100 too, but all of
    // it from one person.
    await sold(maya, 80);
    await sold(bo, 14, { cardFingerprint: `fp${randomUUID()}` });
    expect(await clear()).toEqual([94, 1]);
    const [shares] = await sales.sql<{ cents: number }[]>`
      SELECT sum(amount_cents)::int AS cents FROM ledger_entries
      WHERE account_id = ${bo.creatorId} AND line = 'referral'
    `;
    expect(shares?.cents).toBeGreaterThan(PROVEN_SELLER_MIN_CENTS);
    expect([await proven(maya), await proven(bo)]).toEqual([true, false]);
  });

  it('waits for money that is on hold, and counts it once that ends, with no other sale', async () => {
    const [maya, kim] = [await sales.streamer(), await sales.streamer()];
    const [first] = await sold(maya, 9);
    await sold(kim, 9);
    if (!first) throw new Error('a sale');
    expect(await clear()).toEqual([18, 0]);
    // A part of the money of a sale that has cleared goes back, and everything it brought is held.
    const part = await sales.refund(first, { cents: 1000n });
    expect(await sales.settle(first)).toMatchObject({ held: true });
    // Of Kim a founder looks at all of the sales.
    const review = { reason: 'fraud_review', actor: 'system:test' } as const;
    await sales.app.begin((tx) =>
      placeHold(tx, { creatorId: kim.creatorId }, { ...review, now: sales.now }),
    );
    for (const them of [maya, kim]) await sold(them, 1);
    // $101.60 is theirs, less what is held. Kim's last sale does not even clear.
    expect(await clear()).toEqual([1, 0]);
    expect([await proven(maya), await proven(kim)]).toEqual([false, false]);

    await sales.sentBack(part);
    expect(await sales.settle(first)).toMatchObject({ held: false });
    expect(await hour()).toEqual([0, 1]);
    expect([await proven(maya), await proven(kim)]).toEqual([true, false]);
    await sales.app.begin((tx) =>
      releaseHold(tx, { creatorId: kim.creatorId }, { ...review, now: sales.now }),
    );
    expect(await hour()).toEqual([1, 1]);
    expect(await hour()).toEqual([0, 0]);
  });

  it('is one as soon as a bank gives back what was missing, with no other sale', async () => {
    const maya = await sales.streamer();
    const [first] = await sold(maya, 9);
    if (!first) throw new Error('a sale');
    expect(await clear()).toEqual([9, 0]);
    const id = await sales.dispute(first);
    expect(await sales.settle(first)).toMatchObject({ moved: 'taken_back' });
    await sold(maya, 1);
    expect(await clear()).toEqual([1, 0]);
    // The bank decides for us: the commission and its boost are posted again.
    await sales.dispute(first, { id, status: 'won', taken: false });
    expect(await sales.settle(first)).toMatchObject({ moved: 'put_back' });
    expect(await hour()).toEqual([0, 1]);
    expect(await milestones(maya)).toHaveLength(1);
  });

  it('says who could not be looked at, and goes on to the others', async () => {
    const [maya, noa] = [await sales.streamer(), await sales.streamer()];
    for (const them of [maya, noa]) await sold(them, 10);
    sales.later(14);
    await clearSales(sales.app, sales.now);
    await sales.sql.unsafe(`
      CREATE FUNCTION refuse_one() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.subject_id = '${maya.creatorId}' THEN RAISE EXCEPTION 'refused by the test'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_one BEFORE INSERT ON funnel_events
        FOR EACH ROW EXECUTE FUNCTION refuse_one();
    `);
    const run = await proveSellers(sales.app, sales.now);
    await sales.sql`DROP TRIGGER refuse_one ON funnel_events`;
    expect(run).toMatchObject({ proven: 1, failed: [{ creatorId: maya.creatorId }] });
    expect(await hour()).toEqual([0, 1]);
  });

  it('is counted once when two runs meet, and never on a closed account', async () => {
    const maya = await sales.streamer();
    await sold(maya, 10);
    sales.later(14);
    await sales.sql`UPDATE orders SET cleared_at = ${sales.now} WHERE cleared_at IS NULL`;
    const prove = () => sales.app.begin((tx) => proveSeller(tx, maya.creatorId, sales.now));
    // Ten sales without a boost are $76.20.
    expect(await prove()).toBe(false);
    await sold(maya, 4);
    await sales.sql`UPDATE orders SET cleared_at = ${sales.now} WHERE cleared_at IS NULL`;
    await sales.sql`UPDATE creators SET status = 'closed' WHERE id = ${maya.creatorId}`;
    expect(await prove()).toBe(false);
    expect((await proveSellers(sales.app, sales.now)).proven).toBe(0);
    await sales.sql`UPDATE creators SET status = 'active' WHERE id = ${maya.creatorId}`;
    const hold = (tx: postgres.TransactionSql) =>
      tx`SELECT FROM creators WHERE id = ${maya.creatorId} FOR NO KEY UPDATE`;
    expect((await atOnce(sales.sql, hold, [prove, prove])).sort()).toEqual([false, true]);
    expect(await milestones(maya)).toHaveLength(1);
  });
});

describe('the perks of a proven seller (plan 9.11, T45)', () => {
  const sales = useSales();
  const NOW = new Date('2027-03-04T20:00:00Z');

  const make = async ({ creatorId }: SeededStreamer, tier: 'full' | 'limited' = 'full') => {
    await sales.sql`UPDATE creators SET tier = ${tier} WHERE id = ${creatorId}`;
    await sales.sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${creatorId}, 'creator.proven_seller', ${NOW}, 'clearing')
    `;
  };
  const save = ({ creatorId }: SeededStreamer, perk: Perk, on: boolean) =>
    savePerk(sales.app, creatorId, perk, on, NOW);

  it('are off until they switch them on, which only a proven seller can', async () => {
    const maya = await sales.streamer();
    const off = { earlyBuilds: false, liveNow: false };
    expect(await creatorPerks(sales.app, maya.creatorId)).toEqual({
      ...{ proven: false, fullTier: false },
      ...off,
    });
    expect(await save(maya, 'earlyBuilds', true)).toBe('locked');
    expect(await save(maya, 'liveNow', true)).toBe('locked');
    expect(await dashboardSettings(sales.app, maya.creatorId)).toMatchObject(off);

    await make(maya, 'limited');
    expect(await save(maya, 'earlyBuilds', true)).toBe('saved');
    // Not without full tier (9.2, Creator Terms 5.4).
    expect(await save(maya, 'liveNow', true)).toBe('limited');
    expect(await creatorPerks(sales.app, maya.creatorId)).toEqual({
      ...{ proven: true, fullTier: false, earlyBuilds: true, liveNow: false },
    });
    await sales.sql`UPDATE creators SET tier = 'full' WHERE id = ${maya.creatorId}`;
    expect(await save(maya, 'liveNow', true)).toBe('saved');
    expect(await save(maya, 'earlyBuilds', false)).toBe('saved');
    expect(await creatorPerks(sales.app, maya.creatorId)).toEqual({
      ...{ proven: true, fullTier: true, earlyBuilds: false, liveNow: true },
    });
  });

  it('can be switched off by whoever has them on, whatever they are now', async () => {
    const maya = await sales.streamer();
    await sales.sql`
      INSERT INTO dashboard_settings (creator_id, early_builds, live_now)
      VALUES (${maya.creatorId}, true, true)
    `;
    expect(await save(maya, 'earlyBuilds', false)).toBe('saved');
    expect(await save(maya, 'liveNow', false)).toBe('saved');
  });

  it('early builds come with their creator copy, until they switch them off', async () => {
    const maya = await sales.streamer();
    const copy = async (kind: 'creator' | 'review') => {
      const [row] = await sales.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT ${maya.userId}, id, ${kind} FROM games WHERE slug = 'horror' RETURNING id
      `;
      return { entitlementId: row?.id ?? '', kind };
    };
    const [creators, reviewers] = [await copy('creator'), await copy('review')];
    const early = (licence: Awaited<ReturnType<typeof copy>>) =>
      followsChannel(sales.app, licence, 'early');
    expect(await followsChannel(sales.app, creators, 'stable')).toBe(true);
    expect(await followsChannel(sales.app, creators, 'playtest')).toBe(false);

    await sales.sql`
      INSERT INTO dashboard_settings (creator_id, early_builds) VALUES (${maya.creatorId}, true)
    `;
    // Switched on, but no proven seller.
    expect(await early(creators)).toBe(false);
    await make(maya);
    expect(await early(creators)).toBe(true);
    expect(await early(reviewers)).toBe(false);
    await sales.sql`UPDATE creators SET status = 'suspended' WHERE id = ${maya.creatorId}`;
    expect(await early(creators)).toBe(false);
    await sales.sql`UPDATE creators SET status = 'active' WHERE id = ${maya.creatorId}`;
    await save(maya, 'earlyBuilds', false);
    expect(await early(creators)).toBe(false);
  });

  describe('“Live now” on a game’s page', () => {
    let made = 0;
    /** A proven seller at full tier who asked to be shown and has a channel on Twitch. */
    const seller = async (name: string) => {
      const streamer = await sales.streamer();
      await make(streamer);
      await save(streamer, 'liveNow', true);
      const { creatorId } = streamer;
      const [{ handle } = { handle: '' }] = await sales.sql<{ handle: string }[]>`
        SELECT handle FROM creators WHERE id = ${creatorId}
      `;
      const login = `${name.toLowerCase()}${(made += 1)}`;
      const channelId = `tw-${made}`;
      await sales.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                              avatar_url, verified_via)
        VALUES (${creatorId}, 'twitch', ${channelId}, ${name}, ${login},
                'https://static-cdn.jtvnw.net/maya.png', 'oauth')
      `;
      return { ...streamer, handle, login, channelId };
    };
    type Seller = Awaited<ReturnType<typeof seller>>;
    /** They went live with a game so many minutes ago. */
    const live = async ({ creatorId, channelId }: Seller, minutes: number, game = 'horror') => {
      const since = new Date(Date.now() - minutes * 60_000);
      await sales.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${creatorId}, 'twitch', true, ${since})
      `;
      await sales.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             game_seen_at, started_at, evidence)
        SELECT ${creatorId}, 'twitch', ${channelId}, ${randomUUID()}, id, now(), ${since}, '{}'
        FROM games WHERE slug = ${game}
      `;
    };
    const shown = async (game = 'horror') =>
      (await liveSellers(sales.app, game)).map(({ name }) => name);

    it('has the streamers who are live with it, the last to begin first, with their channel', async () => {
      const [maya, noa, kim] = [await seller('Maya'), await seller('Noa'), await seller('Kim')];
      expect(await liveSellers(sales.app, 'horror')).toEqual([]);
      await live(maya, 50);
      await live(noa, 5);
      await live(kim, 1, 'cozy');
      expect(await liveSellers(sales.app, 'horror')).toEqual(
        [noa, maya].map(({ handle, login }, i) => ({
          handle,
          name: ['Noa', 'Maya'][i],
          platform: 'twitch',
          // The channel, and nothing of their code (9.11).
          url: `https://www.twitch.tv/${login}`,
          hasPicture: true,
        })),
      );
      expect(await shown('cozy')).toEqual(['Kim']);
      expect(await shown('szr')).toEqual([]);

      // Whoever goes on to another game is not shown any more, and neither is who has stopped.
      await sales.sql`
        UPDATE streams SET game_seen_at = now() - interval '30 minutes'
        WHERE creator_id = ${noa.creatorId}
      `;
      expect(await shown()).toEqual(['Maya']);
      await sales.sql`UPDATE live_status SET is_live = false WHERE creator_id = ${maya.creatorId}`;
      expect(await shown()).toEqual([]);
    });

    it('is for who asked, sells well, is at full tier and has a page', async () => {
      const maya = await seller('Maya');
      await live(maya, 10, 'szr');
      const { creatorId } = maya;
      const without = async (change: () => Promise<unknown>, back: () => Promise<unknown>) => {
        expect(await shown('szr')).toEqual(['Maya']);
        await change();
        expect(await shown('szr')).toEqual([]);
        await back();
      };
      await without(
        () => save(maya, 'liveNow', false),
        () => save(maya, 'liveNow', true),
      );
      await without(
        () => sales.sql`UPDATE creators SET tier = 'limited' WHERE id = ${creatorId}`,
        () => sales.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`,
      );
      await without(
        () => sales.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`,
        () => sales.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`,
      );
      expect(await shown('szr')).toEqual(['Maya']);

      // Somebody who sells little, live with the same game.
      const noa = await sales.streamer();
      await sales.sql`
        INSERT INTO dashboard_settings (creator_id, live_now) VALUES (${noa.creatorId}, true)
      `;
      await sales.sql`UPDATE creators SET tier = 'full' WHERE id = ${noa.creatorId}`;
      await sales.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                              verified_via)
        VALUES (${noa.creatorId}, 'twitch', 'tw-noa', 'Noa', 'noa', 'oauth')
      `;
      await live({ ...noa, handle: 'noa', login: 'noa', channelId: 'tw-noa' }, 1, 'szr');
      expect(await shown('szr')).toEqual(['Maya']);
    });

    it('leaves out who is taken off their page, and the picture of who had that taken down', async () => {
      const [maya, noa] = [await seller('Maya'), await seller('Noa')];
      await sales.sql`UPDATE streams SET ended_at = now() WHERE ended_at IS NULL`;
      await live(maya, 10, 'cozy');
      await live(noa, 5, 'cozy');
      const founder = await sales.streamer();
      const down = (handle: string, part: 'page' | 'picture') =>
        takeDownPagePart(
          sales.app,
          { handle, part, videoId: null },
          { founderId: founder.userId, reason: 'A report', now: NOW },
        );
      await down(maya.handle, 'page');
      await down(noa.handle, 'picture');
      expect(await liveSellers(sales.app, 'cozy')).toMatchObject([
        { name: 'Noa', hasPicture: false },
      ]);
    });

    /** What says that a video is about a game of ours, and which one. */
    type Reasons = Partial<Record<VideoSignal | 'registered' | 'played', string | null>>;
    /** A stream of theirs on YouTube that is only announced so far. */
    const tubes = async ({ creatorId }: Seller, reasons: Reasons) => {
      const videoId = `live${String((made += 1)).padStart(7, '0')}`;
      const channelId = `UC${videoId.padStart(22, 'y')}`;
      const now = new Date();
      await sales.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        VALUES (${creatorId}, 'youtube', ${channelId}, 'Maya on tube', 'oauth')
      `;
      await sales.sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id)
        VALUES (${creatorId}, ${channelId}) ON CONFLICT DO NOTHING
      `;
      const seen = Object.entries(reasons).map(([by, game]) => ({ by, game, at: now }));
      await sales.sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                            evidence)
        SELECT ${creatorId}, 'youtube', ${channelId}, ${videoId}, id, ${sales.sql.json({ seen })}
        FROM games WHERE slug = 'horror'
      `;
      await sales.sql`
        INSERT INTO youtube_broadcasts (platform_video_id, channel_id, checked_at, next_check_at)
        VALUES (${videoId}, ${channelId}, ${now}, ${now})
      `;
      return channelId;
    };

    it('has a streamer once, on whichever platform they began last, YouTube as well', async () => {
      await sales.sql`UPDATE streams SET ended_at = now() WHERE ended_at IS NULL`;
      const maya = await seller('Maya');
      await live(maya, 30);
      const now = new Date();
      const channelId = await tubes(maya, { title: 'horror' });
      // Only announced: it has not begun.
      expect(await shown()).toEqual(['Maya']);
      await sales.sql`UPDATE youtube_broadcasts SET started_at = ${now}`;
      expect(await liveSellers(sales.app, 'horror')).toMatchObject([
        {
          name: 'Maya on tube',
          platform: 'youtube',
          url: `https://www.youtube.com/channel/${channelId}`,
        },
      ]);
      await sales.sql`UPDATE youtube_broadcasts SET missed_at = ${now}`;
      expect(await shown()).toEqual(['Maya']);
    });

    it.each<[what: string, reasons: Reasons, shows: boolean]>([
      ['its title names the game', { description: 'horror', title: 'horror' }, true],
      ['its streamer says so', { registered: 'horror' }, true],
      // The block of our own kit stands under every stream of theirs, whatever they play.
      ['its description names the game', { description: 'horror' }, false],
      ['a tag names it', { tags: 'horror' }, false],
      ['they played it lately', { played: 'horror' }, false],
      ['its streamer names none', { registered: null, tags: 'horror' }, false],
      ['its title names another one', { title: 'cozy', tags: 'horror' }, false],
    ])('of a stream on YouTube, when %s', async (_what, reasons, shows) => {
      await sales.sql`UPDATE streams SET ended_at = now() WHERE ended_at IS NULL`;
      await sales.sql`DELETE FROM youtube_broadcasts`;
      const maya = await seller('Maya');
      await tubes(maya, reasons);
      await sales.sql`UPDATE youtube_broadcasts SET started_at = now()`;
      expect(await shown()).toEqual(shows ? ['Maya on tube'] : []);
    });

    it(`has ${LIVE_NOW_MOST} at most`, async () => {
      await sales.sql`UPDATE streams SET ended_at = now() WHERE ended_at IS NULL`;
      for (let i = 0; i <= LIVE_NOW_MOST; i += 1) await live(await seller(`S${i}`), 60 - i);
      expect(await shown()).toEqual(['S6', 'S5', 'S4', 'S3', 'S2', 'S1']);
    });
  });
});
