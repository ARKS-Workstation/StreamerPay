import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import {
  dueTiers,
  settleTier,
  tiersWaiting,
  tierUnanswered,
  type ChannelLook,
} from './creator-tiers';
import { forgetTwitchChannel, watchTwitchChannel } from './eventsub';
import { decideQueueItem, openQueueItem } from './founder-queue';
import { MIGRATIONS_DIR } from './migrate';
import { signInCreator } from './sign-in';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-24T18:00:00Z');
const HOUR = 3_600_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const days = (n: number) => later(n * 24 * HOUR);

/** The tier of new streamers (plan 9.2, P14), as the application role. */
describe('the tier of new streamers', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;
  let creatorId: string;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const newId = () => {
    made += 1;
    return String(6_300_000 + made);
  };
  const newCreator = async () => (await seedCreator(db.sql, `tier_${newId()}`)).creatorId;
  beforeEach(async () => {
    await db.sql`DELETE FROM live_status`;
    await db.sql`DELETE FROM channels`;
    creatorId = await newCreator();
  });

  /** A channel proved at `at`, and asked about since; its ID. */
  const prove = async ({
    of = creatorId,
    platform = 'twitch' as ChannelLook['platform'],
    at = NOW,
    id = newId(),
  } = {}) => {
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via, verified_at,
                            tier_due_at)
      VALUES (${of}, ${platform}, ${id}, 'oauth', ${at}, ${at})
    `;
    if (platform === 'twitch') {
      await sql.begin((tx) =>
        watchTwitchChannel(tx, { creatorId: of, twitchUserId: id, now: at }),
      );
    }
    return id;
  };
  const due = (now: Date, platform: ChannelLook['platform'] = 'twitch', limit = 100) =>
    dueTiers(sql, { platform, now, limit });
  /** What Twitch says of a channel that is years old and keeps no videos. */
  const settle = (channelId: string, look: Partial<ChannelLook> = {}) =>
    settleTier(sql, {
      ...{ platform: 'twitch', channelId, madeAt: days(-900), lastVideoAt: null },
      ...{ showsAll: false, at: NOW },
      ...look,
    });
  const tierOf = async (id = creatorId) => {
    const [row] = await db.sql<{ tier: string }[]>`SELECT tier FROM creators WHERE id = ${id}`;
    return row?.tier;
  };
  const rowOf = async (channelId: string) => {
    const [row] = await db.sql<{ due: Date | null; waiting: Date | null }[]>`
      SELECT tier_due_at AS due, tier_waiting_since AS waiting FROM channels
      WHERE platform_channel_id = ${channelId}
    `;
    return row;
  };

  it('is asked about no more once they have disconnected us at Twitch, until they come back', async () => {
    const id = await prove();
    expect(await due(NOW)).toEqual([id]);
    await tierUnanswered(sql, { platform: 'twitch', channelIds: [id], at: NOW });
    const waiting = async () =>
      (await tiersWaiting(sql, { platform: 'twitch', before: days(1) })).waiting;
    expect(await waiting()).toBe(1);
    await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: id, now: NOW }));
    expect(await due(days(3))).toEqual([]);
    // Nor does anybody wait for an answer about it.
    expect(await waiting()).toBe(0);
    await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId: id, now: days(3) }));
    expect(await due(days(3))).toEqual([id]);
  });

  it('is limited for everyone at first, and asked about once, whoever they are', async () => {
    const id = newId();
    const signIn = () =>
      signInCreator(sql, {
        ...{ provider: 'twitch', subject: id, email: `tier${id}@example.com`, scopes: [] },
        channel: {
          ...{ platform: 'twitch', platformChannelId: id },
          ...{ displayName: `New${id}`, name: `new${id}` },
        },
        ...{ lead: null, inviterId: null, signupsOpen: true, now: new Date() },
      });
    const { creatorId: signedUp, code } = await signIn();
    expect(code).toBe(`NEW${id}`);
    expect(await tierOf(signedUp)).toBe('limited');
    const soon = () => new Date(Date.now() + 5000);
    expect(await due(soon())).toEqual([id]);
    expect(await settle(id, { lastVideoAt: new Date(), at: soon() })).toBe('full');
    expect(await tierOf(signedUp)).toBe('full');
    // Signing in again changes nothing about it.
    await signIn();
    expect(await rowOf(id)).toEqual({ due: null, waiting: null });
    expect(await tierOf(signedUp)).toBe('full');
  });

  it('is asked about for the channels there were before (0059)', async () => {
    const id = await prove();
    await db.sql`
      ALTER TABLE channels DROP COLUMN tier_due_at, DROP COLUMN tier_waiting_since
    `;
    await db.sql.unsafe(readFileSync(join(MIGRATIONS_DIR, '0059_channel_tiers.sql'), 'utf8'));
    expect(await due(new Date(Date.now() + 5000))).toEqual([id]);
  });

  it('becomes full with a video the platform shows, and is not asked about again', async () => {
    const id = await prove();
    expect(await settle(id, { lastVideoAt: days(-59) })).toBe('full');
    expect(await tierOf()).toBe('full');
    expect(await rowOf(id)).toEqual({ due: null, waiting: null });
    expect(await due(days(400))).toEqual([]);
  });

  it('stays limited for a young channel, and for a quiet one that hides nothing', async () => {
    const young = await prove();
    expect(await settle(young, { madeAt: days(-29), lastVideoAt: NOW })).toBe('limited');
    const quiet = await prove({ platform: 'youtube' });
    const look = { platform: 'youtube', lastVideoAt: days(-61), showsAll: true } as const;
    expect(await settle(quiet, look)).toBe('limited');
    expect(await tierOf()).toBe('limited');
    for (const id of [young, quiet]) expect(await rowOf(id)).toEqual({ due: null, waiting: null });
  });

  it('is asked about daily while it cannot be told, until 60 days are over', async () => {
    const id = await prove();
    expect(await settle(id)).toBe('open');
    expect(await tierOf()).toBe('limited');
    expect(await rowOf(id)).toEqual({ due: days(1), waiting: null });
    expect(await due(later(24 * HOUR - 1))).toEqual([]);
    expect(await due(days(1))).toEqual([id]);
    expect(await settle(id, { at: days(59.9) })).toBe('open');
    expect(await settle(id, { at: days(61) })).toBe('limited');
    expect(await due(days(400))).toEqual([]);
  });

  describe('goes by the streams we have seen as well', () => {
    const status = (platform: string, isLive: boolean, since: Date, of = creatorId) => sql`
      INSERT INTO live_status (creator_id, platform, is_live, since, updated_at)
      VALUES (${of}, ${platform}, ${isLive}, ${since}, ${since})
      ON CONFLICT (creator_id, platform) DO UPDATE
        SET is_live = EXCLUDED.is_live, since = EXCLUDED.since, updated_at = EXCLUDED.updated_at
    `;

    it('one that is on, and one that ended within 60 days', async () => {
      await status('twitch', true, days(-70));
      expect(await settle(await prove())).toBe('full');
      creatorId = await newCreator();
      const id = await prove();
      await status('twitch', false, days(-61));
      expect(await settle(id)).toBe('open');
      await status('twitch', false, days(-59));
      expect(await settle(id, { at: days(1) })).toBe('full');
    });

    it('whichever is later, the last video or the last stream', async () => {
      await status('twitch', false, days(-1));
      expect(await settle(await prove(), { lastVideoAt: days(-61) })).toBe('full');
      creatorId = await newCreator();
      await status('twitch', false, days(-61));
      expect(await settle(await prove(), { lastVideoAt: days(-1) })).toBe('full');
    });

    it('not one of somebody else, or on the other platform', async () => {
      await status('twitch', true, NOW, await newCreator());
      await status('youtube', true, NOW);
      expect(await settle(await prove())).toBe('open');
    });

    it('on YouTube only one that is on: word of any change to a video sets the time', async () => {
      const look = { platform: 'youtube', showsAll: true } as const;
      await status('youtube', false, NOW);
      expect(await settle(await prove({ platform: 'youtube' }), look)).toBe('limited');
      await status('youtube', true, NOW);
      expect(await settle(await prove({ platform: 'youtube' }), look)).toBe('full');
    });
  });

  describe('is not full with a sign of fraud', () => {
    let founderId: string;
    beforeAll(async () => {
      const invite = { email: 'ada@example.test', now: days(-1) };
      ({ userId: founderId } = await issueConsoleInvite(db.sql, invite));
    });
    const flag = (subject: string) =>
      openQueueItem(sql, {
        ...{ kind: 'fraud_flag', subject, now: NOW },
        evidence: { summary: 'Typed codes far from any stream', facts: [] },
      });
    const decide = (id: string, decision: 'release' | 'confirm') =>
      decideQueueItem(sql, id, { founderId, decision, reason: 'Looked at it', now: NOW });
    const active = { lastVideoAt: NOW };
    const newCode = async (of = creatorId) => {
      const [code] = await sql<{ id: string }[]>`
        INSERT INTO creator_codes (code, creator_id) VALUES (${`T${newId()}`}, ${of}) RETURNING id
      `;
      return code?.id ?? '';
    };

    it.each(['creator', 'code'])('about the %s, until a founder says it is none', async (kind) => {
      const id = await prove();
      const { id: item } = await flag(
        `${kind}:${kind === 'creator' ? creatorId : await newCode()}`,
      );
      expect(await settle(id, active)).toBe('open');
      expect(await tierOf()).toBe('limited');
      await decide(item, 'release');
      expect(await settle(id, { lastVideoAt: days(1), at: days(1) })).toBe('full');
      expect(await tierOf()).toBe('full');
    });

    it('nor once it is confirmed, however long ago', async () => {
      const id = await prove();
      await decide((await flag(`creator:${creatorId}`)).id, 'confirm');
      expect(await settle(id, active)).toBe('open');
      expect(await settle(id, { lastVideoAt: days(60), at: days(60) })).toBe('limited');
      expect(await tierOf()).toBe('limited');
    });

    it('nor while the account is suspended', async () => {
      const id = await prove();
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
      expect(await settle(id, active)).toBe('open');
      await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
      expect(await settle(id, { ...active, at: days(1) })).toBe('full');
    });

    it('and is with one about another streamer, or about one order', async () => {
      const other = await newCreator();
      await flag(`creator:${other}`);
      await flag(`code:${await newCode(other)}`);
      await flag(`order:${creatorId}`);
      expect(await settle(await prove(), active)).toBe('full');
    });
  });

  it('is never lowered: another channel can only raise it', async () => {
    const first = await prove();
    const second = await prove({ platform: 'youtube' });
    const young = { madeAt: days(-2), lastVideoAt: NOW };
    expect(await settle(first, young)).toBe('limited');
    expect(await settle(second, { platform: 'youtube', lastVideoAt: NOW })).toBe('full');
    const third = await prove({ platform: 'youtube' });
    // There is nothing left to ask, and an answer that comes all the same changes nothing.
    expect(await due(NOW, 'youtube')).toEqual([]);
    expect(await settle(third, { ...young, platform: 'youtube' })).toBe('limited');
    expect(await tierOf()).toBe('full');
  });

  it('is asked of the right platform, for so many at a time, the longest due first', async () => {
    const ids = [];
    for (const n of [2, 3, 1]) ids.push(await prove({ at: later(-n * HOUR) }));
    const onYouTube = await prove({ platform: 'youtube', at: later(-HOUR) });
    expect(await due(NOW)).toEqual([ids[1], ids[0], ids[2]]);
    expect(await due(NOW, 'twitch', 2)).toEqual([ids[1], ids[0]]);
    expect(await due(NOW, 'youtube')).toEqual([onYouTube]);
    expect(await due(later(-2 * HOUR - 1))).toEqual([ids[1]]);
  });

  it('is left alone once the account is closed, or the channel is gone', async () => {
    const [closed, gone] = [await prove(), await prove({ of: await newCreator() })];
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    await sql`DELETE FROM channels WHERE platform_channel_id = ${gone}`;
    expect(await due(NOW)).toEqual([]);
    for (const id of [closed, gone]) expect(await settle(id, { lastVideoAt: NOW })).toBeNull();
    expect(await tierOf()).toBe('limited');
  });

  it('is settled once when two runs ask at the same time', async () => {
    const id = await prove();
    // Both have asked, and wait for the streamer, whom a sign-in holds.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = () => {};
    const holds = new Promise<void>((resolve) => (holding = resolve));
    const signIn = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      holding();
      await held;
    });
    await holds;
    const runs = [settle(id, { lastVideoAt: NOW }), settle(id)];
    await expect
      .poll(async () => {
        const [row] = await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `;
        return row?.n;
      })
      .toBe(2);
    release();
    await signIn;
    const verdicts = await Promise.all(runs);
    expect(verdicts.filter((verdict) => verdict === null)).toHaveLength(1);
  });

  describe('while the platform does not answer', () => {
    const MINUTE = 60_000;
    const unanswered = (channelIds: string[], at: Date) =>
      tierUnanswered(sql, { platform: 'twitch', channelIds, at });

    it('is asked again after a minute, then ever later, and hourly in the end', async () => {
      const id = await prove();
      const tries: number[] = [];
      for (let minute = 0; minute <= 330; minute += 1) {
        const at = later(minute * MINUTE);
        if ((await due(at)).length === 0) continue;
        tries.push(minute);
        await unanswered([id], at);
      }
      expect(tries).toEqual([0, 1, 2, 3, 5, 8, 12, 18, 27, 41, 62, 93, 140, 200, 260, 320]);
      expect(await rowOf(id)).toEqual({ due: later(380 * MINUTE), waiting: NOW });
      expect(await tierOf()).toBe('limited');
      // The answer ends the waiting, whatever it is.
      expect(await settle(id, { at: days(2) })).toBe('open');
      expect(await rowOf(id)).toEqual({ due: days(3), waiting: null });
    });

    it('changes nothing for channels it was not about, or that are settled', async () => {
      const [asked, other, settled] = [await prove(), await prove(), await prove()];
      const onYouTube = await prove({ platform: 'youtube', id: asked });
      await settle(settled, { lastVideoAt: NOW });
      await unanswered([asked, settled], NOW);
      expect(await rowOf(other)).toEqual({ due: NOW, waiting: null });
      expect(await rowOf(settled)).toEqual({ due: null, waiting: null });
      const nobodyAsks = sql`
        UPDATE channels SET tier_waiting_since = now() WHERE platform_channel_id = ${settled}
      `;
      await expect(nobodyAsks).rejects.toThrow(/channels_tier_waiting/);
      expect(await due(NOW, 'youtube')).toEqual([]);
      const rows = await db.sql`
        SELECT platform, tier_waiting_since AS waiting FROM channels
        WHERE platform_channel_id = ${onYouTube} ORDER BY platform
      `;
      expect([...rows]).toEqual([
        { platform: 'twitch', waiting: NOW },
        { platform: 'youtube', waiting: null },
      ]);
    });

    it('counts the streamers who wait, and since when', async () => {
      const waiting = (before: Date) => tiersWaiting(sql, { platform: 'twitch', before });
      expect(await waiting(NOW)).toEqual({ waiting: 0, since: null });
      const both = [await prove({ at: days(-3) }), await prove({ at: days(-3) })];
      const [full, closed] = [await newCreator(), await newCreator()];
      const others = [];
      for (const of of [full, closed]) others.push(await prove({ of, at: days(-3) }));
      await unanswered([...both, ...others], days(-2));
      expect(await waiting(days(-1))).toEqual({ waiting: 3, since: days(-2) });
      await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${full}`;
      await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed}`;
      expect(await waiting(days(-2))).toEqual({ waiting: 0, since: null });
      expect(await waiting(days(-1))).toEqual({ waiting: 1, since: days(-2) });
      expect(await tiersWaiting(sql, { platform: 'youtube', before: NOW })).toEqual({
        ...{ waiting: 0, since: null },
      });
    });
  });
});
