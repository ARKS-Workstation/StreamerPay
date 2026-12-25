import { randomUUID } from 'node:crypto';

import { LIVE_NOW_MOST, PROVEN_SELLER_MIN_CENTS } from '@sp/config';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { clearSales } from './clearing';
import { dashboardSettings } from './dashboard-settings';
import type { SeededOrder, SeededStreamer } from './fixtures';
import { takeDownPagePart } from './page-takedowns';
import {
  creatorPerks,
  followsChannel,
  liveSellers,
  proveSeller,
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
  const clear = async () => {
    sales.later(14);
    const { cleared, proven, failed } = await clearSales(sales.app, sales.now);
    expect(failed).toEqual([]);
    return [cleared, proven];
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

  it('is counted once when two sales clear at the same moment, and never on a closed account', async () => {
    const maya = await sales.streamer();
    await sold(maya, 10);
    sales.later(14);
    // As two runs would, had none of them made the streamer one.
    await sales.sql`UPDATE orders SET cleared_at = ${sales.now} WHERE cleared_at IS NULL`;
    const prove = () =>
      sales.app.begin(async (tx) => {
        await tx`SELECT FROM creators WHERE id = ${maya.creatorId} FOR NO KEY UPDATE`;
        return proveSeller(tx, maya.creatorId, sales.now);
      });
    // Ten sales without a boost are $76.20.
    expect(await prove()).toBe(false);
    await sold(maya, 4);
    await sales.sql`UPDATE orders SET cleared_at = ${sales.now} WHERE cleared_at IS NULL`;
    await sales.sql`UPDATE creators SET status = 'closed' WHERE id = ${maya.creatorId}`;
    expect(await prove()).toBe(false);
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
    const copy = async (kind: 'creator' | 'purchase' | 'review' | 'playtest') => {
      const [row] = await sales.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT ${maya.userId}, id, ${kind} FROM games WHERE slug = 'horror' RETURNING id
      `;
      return { entitlementId: row?.id ?? '', kind };
    };
    const [creators, reviewers] = [await copy('creator'), await copy('review')];
    const early = (licence: { entitlementId: string; kind: 'creator' | 'review' }) =>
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
                             started_at, evidence)
        SELECT ${creatorId}, 'twitch', ${channelId}, ${randomUUID()}, id, ${since}, '{}'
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
        UPDATE streams SET refreshed_at = now() - interval '30 minutes'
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

    it('has a streamer once, on whichever platform they began last, YouTube as well', async () => {
      await sales.sql`UPDATE streams SET ended_at = now() WHERE ended_at IS NULL`;
      const maya = await seller('Maya');
      await live(maya, 30);
      const channelId = 'UCmayamayamayamayamayama';
      await sales.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        VALUES (${maya.creatorId}, 'youtube', ${channelId}, 'Maya on tube', 'oauth')
      `;
      await sales.sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id)
        VALUES (${maya.creatorId}, ${channelId}) ON CONFLICT DO NOTHING
      `;
      await sales.sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                            evidence)
        SELECT ${maya.creatorId}, 'youtube', ${channelId}, 'livevideo01', id, '{}'
        FROM games WHERE slug = 'horror'
      `;
      const now = new Date();
      await sales.sql`
        INSERT INTO youtube_broadcasts (platform_video_id, channel_id, checked_at, next_check_at)
        VALUES ('livevideo01', ${channelId}, ${now}, ${now})
      `;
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

    it(`has ${LIVE_NOW_MOST} at most`, async () => {
      await sales.sql`UPDATE streams SET ended_at = now() WHERE ended_at IS NULL`;
      for (let i = 0; i <= LIVE_NOW_MOST; i += 1) await live(await seller(`S${i}`), 60 - i);
      expect(await shown()).toEqual(['S6', 'S5', 'S4', 'S3', 'S2', 'S1']);
    });
  });
});
