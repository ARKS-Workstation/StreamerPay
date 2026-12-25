import { migrate, watchTwitchChannel } from '@sp/db';
import { twitchHelix } from '@sp/integrations';
import { TwitchStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { countFollowers } from './followers';

const NOW = new Date('2027-02-01T12:23:00Z');
const days = (count: number) => new Date(NOW.getTime() + count * 86_400_000);

describe('counting who follows a creator’s Twitch channel (plan 9.1, P35)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let twitch: TwitchStandIn;
  let made = 0;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`DELETE FROM channels`;
    twitch = new TwitchStandIn();
  });

  const count = (at = NOW) =>
    countFollowers({ sql, helix: twitchHelix(twitch.settings), clock: () => at });
  /** Creators of the full tier whose channels Twitch says so many follow. */
  const streamers = async (...followers: number[]) => {
    const ids: string[] = [];
    for (const number of followers) {
      made += 1;
      const id = String(620_000 + made);
      const email = `followed${made}@example.test`;
      const [creator] = await db.sql<{ id: string }[]>`
        WITH u AS (
          INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
        )
        INSERT INTO creators (user_id, handle, tier)
        SELECT id, ${`followed_${made}`}, 'full' FROM u RETURNING id
      `;
      const creatorId = creator?.id ?? '';
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        VALUES (${creatorId}, 'twitch', ${id}, 'Followed', 'oauth')
      `;
      await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId: id, now: NOW }));
      twitch.accounts.set(id, { createdAt: days(-900), followers: number });
      ids.push(id);
    }
    return ids;
  };
  const kept = async () => {
    const rows = await db.sql<{ followers: number | null; at: Date | null }[]>`
      SELECT followers, followers_at AS at FROM channels ORDER BY platform_channel_id
    `;
    return rows.map(({ followers, at }) => [followers, at]);
  };

  it('asks once a week, one call for each channel', async () => {
    const ids = await streamers(1240, 0);
    expect(await count()).toEqual({ counted: 2, unanswered: 0 });
    expect(twitch.calls).toEqual(ids.map(() => 'GET channels/followers'));
    expect(await kept()).toEqual([
      [1240, NOW],
      [0, NOW],
    ]);
    expect(await count(days(6))).toEqual({ counted: 0, unanswered: 0 });
    expect(twitch.calls).toHaveLength(2);
    twitch.accounts.set(ids[1] ?? '', { createdAt: days(-900), followers: 51 });
    expect(await count(days(7))).toEqual({ counted: 2, unanswered: 0 });
    expect(await kept()).toEqual([
      [1240, days(7)],
      [51, days(7)],
    ]);
  });

  it('keeps what it knows of a channel without an answer, and asks the next day', async () => {
    const [gone = ''] = await streamers(800, 900);
    await count();
    // Twitch closed one of the two accounts.
    twitch.accounts.delete(gone);
    expect(await count(days(8))).toEqual({ counted: 1, unanswered: 1 });
    expect(await kept()).toEqual([
      [800, days(2)],
      [900, days(8)],
    ]);
    expect(await count(days(8.9))).toEqual({ counted: 0, unanswered: 0 });
    expect(await count(days(9))).toEqual({ counted: 0, unanswered: 1 });
  });

  it('stops when Twitch has had enough of our calls, and goes on at the next run', async () => {
    await streamers(1, 2, 3, 4, 5, 6, 7, 8);
    const helix = twitchHelix({ ...twitch.settings, sleep: () => Promise.resolve() });
    twitch.fail(429, /followers/, 100);
    const { counted, unanswered } = await countFollowers({ sql, helix, clock: () => NOW });
    expect(counted).toBe(0);
    // Those under way, and no more of the eight.
    expect(unanswered).toBeLessThanOrEqual(5);
    twitch.recover();
    expect((await count(days(0.1))).counted).toBe(8 - unanswered);
    expect((await count(days(1))).counted).toBe(unanswered);
    expect((await kept()).every(([followers]) => followers !== null)).toBe(true);
  });

  it('fails when an answer could not be put down, once it has asked about the others', async () => {
    const ids = await streamers(10, 20);
    const asked: string[] = [];
    // More than the column holds: nothing Twitch would say, and not its fault.
    const followers = (id: string) => Promise.resolve(asked.push(id) * 3_000_000_000);
    const counting = countFollowers({ sql, helix: { followers }, clock: () => NOW });
    await expect(counting).rejects.toThrow(/integer/);
    expect(asked.sort()).toEqual(ids);
    expect((await kept()).map(([number]) => number)).toEqual([null, null]);
  });
});
