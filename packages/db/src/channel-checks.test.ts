import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CHANNEL_CHECK_DAYS,
  dropChannelCheck,
  openChannelCheck,
  proveCheckedChannel,
  pruneChannelChecks,
  startChannelCheck,
  type ChannelCheck,
  type CheckedChannel,
} from './channel-checks';
import { creatorChannels } from './channels';
import { signInCreator } from './sign-in';
import { moveCodeAway, useMigratedDatabase } from './test-helpers';

/** The YouTube channel check (plan 9.1, T35) on a real database, as the app role. */
describe('the YouTube channel check', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
  let n = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** A creator who signed in with Google and has proved no channel. */
  async function creator(): Promise<string> {
    n += 1;
    const made = await signInCreator(app, {
      provider: 'google',
      subject: `g${n}`,
      email: `tuber${n}@example.com`,
      scopes: ['openid'],
      channel: null,
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
    });
    return made.creatorId;
  }
  function channel(over: Partial<CheckedChannel> = {}): CheckedChannel {
    n += 1;
    return {
      platformChannelId: `UC${String(n).padStart(22, '0')}`,
      name: `tube_${n}`,
      displayName: `Tube ${n}`,
      avatarUrl: 'https://yt3.ggpht.com/a',
      ...over,
    };
  }
  async function opened(creatorId: string, on: CheckedChannel): Promise<ChannelCheck> {
    const started = await startChannelCheck(app, { creatorId, channel: on, now: NOW });
    if (started.status !== 'open') throw new Error(started.status);
    return started.check;
  }

  it('gives a code for the channel, and the same one when it is pasted again', async () => {
    const id = await creator();
    const mine = channel();
    const check = await opened(id, mine);
    expect(check).toMatchObject({ ...mine, expiresAt: later(CHANNEL_CHECK_DAYS) });
    expect(check.code).toMatch(/^SP-[A-Z2-9]{4}$/);
    expect(await opened(id, mine)).toEqual(check);
    expect(await openChannelCheck(app, id, NOW)).toEqual(check);
    // Another channel replaces it, with a code of its own.
    const other = await opened(id, channel());
    expect(other.id).not.toBe(check.id);
    expect(await openChannelCheck(app, id, NOW)).toEqual(other);
    await dropChannelCheck(app, id);
    expect(await openChannelCheck(app, id, NOW)).toBeNull();
  });

  it('never gives two people the same code for one channel', async () => {
    const wanted = channel();
    const codes = ['SP-AAAA', 'SP-AAAA', 'SP-BBBB'];
    const newCode = () => codes.shift() ?? 'SP-CCCC';
    const one = await startChannelCheck(app, {
      creatorId: await creator(),
      channel: wanted,
      now: NOW,
      newCode,
    });
    const two = await startChannelCheck(app, {
      creatorId: await creator(),
      channel: wanted,
      now: NOW,
      newCode,
    });
    expect([one, two].map((s) => (s.status === 'open' ? s.check.code : s.status))).toEqual([
      'SP-AAAA',
      'SP-BBBB',
    ]);
  });

  it('makes a proved channel theirs, names them, and gives them their code, once', async () => {
    const id = await creator();
    const mine = channel({ name: 'Maya.Plays' });
    const check = await opened(id, mine);
    // YouTube's words at the moment of proof are the ones kept.
    const seen = { ...mine, displayName: 'Maya, renamed', avatarUrl: null };
    expect(
      await proveCheckedChannel(app, { creatorId: id, checkId: check.id, seen, now: NOW }),
    ).toEqual({ status: 'verified', code: 'MAYA_PLAYS' });
    const [row] = await db.sql`
      SELECT c.handle, ch.platform, ch.platform_channel_id, ch.display_name, ch.avatar_url,
             ch.verified_via, ch.verified_at, cc.code, cc.is_primary,
             (SELECT count(*)::int FROM channel_checks k WHERE k.creator_id = c.id) AS checks,
             (SELECT count(*)::int FROM funnel_events f
              WHERE f.subject_id = c.id AND f.event = 'creator.code_issued') AS sign_ups
      FROM creators c JOIN channels ch ON ch.creator_id = c.id
      JOIN creator_codes cc ON cc.creator_id = c.id
      WHERE c.id = ${id}
    `;
    expect(row).toEqual({
      handle: 'maya_plays',
      platform: 'youtube',
      platform_channel_id: mine.platformChannelId,
      display_name: 'Maya, renamed',
      avatar_url: null,
      verified_via: 'description_code',
      verified_at: NOW,
      code: 'MAYA_PLAYS',
      is_primary: true,
      checks: 0,
      sign_ups: 1,
    });
    // The check is used up; the channel is now simply theirs.
    expect(
      await proveCheckedChannel(app, { creatorId: id, checkId: check.id, seen, now: NOW }),
    ).toEqual({ status: 'gone' });
    expect(await startChannelCheck(app, { creatorId: id, channel: mine, now: NOW })).toEqual({
      status: 'yours',
    });
  });

  it('gives one whose code a founder moved a new one, for the channel that is theirs', async () => {
    const id = await creator();
    const mine = channel();
    const check = await opened(id, mine);
    const proved = await proveCheckedChannel(app, {
      creatorId: id,
      checkId: check.id,
      seen: mine,
      now: NOW,
    });
    if (proved.status !== 'verified') throw new Error(proved.status);
    const codes = () => db.sql`SELECT code FROM creator_codes WHERE creator_id = ${id}`;
    const again = () => startChannelCheck(app, { creatorId: id, channel: mine, now: NOW });
    expect(await again()).toEqual({ status: 'yours' });
    expect(await codes()).toEqual([{ code: proved.code }]);

    await moveCodeAway(db.sql, proved.code);
    expect(await codes()).toEqual([]);
    expect(await again()).toEqual({ status: 'yours' });
    expect(await codes()).toEqual([{ code: expect.stringMatching(/^Y[0-9]{5}$/) as string }]);
  });

  it('adds a channel to a creator who has one on Twitch, who keep their name and code', async () => {
    const twitch = await signInCreator(app, {
      provider: 'twitch',
      subject: 'both-1',
      email: 'both@example.com',
      scopes: [],
      channel: {
        platform: 'twitch',
        platformChannelId: 'both-1',
        displayName: 'Both',
        name: 'both_ways',
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
    });
    const mine = channel({ name: 'other.name' });
    const check = await opened(twitch.creatorId, mine);
    expect(
      await proveCheckedChannel(app, {
        creatorId: twitch.creatorId,
        checkId: check.id,
        seen: mine,
        now: NOW,
      }),
    ).toEqual({ status: 'verified', code: 'BOTH_WAYS' });
    const [kept] = await db.sql`SELECT handle FROM creators WHERE id = ${twitch.creatorId}`;
    expect(kept).toEqual({ handle: 'both_ways' });
    expect(await creatorChannels(app, twitch.creatorId)).toMatchObject([
      { platform: 'twitch', login: 'both_ways' },
      { platform: 'youtube', login: null, displayName: mine.displayName },
    ]);
  });

  it('proves nothing with another creator’s check, another channel, or one that ended', async () => {
    const [a, b] = [await creator(), await creator()];
    const mine = channel();
    const check = await opened(a, mine);
    const prove = (creatorId: string, seen: CheckedChannel, now: Date) =>
      proveCheckedChannel(app, { creatorId, checkId: check.id, seen, now });
    expect(await prove(b, mine, NOW)).toEqual({ status: 'gone' });
    expect(await prove(a, channel(), NOW)).toEqual({ status: 'gone' });
    expect(await prove(a, mine, later(CHANNEL_CHECK_DAYS))).toEqual({ status: 'gone' });
    expect(await openChannelCheck(app, a, later(CHANNEL_CHECK_DAYS))).toBeNull();
    const [none] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM channels WHERE platform_channel_id = ${mine.platformChannelId}
    `;
    expect(none?.n).toBe(0);
  });

  it('gives a channel to one of two people who prove it at once, and undoes the other whole', async () => {
    const [a, b] = [await creator(), await creator()];
    const wanted = channel({ name: 'both_want_this' });
    const [ca, cb] = [await opened(a, wanted), await opened(b, wanted)];
    const results = await Promise.all([
      proveCheckedChannel(app, { creatorId: a, checkId: ca.id, seen: wanted, now: NOW }),
      proveCheckedChannel(app, { creatorId: b, checkId: cb.id, seen: wanted, now: NOW }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['taken', 'verified']);
    const loser = results[0]?.status === 'taken' ? a : b;
    const [left] = await db.sql<{ codes: number; handle: string }[]>`
      SELECT handle, (SELECT count(*)::int FROM creator_codes WHERE creator_id = c.id) AS codes
      FROM creators c WHERE id = ${loser}
    `;
    // Their neutral handle and no code, as before.
    expect(left?.codes).toBe(0);
    expect(left?.handle).toMatch(/^y[0-9]{5}/);
    expect(await startChannelCheck(app, { creatorId: loser, channel: wanted, now: NOW })).toEqual({
      status: 'taken',
    });
  });

  it('opens one check for a double press', async () => {
    const id = await creator();
    const mine = channel();
    const both = await Promise.all([opened(id, mine), opened(id, mine)]);
    expect(both[0]).toEqual(both[1]);
  });

  it('deletes checks that ended, and what they held of the channel', async () => {
    const id = await creator();
    const check = await opened(id, channel());
    const before = later(CHANNEL_CHECK_DAYS - 1);
    await pruneChannelChecks(app, before);
    expect(await openChannelCheck(app, id, before)).toEqual(check);
    expect(await pruneChannelChecks(app, later(CHANNEL_CHECK_DAYS))).toBeGreaterThan(0);
    const [left] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM channel_checks`;
    expect(left?.n).toBe(0);
  });
});
