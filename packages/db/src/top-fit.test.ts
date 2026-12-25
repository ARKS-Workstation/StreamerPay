import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { dashboardSettings, saveDashboardSetting } from './dashboard-settings';
import { forgetTwitchChannel, watchTwitchChannel } from './eventsub';
import { streamListed } from './streams';
import { seedCreator, useMigratedDatabase } from './test-helpers';
import { dueFollowerCounts, followersUnanswered, offersCall, recordFollowers } from './top-fit';

const NOW = new Date('2027-02-01T12:00:00Z');
const DAY = 86_400_000;
const later = (days: number) => new Date(NOW.getTime() + days * DAY);

/** Who is offered a call with a founder (plan 9.1, T35, P35), as the application role. */
describe('a call with a founder', () => {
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

  /** A creator with a Twitch channel that we watch, of the full tier unless said. */
  const streamer = async (tier: 'full' | 'limited' = 'full') => {
    made += 1;
    const { creatorId } = await seedCreator(db.sql, `fit_${made}`);
    const id = String(810_000 + made);
    await db.sql`UPDATE creators SET tier = ${tier} WHERE id = ${creatorId}`;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login, verified_via)
      VALUES (${creatorId}, 'twitch', ${id}, 'Fit', ${`fit_${made}`}, 'oauth')
    `;
    await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId: id, now: NOW }));
    return { creatorId, id };
  };
  const follow = (id: string, followers: number | null, at = NOW) =>
    recordFollowers(sql, { platform: 'twitch', channels: [{ id, followers }], at });
  /** Looks at a stream of ours on the channel, each with so many watching. */
  const watched = async (id: string, stream: string, viewers: readonly (number | null)[]) => {
    for (const count of viewers) {
      await streamListed(sql, {
        twitchUserId: id,
        stream: { id: stream, startedAt: NOW },
        seen: {
          title: 'Night one',
          match: { game: 'horror', reasons: [{ by: 'category', game: 'horror' }] },
          at: NOW,
          viewers: count,
        },
        now: NOW,
      });
    }
  };

  it('is offered to a full-tier creator with a thousand followers, and not one fewer', async () => {
    const { creatorId, id } = await streamer();
    expect(await offersCall(sql, creatorId)).toBe(false);
    await follow(id, 999);
    expect(await offersCall(sql, creatorId)).toBe(false);
    await follow(id, 1000);
    expect(await offersCall(sql, creatorId)).toBe(true);
    // A channel that keeps the number to itself says nothing.
    await follow(id, null);
    expect(await offersCall(sql, creatorId)).toBe(false);

    const limited = await streamer('limited');
    await follow(limited.id, 50_000);
    expect(await offersCall(sql, limited.creatorId)).toBe(false);
  });

  it('is offered to one with fifty viewers on average, over all their streams of our games', async () => {
    const { creatorId, id } = await streamer();
    const first = `watched-${made}-1`;
    // The start of a stream, which is no look of the poll's, does not count.
    await watched(id, first, [null]);
    expect(await offersCall(sql, creatorId)).toBe(false);
    await watched(id, first, [10, 50, 89]);
    expect(await offersCall(sql, creatorId)).toBe(false);
    await watched(id, `watched-${made}-2`, [51]);
    expect(await offersCall(sql, creatorId)).toBe(true);
    const rows = await db.sql`
      SELECT viewers_seen::int AS seen, viewer_looks AS looks FROM streams
      WHERE creator_id = ${creatorId} ORDER BY platform_stream_id
    `;
    expect([...rows]).toEqual([
      { seen: 149, looks: 3 },
      { seen: 51, looks: 1 },
    ]);
    await watched(id, first, [49]);
    expect(await offersCall(sql, creatorId)).toBe(false);
  });

  it('goes for good once they close it', async () => {
    const { creatorId, id } = await streamer();
    await follow(id, 2000);
    await saveDashboardSetting(sql, creatorId, 'callOffer', false, NOW);
    expect(await offersCall(sql, creatorId)).toBe(false);
    expect(await dashboardSettings(sql, creatorId)).toMatchObject({
      ...{ callOffer: false, shortcuts: true, streamerSafeAuto: true },
    });
    // Nor is there anything to ask about them any more.
    expect(await dueFollowerCounts(sql, { now: later(30), limit: 500 })).not.toContain(id);
  });

  it('asks how many follow whom it could offer one, once a week, the longest due first', async () => {
    await db.sql`UPDATE channels SET followers_at = ${later(100)}`;
    const [old, never, limited, paused, closed] = [
      ...[await streamer(), await streamer(), await streamer('limited')],
      ...[await streamer(), await streamer()],
    ];
    if (!old || !never || !limited || !paused || !closed) throw new Error('not made');
    await db.sql`UPDATE creators SET status = 'paused' WHERE id = ${paused.creatorId}`;
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed.creatorId}`;
    await follow(old.id, 10, NOW);
    const due = (days: number, limit = 10) => dueFollowerCounts(sql, { now: later(days), limit });
    expect(await due(0)).toEqual([never.id, paused.id]);
    expect(await due(0, 1)).toEqual([never.id]);
    await follow(never.id, 10, later(1));
    await follow(paused.id, 10, later(2));
    expect(await due(6.99)).toEqual([]);
    expect(await due(7)).toEqual([old.id]);
    expect(await due(9)).toEqual([old.id, never.id, paused.id]);
    const newest = await streamer();
    expect(await due(9)).toEqual([newest.id, old.id, never.id, paused.id]);
    await follow(newest.id, 10, later(9));

    // Without an answer the number stays, and it is asked for again the next day.
    await followersUnanswered(sql, old.id, later(9));
    expect(await due(9.99)).toEqual([never.id, paused.id]);
    expect(await due(10)).toEqual([never.id, paused.id, old.id]);
    const [row] = await db.sql`
      SELECT followers FROM channels WHERE platform_channel_id = ${old.id}
    `;
    expect(row).toEqual({ followers: 10 });
  });

  it('forgets the number, and asks no more, once they disconnect us at Twitch', async () => {
    const { creatorId, id } = await streamer();
    await follow(id, 4000);
    await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: id, now: later(1) }));
    expect(await offersCall(sql, creatorId)).toBe(false);
    const [row] = await db.sql`
      SELECT followers, followers_at AS at FROM channels WHERE platform_channel_id = ${id}
    `;
    expect(row).toEqual({ followers: null, at: null });
    expect(await dueFollowerCounts(sql, { now: later(30), limit: 500 })).not.toContain(id);
  });
});
