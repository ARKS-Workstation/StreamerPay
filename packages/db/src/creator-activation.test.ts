import type { StreamSignal } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  checkEndedStreams,
  checkStreamLink,
  nextStreamLook,
  recordActivation,
} from './creator-activation';
import { watchTwitchChannel } from './eventsub';
import { dueFollowups, streamEnded, streamListed, twitchLiveStatus } from './streams';
import { recordReferralVoid, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** Minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);

/** What makes a streamer active on Twitch (plan 10.3, T37, P18), as the application role. */
describe('a streamer becomes active', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`DELETE FROM streams`;
  });

  const code = async (creatorId: string, primary = true) => {
    made += 1;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${`CODE${made}`}, ${creatorId}, ${primary}) RETURNING id
    `;
    return row?.id ?? '';
  };
  /** A streamer whose Twitch channel we watch. */
  const streamer = async () => {
    made += 1;
    const { creatorId } = await seedCreator(db.sql, `active_${made}`);
    const twitchUserId = String(500_000 + made);
    await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId, now: EVENING }));
    return { creatorId, twitchUserId, codeId: await code(creatorId) };
  };
  type Streamer = Awaited<ReturnType<typeof streamer>>;
  /** A stream of theirs from `from` to `to`, with what showed our game, and when. */
  const streamed = async (
    { twitchUserId }: Streamer,
    { from = 0, to = 90, seen = [['category', from]] as [StreamSignal, number][] } = {},
  ) => {
    made += 1;
    const id = `stream-${made}`;
    for (const [by, minute] of seen) {
      const listed = await streamListed(sql, {
        twitchUserId,
        stream: { id, startedAt: at(from) },
        seen: {
          title: 'Night one',
          match: { game: 'horror', reasons: [{ by, game: by === 'code' ? null : 'horror' }] },
          at: at(minute),
        },
        now: at(from + 1),
      });
      expect(listed).toBe('live');
    }
    const known = await twitchLiveStatus(sql, twitchUserId);
    if (!known) throw new Error('the channel is not watched');
    await streamEnded(sql, { twitchUserId, streamId: id, at: at(to), known, others: [] });
    const [row] = await db.sql<{ id: string }[]>`
      SELECT id FROM streams WHERE platform_stream_id = ${id}
    `;
    return row?.id ?? '';
  };
  const visited = async (codeId: string, minute: number, fromViewer = true) => {
    await sql`
      INSERT INTO visits (code_id, occurred_at, from_viewer)
      VALUES (${codeId}, date_trunc('minute', ${at(minute)}::timestamptz), ${fromViewer})
    `;
  };
  const asked = async (codeId: string, command: string, minute: number, verified = true) => {
    await sql`
      INSERT INTO command_hits (code_id, command, minute, count, verified)
      VALUES (${codeId}, ${command}, ${at(minute)}, 1, ${verified})
    `;
  };
  const look = (streamId: string, minute: number) =>
    checkStreamLink(sql, { streamId, now: at(minute) });
  const stateOf = async (creatorId: string) => {
    const [creator] = await db.sql<{ activatedAt: Date | null }[]>`
      SELECT activated_at AS "activatedAt" FROM creators WHERE id = ${creatorId}
    `;
    const events = await db.sql<{ event: string; at: Date; source: string }[]>`
      SELECT event, occurred_at AS at, source FROM funnel_events
      WHERE subject_id = ${creatorId} ORDER BY id
    `;
    return { since: creator?.activatedAt ?? null, events: [...events] };
  };
  const NOT_YET = { since: null, events: [] };
  const activeSince = (minute: number, source = 'activation_check') => ({
    since: at(minute),
    events: [{ event: 'creator.activated', at: at(minute), source }],
  });
  const linkOf = async (streamId: string) => {
    const [row] = await db.sql<{ status: string }[]>`
      SELECT link_status AS status FROM streams WHERE id = ${streamId}
    `;
    return row?.status;
  };

  it('with a viewer’s visit to their link on a stream of our game, since both were so', async () => {
    const one = await streamer();
    await visited(one.codeId, 31);
    await visited(one.codeId, 47);
    const streamId = await streamed(one);
    expect(await look(streamId, 90)).toEqual({ working: true, activated: true });
    expect(await stateOf(one.creatorId)).toEqual(activeSince(31));
    expect(await linkOf(streamId)).toBe('ok');
    // It is not looked at again.
    expect(await look(streamId, 200)).toBeNull();

    // They switched to our game an hour after the visit.
    const other = await streamer();
    await visited(other.codeId, 5);
    await streamed(other, { seen: [['category', 65]] });
    await checkEndedStreams(sql, at(90));
    expect(await stateOf(other.creatorId)).toEqual(activeSince(65));
  });

  it.each([
    ['the minute before the stream', -1, false],
    // The visit is on record as of the start of its minute.
    ['the minute the stream began in', 0, true],
    ['the end of the stream', 90, true],
    ['two hours after it', 210, true],
    ['a minute later', 211, false],
  ])('or not, by a visit in %s', async (_when, minute, counts) => {
    const one = await streamer();
    await visited(one.codeId, minute);
    const streamId = await streamed(one, { from: 0.4 });
    expect(await look(streamId, 212)).toEqual({ working: counts, activated: counts });
    expect(await linkOf(streamId)).toBe(counts ? 'ok' : 'unknown');
    // Not before the stream itself.
    const since = minute === 0 ? 0.4 : minute;
    expect(await stateOf(one.creatorId)).toEqual(counts ? activeSince(since) : NOT_YET);
  });

  it('through any code of theirs, and by nobody’s visit but a viewer’s to them', async () => {
    const [one, stranger] = [await streamer(), await streamer()];
    const second = await code(one.creatorId, false);
    const streamId = await streamed(one);
    await visited(one.codeId, 20, false);
    await visited(stranger.codeId, 21);
    expect(await look(streamId, 90)).toEqual({ working: false, activated: false });
    await visited(second, 40);
    expect(await look(streamId, 120)).toEqual({ working: true, activated: true });
    expect(await stateOf(one.creatorId)).toEqual(activeSince(40));
    expect(await stateOf(stranger.creatorId)).toEqual(NOT_YET);
  });

  it('with !game or !code in their chat, when it is verified and during the stream', async () => {
    for (const [command, minute, verified, counts] of [
      ['game', 0, true, true],
      ['code', 90, true, true],
      ['earn', 30, true, false],
      ['game', 30, false, false],
      ['code', 91, true, false],
      ['code', -1, true, false],
    ] as const) {
      const one = await streamer();
      await asked(one.codeId, command, minute, verified);
      const found = await look(await streamed(one), 212);
      const which = `${command} at ${minute}, ${verified ? 'verified' : 'not verified'}`;
      expect(found, which).toEqual({ working: counts, activated: counts });
    }
  });

  it('only when our game was played: its category, or their code in the title', async () => {
    const said = async (seen: [StreamSignal, number][]) => {
      const one = await streamer();
      await visited(one.codeId, 30);
      const streamId = await streamed(one, { seen });
      const found = await look(streamId, 212);
      return { ...found, link: await linkOf(streamId) };
    };
    const played = { working: true, activated: true, link: 'ok' };
    expect(await said([['category', 0]])).toEqual(played);
    expect(await said([['code', 0]])).toEqual(played);
    // Its name in the title may be about anything. The link works all the same.
    const named = { working: true, activated: false, link: 'ok' };
    expect(await said([['name', 0]])).toEqual(named);
    // A category set after the end is for the next stream.
    expect(
      await said([
        ['name', 0],
        ['category', 95],
      ]),
    ).toEqual(named);
    expect(
      await said([
        ['name', 0],
        ['category', 60],
      ]),
    ).toEqual(played);
  });

  it('as soon as the last of it is known, while the stream is looked at again', async () => {
    const one = await streamer();
    const streamId = await streamed(one, { seen: [['name', 0]] });
    const dueFrom = async () => {
      const [row] = await db.sql<{ due: Date; done: Date | null }[]>`
        SELECT due_at AS due, done_at AS done FROM stream_followups
        WHERE stream_id = ${streamId} AND kind = 'activation_check'
      `;
      return row;
    };
    expect(await look(streamId, 91)).toEqual({ working: false, activated: false });
    expect(await dueFrom()).toEqual({ due: at(121), done: null });
    expect(await look(streamId, 120)).toBeNull();
    await visited(one.codeId, 118);
    expect(await look(streamId, 121)).toEqual({ working: true, activated: false });
    // Word of the category was a long time coming.
    await db.sql`
      UPDATE streams SET evidence = ${db.sql.json({
        seen: [{ by: 'category', game: 'horror', at: at(60).toISOString() }],
      })}
      WHERE id = ${streamId}
    `;
    expect(await look(streamId, 151)).toEqual({ working: true, activated: true });
    expect(await stateOf(one.creatorId)).toEqual(activeSince(118));
    expect(await dueFrom()).toEqual({ due: at(151), done: at(151) });
  });

  it('looks every half hour, and for the last time when every visit is in', () => {
    const [end, looks] = [at(90), [] as number[]];
    let next: Date | null = at(91);
    while (next) {
      looks.push((next.getTime() - end.getTime()) / 60_000);
      next = nextStreamLook(end, next);
    }
    expect(looks).toEqual([1, 31, 61, 91, 121, 122]);
    // A stream from before there was a check, or from a day the worker was away.
    expect(nextStreamLook(end, at(90 + 3000))).toBeNull();
    expect(nextStreamLook(end, at(90 + 100))).toEqual(at(212));
  });

  it('once, however many streams follow', async () => {
    const one = await streamer();
    await visited(one.codeId, 10);
    await streamed(one);
    await visited(one.codeId, 410);
    const second = await streamed(one, { from: 400, to: 460 });
    expect(await checkEndedStreams(sql, at(460))).toEqual({
      ...{ looked: 2, working: 2, activated: 1, failures: [] },
    });
    expect(await stateOf(one.creatorId)).toEqual(activeSince(10));
    expect(await linkOf(second)).toBe('ok');
    await expect(
      sql`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${one.creatorId}, 'creator.activated', ${EVENING}, 'x')
      `,
    ).rejects.toThrow(/funnel_events_once/);
  });

  it('never while suspended, nor after closing the account, but during a pause', async () => {
    for (const [status, activated] of [
      ['suspended', false],
      ['paused', true],
    ] as const) {
      const one = await streamer();
      await visited(one.codeId, 10);
      const streamId = await streamed(one);
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${one.creatorId}`;
      expect(await look(streamId, 90), status).toEqual({ working: true, activated });
      expect(await stateOf(one.creatorId), status).toEqual(activated ? activeSince(10) : NOT_YET);
    }
    const gone = await streamer();
    await visited(gone.codeId, 10);
    const last = await streamed(gone);
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${gone.creatorId}`;
    expect(await look(last, 90)).toBeNull();
    expect(await stateOf(gone.creatorId)).toEqual(NOT_YET);
  });

  it('and one stream that cannot be looked at stops no other, and is still due', async () => {
    const [broken, one] = [await streamer(), await streamer()];
    for (const { codeId } of [broken, one]) await visited(codeId, 10);
    const bad = await streamed(broken, { to: 80 });
    await streamed(one);
    await db.sql`
      UPDATE streams SET evidence = '{"seen": [{"by": "category", "at": "no date"}]}'
      WHERE id = ${bad}
    `;
    const run = await checkEndedStreams(sql, at(90));
    expect(run).toMatchObject({ looked: 1, working: 1, activated: 1 });
    expect(run.failures).toEqual([expect.objectContaining({ code: '22007' })]);
    const due = { kind: 'activation_check', now: at(90), limit: 10 } as const;
    expect(await dueFollowups(sql, due)).toEqual([bad]);
    expect(await linkOf(bad)).toBe('unknown');
  });

  it('is put down by one of two looks at once', async () => {
    const one = await streamer();
    await visited(one.codeId, 10);
    const streamId = await streamed(one);
    const looks = await Promise.all([1, 2, 3, 4].map(() => look(streamId, 90)));
    expect(looks.filter((found) => found?.activated)).toHaveLength(1);
    expect(await stateOf(one.creatorId)).toEqual(activeSince(10));
  });

  describe('and for who invited them', () => {
    /** Somebody who signed up through `referrerId`'s invite link. */
    const recruit = (referrerId: string) =>
      db.sql.begin(async (tx) => {
        made += 1;
        const { creatorId } = await seedCreator(tx, `recruit_${made}`);
        await tx`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${creatorId}, ${referrerId}, 'invite_link')
        `;
        return creatorId;
      });
    const activate = (creatorId: string, minute: number) =>
      sql.begin((tx) =>
        recordActivation(tx, { creatorId, at: at(minute), source: 'activation_check' }),
      );
    const event = (minute: number) => ({
      event: 'referral.first_recruit_activated',
      at: at(minute),
      source: 'activation_check',
    });

    it('it is an event of theirs the first time', async () => {
      const { creatorId: referrer } = await streamer();
      const [first, second] = [await recruit(referrer), await recruit(referrer)];
      expect(await activate(first, 10)).toBe(true);
      expect(await activate(second, 20)).toBe(true);
      expect(await activate(first, 30)).toBe(false);
      expect(await stateOf(referrer)).toEqual({ since: null, events: [event(10)] });
      expect(await stateOf(first)).toEqual(activeSince(10));
      expect(await stateOf(second)).toEqual(activeSince(20));
    });

    it('but not for a recruit whose referral is void', async () => {
      const { creatorId: referrer } = await streamer();
      const [own, real] = [await recruit(referrer), await recruit(referrer)];
      await recordReferralVoid(db.sql, own);
      expect(await activate(own, 10)).toBe(true);
      expect(await stateOf(referrer)).toEqual(NOT_YET);
      await activate(real, 20);
      expect((await stateOf(referrer)).events).toEqual([event(20)]);
    });

    it('and once when two recruits become active at the same moment', async () => {
      const { creatorId: referrer } = await streamer();
      const [first, second] = [await recruit(referrer), await recruit(referrer)];
      let other: Promise<boolean> | undefined;
      await sql.begin(async (tx) => {
        await recordActivation(tx, { creatorId: first, at: at(10), source: 'activation_check' });
        other = activate(second, 11);
        await someoneWaits(db.sql);
      });
      expect(await other).toBe(true);
      expect((await stateOf(referrer)).events).toEqual([event(10)]);
      expect(await stateOf(second)).toEqual(activeSince(11));
    });
  });
});
