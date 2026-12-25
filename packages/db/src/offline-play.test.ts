import { randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import fc from 'fast-check';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addOfflinePlay, judge, type OfflineSession } from './offline-play';
import { addPlayedMinute, playedMinutes, startPlaySession, type Player } from './play';
import { atOnce, useMigratedDatabase } from './test-helpers';

/** A moment on 1 March 2027, or `days` later, by the clock of the server. */
const at = (time: string, days = 0) =>
  new Date(
    Date.parse(`2027-03-01T${time.length === 5 ? `${time}:00` : time}Z`) + days * 86_400_000,
  );

type Interval = readonly [from: Date, to: Date];
const session = (
  played: readonly Interval[],
  change: Partial<OfflineSession> = {},
): OfflineSession => ({
  sessionId: randomUUID(),
  version: '1.0.0',
  platform: 'windows',
  startedAt: played[0]?.[0] ?? at('12:00'),
  endedAt: played.at(-1)?.[1] ?? null,
  played: played.map(([from, to]) => ({ from, to })),
  ...change,
});

describe('offline play (plan 8.5)', () => {
  const db = useMigratedDatabase();
  /** The api: the application role. */
  let sql: postgres.Sql;
  beforeAll(() => {
    sql = postgres(db.url, {
      prepare: false,
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  /** Somebody's copy of the horror game on one device, with tokens for these times. */
  async function player(...tokens: Interval[]): Promise<Player> {
    const email = `${randomUUID()}@player.test`;
    const [licence] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'review' FROM person, games WHERE slug = 'horror'
      RETURNING id
    `;
    const who = { entitlementId: licence?.id ?? '', installId: randomUUID() };
    for (const token of tokens) await give(who, token);
    return who;
  }
  async function give({ entitlementId, installId }: Player, [from, until]: Interval) {
    const jti = randomUUID();
    await db.sql`
      INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
      VALUES (${jti}, 'licence-test', ${entitlementId}, ${installId}, ${from}, ${until})
    `;
    return jti;
  }
  /** From noon, for 30 days. */
  const MONTH: Interval = [at('12:00'), at('12:00', 30)];

  const send = (who: Player, sessions: OfflineSession[], now: Date) =>
    sql.begin((tx) => addOfflinePlay(tx, who, sessions, now));
  /** What one session came to: its status, the minutes it added, and why some did not count. */
  const tell = async (who: Player, told: OfflineSession, now: Date) => {
    const [result] = await send(who, [told], now);
    return [result?.status, result?.minutesAdded, result?.refusal];
  };
  const total = ({ entitlementId }: Player) => playedMinutes(sql, entitlementId);
  const row = async ({ sessionId }: OfflineSession) => {
    const [found] = await db.sql`SELECT * FROM play_sessions WHERE session_id = ${sessionId}`;
    return found;
  };

  it('counts a minute for each full minute, the same ones as heartbeats would have', async () => {
    const [offline, online] = [await player(MONTH), await player(MONTH)];
    const [from, to] = [at('18:30:40'), at('19:13:10')];
    const told = session([[from, to]]);
    expect(await tell(offline, told, at('20:00'))).toEqual(['accepted', 42, undefined]);

    const sessionId = randomUUID();
    await sql.begin(async (tx) => {
      const begin = { sessionId, version: '1.0.0', platform: 'windows' as const, startedAt: from };
      await startPlaySession(tx, online, begin, from);
      for (let seq = 1; from.getTime() + seq * 60_000 <= to.getTime(); seq += 1) {
        const now = new Date(from.getTime() + seq * 60_000);
        await addPlayedMinute(tx, online, { sessionId, seq }, now);
      }
    });
    const live = await row({ ...told, sessionId });
    expect(await row(told)).toMatchObject({
      covered: live?.covered as string,
      started_at: from,
      ended_at: to,
      last_seq: 0,
    });
    expect(await total(offline)).toBe(await total(online));
  });

  it('keeps a session that was too short for a minute: the licence was played, for 0 minutes', async () => {
    const who = await player(MONTH);
    const told = session([[at('13:00'), at('13:00:59')]]);
    expect(await tell(who, told, at('14:00'))).toEqual(['accepted', 0, undefined]);
    expect(await row(told)).toMatchObject({ covered: '{}', ended_at: at('13:00:59') });
  });

  describe('AT-30 no minutes', () => {
    it.each<[string, Interval, Interval[], Date, unknown[]]>([
      [
        'before the first licence token',
        [at('11:30'), at('12:30')],
        [MONTH],
        at('13:00'),
        ['partial', 30, 'outside_licence'],
      ],
      [
        'from a minute that began before it',
        [at('11:59:30'), at('12:02:30')],
        [MONTH],
        at('13:00'),
        ['partial', 2, 'outside_licence'],
      ],
      [
        'after the last one ran out',
        [at('11:30', 30), at('12:30', 30)],
        [MONTH],
        at('13:00', 30),
        ['partial', 30, 'outside_licence'],
      ],
      [
        'between two tokens',
        [at('11:50', 30), at('14:10', 30)],
        [MONTH, [at('14:00', 30), at('14:00', 60)]],
        at('15:00', 30),
        ['partial', 20, 'outside_licence'],
      ],
      [
        'at all when no token covered any of it',
        [at('09:00'), at('11:00')],
        [MONTH],
        at('13:00'),
        ['rejected', 0, 'outside_licence'],
      ],
      [
        'that have not passed yet',
        [at('12:30'), at('15:30')],
        [MONTH],
        at('13:00'),
        ['partial', 30, 'in_future'],
      ],
      [
        'of a play that would only come tomorrow',
        [at('12:30', 1), at('13:30', 1)],
        [MONTH],
        at('13:00'),
        ['rejected', 0, 'in_future'],
      ],
    ])('%s', async (_name, played, tokens, now, expected) => {
      const who = await player(...tokens);
      expect(await tell(who, session([played]), now)).toEqual(expected);
      expect(await total(who)).toBe(expected[1]);
    });

    it('for a time that only the token of another device or another licence covered', async () => {
      const [who, other] = [await player(MONTH), await player(MONTH)];
      const laptop = { ...who, installId: randomUUID() };
      const stranger = { ...other, installId: who.installId };
      const [now, late] = [at('13:00', 20), [at('12:00', 20), at('12:00', 50)] as const];
      await give(laptop, late);
      await give(stranger, late);
      const played: Interval = [at('10:00', 10), at('11:00', 10)];
      for (const player of [laptop, stranger]) {
        expect(await tell(player, session([played]), now)).toEqual([
          'rejected',
          0,
          'outside_licence',
        ]);
      }
      expect(await tell(who, session([played]), now)).toEqual(['accepted', 60, undefined]);
    });

    it('beyond the time that passed, however often the game claims it', async () => {
      const who = await player(MONTH);
      // Forty windows of the game, each for the whole hour since the activation and then some.
      const claims = Array.from({ length: 40 }, () => session([[at('10:00'), at('23:00')]]));
      const results = await send(who, claims, at('13:00'));
      expect(results.map(({ minutesAdded }) => minutesAdded)).toEqual([60, ...Array(39).fill(0)]);
      expect(await total(who)).toBe(60);
    });
  });

  it('counts by a token that was revoked meanwhile: the game could not know', async () => {
    const who = await player();
    const jti = await give(who, MONTH);
    await db.sql`UPDATE licence_tokens SET revoked_at = ${at('12:30')} WHERE jti = ${jti}`;
    // Activated again, and online.
    await give(who, [at('18:00'), at('18:00', 30)]);
    const told = session([[at('13:00'), at('14:00')]]);
    expect(await tell(who, told, at('18:01'))).toEqual(['accepted', 60, undefined]);
  });

  it('AT-29 adds nothing for a batch that is sent again', async () => {
    const who = await player(MONTH);
    // The second one's clock ran two hours ahead: it was played from 13:00 to 15:00.
    const batch = [
      session([[at('12:10'), at('12:40')]]),
      session([[at('15:00'), at('17:00')]]),
      session([[at('09:00'), at('10:00')]]),
      session([[at('20:00'), at('21:00')]]),
    ];
    const first = await send(who, batch, at('15:30'));
    expect(first.map((result) => [result.status, result.minutesAdded, result.refusal])).toEqual([
      ['accepted', 30, undefined],
      ['partial', 30, 'in_future'],
      ['rejected', 0, 'outside_licence'],
      ['rejected', 0, 'in_future'],
    ]);
    // At once, and when all the times it named have come.
    for (const now of [at('15:30'), at('12:00', 5)]) {
      const again = await send(who, batch, now);
      expect(again).toEqual(first.map((result) => ({ ...result, minutesAdded: 0 })));
      expect(await total(who)).toBe(60);
    }
    // The same for a session that the server knew already when it heard of minutes to come.
    const known = session([[at('18:00'), at('18:10')]], { endedAt: null });
    await send(who, [known], at('18:10'));
    const more = { ...known, played: [{ from: at('18:00'), to: at('18:40') }] };
    expect(await tell(who, more, at('18:20'))).toEqual(['partial', 10, 'in_future']);
    expect(await tell(who, more, at('19:00'))).toEqual(['partial', 0, 'in_future']);
    // The database holds the app to it.
    await expect(
      sql`UPDATE play_sessions SET claimed_ahead = '{}' WHERE entitlement_id = ${who.entitlementId}`,
    ).rejects.toThrow('a play session only gains minutes, and ends once');
  });

  it('takes the rest of a session that was still running when it was first sent', async () => {
    const who = await player(MONTH);
    const running = session([[at('13:00'), at('13:20')]], { endedAt: null });
    expect(await tell(who, running, at('13:20'))).toEqual(['accepted', 20, undefined]);
    expect(await tell(who, running, at('13:21'))).toEqual(['accepted', 0, undefined]);
    expect(await row(running)).toMatchObject({ ended_at: null });
    const played = [
      { from: at('13:00'), to: at('13:30') },
      { from: at('14:00'), to: at('14:10') },
    ];
    const ended = { ...running, played, endedAt: at('14:10') };
    expect(await tell(who, ended, at('15:00'))).toEqual(['accepted', 20, undefined]);
    // An end is final.
    await tell(who, { ...ended, endedAt: at('14:20') }, at('15:00'));
    expect(await row(running)).toMatchObject({ ended_at: at('14:10') });
    expect(await total(who)).toBe(40);
  });

  it('completes a session that lost its connection, and never ends it before its last heartbeat', async () => {
    const who = await player(MONTH);
    const [sessionId, startedAt] = [randomUUID(), at('13:00')];
    await sql.begin(async (tx) => {
      const begin = { sessionId, version: '1.0.0', platform: 'windows' as const, startedAt };
      await startPlaySession(tx, who, begin, startedAt);
      for (let seq = 1; seq <= 10; seq += 1) {
        await addPlayedMinute(tx, who, { sessionId, seq }, at(`13:${10 + seq}`));
      }
    });
    // Its clock is a quarter of an hour behind ours, so some minutes are named twice.
    const told = session([[at('13:05'), at('13:19')]], { sessionId, startedAt });
    expect(await tell(who, told, at('14:00'))).toEqual(['accepted', 5, undefined]);
    expect(await row(told)).toMatchObject({ last_seq: 10, ended_at: at('13:20') });
    expect(await total(who)).toBe(15);
  });

  it('refuses what cannot be: another player’s session, and times that contradict each other', async () => {
    const [who, other] = [await player(MONTH), await player(MONTH)];
    const now = at('18:00');
    const theirs = session([[at('13:00'), at('14:00')]]);
    await send(other, [theirs], now);
    // Neither another device of theirs, nor somebody who has activated the game on this one since.
    const laptop = { ...other, installId: randomUUID() };
    const next = { ...who, installId: other.installId };
    for (const player of [laptop, next]) await give(player, MONTH);
    for (const player of [who, laptop, next]) {
      expect(await tell(player, theirs, now)).toEqual(['rejected', 0, 'id_conflict']);
    }

    const [from, to] = [at('13:00'), at('14:00')];
    const backwards = session([[from, to]], { endedAt: at('12:59') });
    expect(await tell(who, backwards, now)).toEqual(['rejected', 0, 'invalid']);
    const turned = session([[from, to]]);
    const alsoTurned = { ...turned, played: [...turned.played, { from: to, to: from }] };
    expect(await tell(who, alsoTurned, now)).toEqual(['partial', 60, 'invalid']);
    // Longer than the session itself, on both sides.
    const longer = session([[at('12:30'), at('16:30')]], {
      startedAt: at('15:00'),
      endedAt: at('16:00'),
    });
    expect(await tell(who, longer, now)).toEqual(['partial', 60, 'too_long']);
    // Not a minute of it counts, and it is known all the same that somebody played.
    expect(await row(backwards)).toMatchObject({ covered: '{}', refused_minutes: 60 });
  });

  it('keeps how many minutes it refused, however often they are sent', async () => {
    const who = await player(MONTH);
    const laptop = { ...who, installId: randomUUID() };
    await give(laptop, MONTH);
    const batch = [
      session([[at('12:10'), at('12:40')]]),
      // Two that were played by a clock that ran behind, the second only at first.
      session([[at('09:00'), at('11:00')]]),
      session([[at('11:35'), at('12:05')]]),
      // Nobody can play the same time twice on one computer. The clock was set back.
      session([[at('12:20'), at('12:50')]]),
      session([
        [at('13:00'), at('13:40')],
        [at('13:30'), at('14:10')],
      ]),
      // Too short for a minute, so there is nothing to say about it.
      session([[at('09:00'), at('09:00:59')]]),
    ];
    const refused = () => Promise.all(batch.map(async (one) => (await row(one))?.refused_minutes));
    for (const now of [at('15:00'), at('15:00'), at('12:00', 2)]) {
      await send(who, batch, now);
      expect(await refused()).toEqual([0, 120, 25, 20, 10, undefined]);
    }
    expect(await total(who)).toBe(115);
    // On two computers the same time can be played twice (Refund Policy 4.3).
    const beside = session([[at('12:10'), at('12:40')]]);
    expect(await tell(laptop, beside, at('15:00'))).toEqual(['accepted', 0, undefined]);
    expect(await row(beside)).toMatchObject({ refused_minutes: 0 });
    // More of a session that is known already.
    const played = [{ from: at('12:05'), to: at('12:55') }];
    await tell(who, { ...(batch[0] ?? beside), endedAt: null, played }, at('15:00'));
    // Five minutes from before it began, and ten that the fourth one has.
    expect((await refused())[0]).toBe(15);
    await expect(
      sql`UPDATE play_sessions SET refused_minutes = 0 WHERE entitlement_id = ${who.entitlementId}`,
    ).rejects.toThrow('a play session only gains minutes, and ends once');
  });

  it('is not upset by a clock that shows the year 0 or 9999', async () => {
    const who = await player(MONTH);
    const [year0, year9999] = [new Date('0000-01-01T00:00:00Z'), new Date('9999-12-31T00:00:00Z')];
    const now = at('13:00');
    const told: [OfflineSession, unknown[], startedAt: Date, refused: number][] = [
      [session([[year0, year0]]), ['accepted', 0, undefined], at('12:00'), 0],
      [session([[year0, year9999]]), ['partial', 60, 'outside_licence'], at('12:00'), 1_000_000],
      [
        session([[year9999, new Date(year9999.getTime() + 3_600_000)]]),
        ['rejected', 0, 'in_future'],
        now,
        60,
      ],
    ];
    for (const [strange, expected, startedAt, refused] of told) {
      expect(await tell(who, strange, now)).toEqual(expected);
      expect(await row(strange)).toMatchObject({
        started_at: startedAt,
        refused_minutes: refused,
      });
    }
  });

  it('gives two devices that send the same time at once each minute once', async () => {
    const who = await player(MONTH);
    const laptop = { ...who, installId: randomUUID() };
    await give(laptop, MONTH);
    const results = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM entitlements WHERE id = ${who.entitlementId} FOR UPDATE`,
      [
        () => send(who, [session([[at('13:00'), at('14:00')]])], at('16:00')),
        () => send(laptop, [session([[at('13:30'), at('14:30')]])], at('16:00')),
      ],
    );
    const added = results.flat().map(({ minutesAdded }) => minutesAdded);
    expect(added.sort()).toEqual([30, 60]);
    expect(await total(who)).toBe(90);
  });

  it('judges any session as someone would who looked at its minutes one by one', () => {
    /** Hours of play and of licence around `now`, to the second. */
    const second = fc
      .integer({ min: 0, max: 4 * 3600 })
      .map((s) => new Date(1_800_000_000_000 + s * 1000));
    const interval = fc.tuple(second, second).map(([from, to]) => ({ from, to }));
    const stretches = fc.array(second, { maxLength: 6 }).map((moments) => {
      const sorted = [...new Set(moments.map((moment) => moment.getTime()))].sort((a, b) => a - b);
      const found = [];
      for (let i = 0; i + 1 < sorted.length; i += 2) {
        found.push({ from: new Date(sorted[i] ?? 0), until: new Date(sorted[i + 1] ?? 0) });
      }
      return found;
    });
    const minutesOf = (runs: readonly (readonly [number, number])[]) => {
      const minutes = new Set<number>();
      for (const [first, last] of runs) for (let m = first; m <= last; m += 1) minutes.add(m);
      return minutes;
    };
    fc.assert(
      fc.property(
        fc.array(interval, { minLength: 1, maxLength: 5 }),
        stretches,
        second,
        second,
        fc.option(second),
        (played, licensed, now, startedAt, endedAt) => {
          const told = { ...session([]), played, startedAt, endedAt };
          const [counted, ahead] = [new Set<number>(), new Set<number>()];
          for (const { from, to } of endedAt && endedAt < startedAt ? [] : played) {
            for (let end = from.getTime() + 60_000; end <= to.getTime(); end += 60_000) {
              const start = end - 60_000;
              if (start < startedAt.getTime() || (endedAt && end > endedAt.getTime())) continue;
              const minute = Math.floor(end / 60_000);
              if (end > now.getTime()) ahead.add(minute);
              else if (
                licensed.some((s) => s.from.getTime() <= start && end <= s.until.getTime())
              ) {
                counted.add(minute);
              }
            }
          }
          const claimed = played
            .map(({ from, to }) => Math.max(0, Math.floor((+to - +from) / 60_000)))
            .reduce((all, minutes) => all + minutes, 0);
          const verdict = judge(told, licensed, now);
          expect(minutesOf(verdict.counted)).toEqual(counted);
          expect(minutesOf(verdict.ahead)).toEqual(ahead);
          expect(verdict.refused).toBe(claimed - new Set([...counted, ...ahead]).size);
        },
      ),
      { numRuns: 500 },
    );
  });
});
