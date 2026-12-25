import { Writable } from 'node:stream';

import { createAlerter, migrate, signInCreator, type Incident } from '@sp/db';
import { createLogger } from '@sp/domain';
import { TwitchApiError, twitchHelix, TwitchRateLimitedError, youTubeApi } from '@sp/integrations';
import { TwitchStandIn, YouTubeStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { tablesHolding } from './replay';
import {
  assignTiers,
  tierJob,
  twitchTiers,
  youTubeTiers,
  type TierDeps,
  type TierSource,
} from './tiers';

const MINUTE = 60_000;
const DAY = 1440;
const NOTHING = { full: 0, limited: 0, open: 0, unanswered: 0, lastError: null };

/** A new streamer's channel, as its platform has it. */
interface Channel {
  createdAt: Date;
  videosAt: Date[];
}

describe('the tier of new streamers (plan 9.2, P14)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let twitch: TwitchStandIn;
  let youTube: YouTubeStandIn;
  /** When this test began: the database's own clock says when a channel was first due. */
  let start: Date;
  let now: Date;
  let made = 0;
  const told: Incident[] = [];
  const lines: string[] = [];
  const log = createLogger(
    { level: 'debug' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM channels`;
    await db.sql`DELETE FROM alert_incidents`;
    twitch = new TwitchStandIn();
    youTube = new YouTubeStandIn();
    start = new Date();
    for (const record of [told, lines]) record.length = 0;
  });

  const minutes = (n: number) => new Date(start.getTime() + n * MINUTE);
  const days = (n: number) => minutes(n * DAY);
  const aged = (createdAt: number, ...videosAt: number[]): Channel => ({
    createdAt: days(createdAt),
    videosAt: videosAt.map(days),
  });
  /** A channel that is years old and was busy last week. */
  const regular = () => aged(-900, -400, -7, -30);

  /** Everything that differs between the two platforms. */
  const PLATFORMS = {
    twitch: {
      id: (n: number) => String(730_000_000 + n),
      put: (id: string, { createdAt, videosAt }: Channel) => {
        twitch.accounts.set(id, { createdAt, videosAt });
      },
      source: () => twitchTiers(twitchHelix(twitch.settings)),
      /** From now on nothing gets an answer. */
      silence: () => twitch.fail(503, /./, 1000),
      recover: () => twitch.recover(),
      calls: () => twitch.calls,
    },
    youtube: {
      id: (n: number) => `UC${String(n).padStart(22, 't')}`,
      put: (id: string, { createdAt, videosAt }: Channel) => {
        youTube.channels.set(id, { createdAt });
        videosAt.forEach((publishedAt, i) => {
          youTube.videos.set(`${id.slice(-9)}${String(i).padStart(2, '0')}`, {
            ...{ channelId: id, title: 'Slow Sunday', publishedAt },
          });
        });
      },
      source: () => youTubeTiers(youTubeApi(youTube.settings)),
      silence: () => youTube.fail(503, 1000),
      recover: () => youTube.recover(),
      calls: () => youTube.calls,
    },
  };
  type Platform = keyof typeof PLATFORMS;

  /** Somebody signs up with this channel. */
  const signUp = async (platform: Platform, channel: Channel | null) => {
    made += 1;
    const id = PLATFORMS[platform].id(made);
    if (channel) PLATFORMS[platform].put(id, channel);
    const { creatorId, code } = await signInCreator(sql, {
      provider: platform === 'twitch' ? 'twitch' : 'google',
      ...{ subject: `subject-${id}`, email: `new${made}@example.test`, scopes: [] },
      channel: {
        ...{ platform, platformChannelId: id },
        ...{ displayName: `Newcomer${made}`, name: `newcomer${made}` },
      },
      ...{ lead: null, inviterId: null, signupsOpen: true, now: new Date() },
    });
    return { id, creatorId, code };
  };
  const tierOf = async ({ creatorId }: { creatorId: string }) => {
    const [row] = await db.sql<{ tier: string }[]>`
      SELECT tier FROM creators WHERE id = ${creatorId}
    `;
    return row?.tier;
  };
  /** Asks about whoever is due at this minute. */
  const ask = (platform: Platform, minute = 1, given: Partial<TierDeps> = {}) => {
    now = minutes(minute);
    const source = PLATFORMS[platform].source();
    return assignTiers({ sql, source, clock: () => now, ...given });
  };
  /** Runs the job at this minute. */
  const run = async (platform: Platform, minute = 1, source?: TierSource) => {
    now = minutes(minute);
    const clock = () => now;
    const notify = (incident: Incident) => {
      told.push(incident);
      return Promise.resolve();
    };
    const alerter = createAlerter(sql, notify, { clock });
    const job = tierJob({ sql, source: source ?? PLATFORMS[platform].source(), alerter, clock });
    await job.handler({}, { log } as unknown as JobContext);
  };

  describe.each(['twitch', 'youtube'] as const)('on %s', (platform) => {
    const { silence, recover, calls } = PLATFORMS[platform];

    it('is full for an old and active channel, and limited for a young one', async () => {
      const cases: [Channel, string][] = [
        [regular(), 'full'],
        [aged(-31, -1), 'full'],
        [aged(-900, -59.9), 'full'],
        [aged(-29, -1), 'limited'],
        [aged(-900, -61), 'limited'],
        [aged(-900), 'limited'],
        [aged(-1), 'limited'],
      ];
      const streamers = [];
      for (const [channel] of cases) streamers.push(await signUp(platform, channel));
      const result = await ask(platform);
      for (const [n, [, tier]] of cases.entries()) {
        const streamer = streamers[n];
        expect(streamer && (await tierOf(streamer)), `case ${n}`).toBe(tier);
      }
      // Twitch may be keeping quiet about streams; YouTube shows all there is.
      const quiet = platform === 'twitch' ? { limited: 2, open: 2 } : { limited: 4, open: 0 };
      expect(result).toEqual({ ...NOTHING, full: 3, ...quiet });
    });

    it('never holds up a sign-up: they are limited while there is no answer', async () => {
      silence();
      const streamer = await signUp(platform, regular());
      expect(calls()).toEqual([]);
      expect(streamer.code).toBe(`NEWCOMER${made}`);
      expect(await tierOf(streamer)).toBe('limited');
      for (let minute = 1; minute <= 60; minute += 1) await run(platform, minute);
      expect(await tierOf(streamer)).toBe('limited');
      expect(told).toEqual([]);
      recover();
      // At most an hour later.
      for (let minute = 61; minute <= 121; minute += 10) await run(platform, minute);
      expect(await tierOf(streamer)).toBe('full');
    });

    it('asks once for fifty channels, and once for each, the longest waiting first', async () => {
      const streamers = [];
      for (let i = 0; i < 52; i += 1) streamers.push(await signUp(platform, regular()));
      expect(await ask(platform)).toEqual({ ...NOTHING, full: 50 });
      expect(calls()).toHaveLength(51);
      expect(await Promise.all(streamers.slice(49, 51).map(tierOf))).toEqual(['full', 'limited']);
      expect(await ask(platform, 2)).toEqual({ ...NOTHING, full: 2 });
      expect(await ask(platform, 3)).toEqual(NOTHING);
      expect(calls()).toHaveLength(54);
    });

    it('tells the founders once after a day without an answer, until there is one', async () => {
      const streamer = await signUp(platform, regular());
      silence();
      for (let minute = 1; minute <= DAY; minute += 30) await run(platform, minute);
      expect(told).toEqual([]);
      for (let minute = DAY + 2; minute <= DAY + 122; minute += 30) await run(platform, minute);
      expect(told).toMatchObject([
        {
          key: `tier_unanswered:${platform}`,
          title: expect.stringMatching(/^(Twitch|YouTube) has not answered for a day/),
          detail: {
            ...{ streamers: 1, since: minutes(1).toISOString() },
            error: expect.stringMatching(/did not (give|answer)/),
          },
        },
      ]);
      const open = () => db.sql`SELECT key FROM alert_incidents WHERE cleared_at IS NULL`;
      // Runs in which nobody was due do not end it.
      await run(platform, DAY + 123);
      expect(await open()).toHaveLength(1);
      recover();
      await run(platform, DAY + 300);
      expect(await tierOf(streamer)).toBe('full');
      expect(await open()).toHaveLength(0);
      expect(told).toHaveLength(1);
    });

    it('asks daily about a channel it does not show, for as long as that may change', async () => {
      const streamer = await signUp(platform, null);
      expect(await ask(platform)).toEqual({ ...NOTHING, open: 1 });
      expect(await ask(platform, DAY)).toEqual(NOTHING);
      expect(await ask(platform, DAY + 1)).toEqual({ ...NOTHING, open: 1 });
      PLATFORMS[platform].put(streamer.id, regular());
      expect(await ask(platform, 2 * DAY + 1)).toEqual({ ...NOTHING, full: 1 });
      expect(await tierOf(streamer)).toBe('full');
    });

    it('keeps nothing of what it was told, and names nobody in the log', async () => {
      const [young, busy] = [aged(-3.25, -1.5), regular()];
      const streamers = [await signUp(platform, young), await signUp(platform, busy)];
      await signUp(platform, null);
      await run(platform);
      silence();
      const waiting = await signUp(platform, regular());
      await run(platform, 2);
      // As PostgreSQL would write them, to the minute.
      const times = [young, busy].flatMap(({ createdAt, videosAt }) =>
        [createdAt, ...videosAt].map((at) => at.toISOString().slice(0, 16).replace('T', ' ')),
      );
      expect(await tablesHolding(db.sql, times)).toEqual([]);
      // The search does find a time that is kept.
      const [proved] = await db.sql<{ at: Date }[]>`SELECT min(verified_at) AS at FROM channels`;
      const known = (proved?.at ?? start).toISOString().slice(0, 16).replace('T', ' ');
      expect(await tablesHolding(db.sql, [known])).toContain('public.channels');
      const logged = lines.join('');
      expect(logged).toContain('"full":1,"limited":1,"open":1,"unanswered":0');
      expect(logged).toContain('"unanswered":1');
      for (const { id, creatorId } of [...streamers, waiting]) {
        for (const word of [id, creatorId]) expect(logged).not.toContain(word);
      }
      expect(logged).not.toMatch(/newcomer/i);
    });
  });

  it('makes a Twitch streamer full with the first stream we see', async () => {
    const streamer = await signUp('twitch', aged(-900));
    await ask('twitch');
    expect(await tierOf(streamer)).toBe('limited');
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since, updated_at)
      VALUES (${streamer.creatorId}, 'twitch', false, ${minutes(300)}, ${minutes(300)})
    `;
    expect(await ask('twitch', DAY + 1)).toEqual({ ...NOTHING, full: 1 });
    expect(await tierOf(streamer)).toBe('full');
  });

  /** Twitch, with a failure for one channel whenever its videos are asked for. */
  const failingFor = (odd: string | undefined, error: Error): TierSource => {
    const helix = twitchHelix(twitch.settings);
    return twitchTiers({
      users: (who, options) => helix.users(who, options),
      latestVideoAt: (id, options) =>
        id === odd ? Promise.reject(error) : helix.latestVideoAt(id, options),
    });
  };

  it('waits with one channel when that is all that fails', async () => {
    for (let i = 0; i < 4; i += 1) await signUp('twitch', regular());
    const lastError = 'Twitch did not give the videos of a channel (HTTP 500)';
    const odd = [...twitch.accounts.keys()][2];
    const source = failingFor(odd, new TwitchApiError(lastError, 500));
    const result = await ask('twitch', 1, { source });
    expect(result).toEqual({ ...NOTHING, full: 3, unanswered: 1, lastError });
    expect(await ask('twitch', 2)).toEqual({ ...NOTHING, full: 1 });
  });

  it('stops asking as soon as the quota is used up, or the rate limit', async () => {
    for (let i = 0; i < 20; i += 1) await signUp('youtube', regular());
    const api = youTubeApi(youTube.settings);
    let asked = 0;
    const source = youTubeTiers({
      channels: (all, options) => api.channels(all, options),
      uploads: (id, options) => {
        asked += 1;
        if (asked === 1) youTube.fail('quotaExceeded');
        return api.uploads(id, options);
      },
    });
    // The four others that were being asked about get their answer, and the rest are still due.
    expect(await ask('youtube', 1, { source })).toMatchObject({ full: 4, unanswered: 1 });
    expect(await ask('youtube', 1)).toEqual({ ...NOTHING, full: 15 });
    expect(await ask('youtube', 2)).toEqual({ ...NOTHING, full: 1 });

    const first = await signUp('twitch', regular());
    for (let i = 0; i < 19; i += 1) await signUp('twitch', regular());
    const limited = failingFor(first.id, new TwitchRateLimitedError(minutes(2)));
    const result = await ask('twitch', 1, { source: limited });
    expect(result).toMatchObject({ full: 4, unanswered: 1 });
  });

  it('fails when it is at fault itself, after it has looked at the others', async () => {
    const streamers = [await signUp('twitch', regular())];
    for (let i = 0; i < 2; i += 1) streamers.push(await signUp('twitch', regular()));
    const source = failingFor(streamers[0]?.id, new TypeError('a mistake of ours'));
    await expect(run('twitch', 1, source)).rejects.toThrow('a mistake of ours');
    expect(await Promise.all(streamers.map(tierOf))).toEqual(['limited', 'full', 'full']);
    // Not at once again, or it would fail at every run.
    await run('twitch', 1, source);
    expect(await ask('twitch', 2)).toEqual({ ...NOTHING, full: 1 });
  });

  it('leaves what it does not reach as it is, when it is stopped or out of time', async () => {
    const streamer = await signUp('twitch', regular());
    now = minutes(1);
    const given = { sql, source: PLATFORMS.twitch.source(), clock: () => now };
    expect(await assignTiers(given, AbortSignal.abort())).toEqual(NOTHING);
    expect(await ask('twitch', 1, { budgetMs: 0 })).toEqual(NOTHING);
    const [row] = await db.sql`SELECT tier_waiting_since AS waiting FROM channels`;
    expect(row).toEqual({ waiting: null });
    expect(await ask('twitch', 1)).toEqual({ ...NOTHING, full: 1 });
    expect(await tierOf(streamer)).toBe('full');
  });
});
