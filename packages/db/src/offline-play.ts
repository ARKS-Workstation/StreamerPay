import type postgres from 'postgres';

import { minutesIn, type NewPlaySession, type Player } from './play';

/**
 * Play without a connection (plan 8.5, AT-29, AT-30). A game keeps the times it was played, by the
 * device's clock, and sends them once it is online. They count as heartbeats would have: one for
 * each full minute of an interval, in the minute it falls in.
 *
 * Such a minute counts if a licence token of this install covered all of it, and it is over by our
 * clock. A token counts to its end even if it was revoked, since a game without a connection cannot
 * know that. What did not count never does, however often the batch is sent. How much that was is
 * kept: somebody has played then, and only their clock was wrong (`refundPlay`).
 */
export interface OfflineSession extends NewPlaySession {
  /** Null while it is still running, or if it never ended cleanly. */
  endedAt: Date | null;
  /** The times the game ran without a break. */
  played: readonly { from: Date; to: Date }[];
}

/** Why some of the time did not count, in the words of the contract. */
export type OfflineRefusal =
  /** The ID is another player's session. */
  | 'id_conflict'
  /** The times contradict each other. */
  | 'invalid'
  /** Outside the session's own start and end. */
  | 'too_long'
  /** No licence token of this install covered it. */
  | 'outside_licence'
  /** Later than our clock. */
  | 'in_future';

export interface OfflineResult {
  sessionId: string;
  status: 'accepted' | 'partial' | 'rejected';
  /** What the licence gained: nothing for a minute it had already, from whichever device. */
  minutesAdded: number;
  refusal?: OfflineRefusal;
}

const MINUTE = 60_000;
/** Minutes since 1970 from here on do not fit the table (plan 4.1), in the year 5962. */
const END_OF_TIME = 2_100_000_000;

/**
 * Takes a batch, and gives one result for each session, in order. The licence is held meanwhile, so
 * the batches of two devices are counted one after the other.
 */
export async function addOfflinePlay(
  tx: postgres.TransactionSql,
  player: Player,
  sessions: readonly OfflineSession[],
  now: Date = new Date(),
): Promise<OfflineResult[]> {
  const { entitlementId, installId } = player;
  await tx`SELECT 1 FROM entitlements WHERE id = ${entitlementId} FOR NO KEY UPDATE`;
  const licensed = await tx<Stretch[]>`
    SELECT lower(valid) AS "from", upper(valid) AS until
    FROM (SELECT unnest(range_agg(tstzrange(issued_at, expires_at))) AS valid
          FROM licence_tokens
          WHERE entitlement_id = ${entitlementId} AND install_id = ${installId}) AS stretches
    ORDER BY 1
  `;
  const [total] = await tx<{ played: string; here: string }[]>`
    SELECT coalesce(range_agg(covered), '{}')::text AS played,
           coalesce(range_agg(covered) FILTER (WHERE install_id = ${installId}), '{}')::text AS here
    FROM play_sessions WHERE entitlement_id = ${entitlementId}
  `;
  /** Every minute of the licence so far, as the database writes a set of ranges. */
  let played = total?.played ?? '{}';
  /** Those of this install. Nobody plays the same hour on it in two sessions. */
  let here = total?.here ?? '{}';

  const results: OfflineResult[] = [];
  for (const session of sessions) {
    const { sessionId } = session;
    const { counted, ahead, refusal, refused } = judge(session, licensed, now);
    const claimed = setOf([...counted, ...ahead]);
    const nothing = refusal && claimed === '{}';
    // Nothing to keep. A row would say that the licence was played for no time at all.
    if (nothing && refused === 0) {
      results.push({ sessionId, status: 'rejected', minutesAdded: 0, refusal });
      continue;
    }
    const startedAt = within(session.startedAt, licensed[0]?.from ?? now, now);
    const endedAt = session.endedAt && within(session.endedAt, startedAt, now);
    const [stored] = await tx<
      { played: string; here: string; added: number; kept: number; lost: number }[]
    >`
      WITH twice AS (
        -- What it has not told us before, and the install has claimed in another session.
        SELECT ${minutesIn(
          tx,
          tx`(${setOf(counted)}::int4multirange - coalesce((
                SELECT covered + claimed_ahead FROM play_sessions WHERE session_id = ${sessionId}
              ), '{}')) * ${here}::int4multirange`,
        )} AS minutes
      ), told AS (
        INSERT INTO play_sessions AS mine
          (session_id, entitlement_id, install_id, version, platform, started_at, ended_at,
           covered, claimed_ahead, refused_minutes)
        VALUES (${sessionId}, ${entitlementId}, ${installId}, ${session.version},
                ${session.platform}, ${startedAt}, ${endedAt}, ${setOf(counted)}, ${setOf(ahead)},
                ${refused} + (SELECT minutes FROM twice))
        ON CONFLICT (session_id) DO UPDATE SET
          covered = mine.covered + (EXCLUDED.covered - mine.claimed_ahead),
          claimed_ahead = mine.claimed_ahead + EXCLUDED.claimed_ahead,
          -- The same batch once more refuses no more than it did.
          refused_minutes = GREATEST(mine.refused_minutes, ${refused}::int)
                            + (SELECT minutes FROM twice),
          ended_at = CASE WHEN mine.ended_at IS NULL AND EXCLUDED.ended_at IS NOT NULL
            THEN GREATEST(EXCLUDED.ended_at, mine.started_at,
                          to_timestamp((upper(mine.covered) - 1) * 60.0))
            ELSE mine.ended_at END
        WHERE mine.entitlement_id = EXCLUDED.entitlement_id
          AND mine.install_id = EXCLUDED.install_id
        RETURNING covered)
      SELECT (${played}::int4multirange + covered)::text AS played,
             (${here}::int4multirange + covered)::text AS here,
             ${minutesIn(tx, tx`covered - ${played}::int4multirange`)} AS added,
             ${minutesIn(tx, tx`${claimed}::int4multirange * covered`)} AS kept,
             ${minutesIn(tx, tx`${claimed}::int4multirange - covered`)} AS lost
      FROM told
    `;
    if (!stored) {
      const why = nothing ? refusal : 'id_conflict';
      results.push({ sessionId, status: 'rejected', minutesAdded: 0, refusal: why });
      continue;
    }
    ({ played, here } = stored);
    // What is lost for no reason today was too early when it was sent for the first time.
    const why = refusal ?? (stored.lost > 0 ? 'in_future' : undefined);
    results.push({
      sessionId,
      status: !why ? 'accepted' : stored.kept > 0 ? 'partial' : 'rejected',
      minutesAdded: stored.added,
      ...(why ? { refusal: why } : {}),
    });
  }
  return results;
}

/** A time that one licence token after the other covered without a gap. */
interface Stretch {
  from: Date;
  until: Date;
}

/** Minutes since 1970, from the first to the last. */
type Run = readonly [first: number, last: number];

interface Verdict {
  counted: Run[];
  /** They fit the session, and have not come yet. */
  ahead: Run[];
  /** Why some of it does not count; the first of several reasons. */
  refusal: OfflineRefusal | undefined;
  /** How many full minutes it claims besides those, or claims twice. */
  refused: number;
}

/** Which minutes of a session count, by the licence and the clock alone. */
export function judge(session: OfflineSession, licensed: readonly Stretch[], now: Date): Verdict {
  const began = session.startedAt.getTime();
  const ended = session.endedAt?.getTime() ?? Infinity;
  const claimed = sum(
    session.played.map(({ from, to }) =>
      Math.max(0, Math.floor((to.getTime() - from.getTime()) / MINUTE)),
    ),
  );
  if (ended < began) {
    return { counted: [], ahead: [], refusal: 'invalid', refused: Math.min(claimed, MOST) };
  }

  const counted: Run[] = [];
  const ahead: Run[] = [];
  const refusals = new Set<OfflineRefusal>();
  for (const interval of session.played) {
    const from = interval.from.getTime();
    const to = interval.to.getTime();
    if (to < from) refusals.add('invalid');
    /** The full minutes of the interval that lie between two moments, numbered from 1. */
    const minutes = (after: number, until: number): Run => [
      Math.max(1, Math.ceil((after - from) / MINUTE) + 1),
      Math.floor((Math.min(until, to) - from) / MINUTE),
    ];
    const own = minutes(began, ended);
    if (length(own) < length(minutes(from, to))) refusals.add('too_long');
    const future: Run = [Math.max(own[0], minutes(from, now.getTime())[1] + 1), own[1]];
    const covered = licensed.map((stretch) =>
      minutes(
        Math.max(began, stretch.from.getTime()),
        Math.min(ended, now.getTime(), stretch.until.getTime()),
      ),
    );
    if (length(future) + sum(covered.map(length)) < length(own)) refusals.add('outside_licence');

    // A minute falls where its heartbeat would have come: at its end.
    const start = Math.floor(from / MINUTE);
    const place = ([first, last]: Run): Run => [start + first, start + last];
    counted.push(...covered.filter(length).map(place));
    if (length(future) > 0) {
      ahead.push(place(future));
      refusals.add('in_future');
    }
  }
  return {
    counted,
    ahead,
    refusal: ORDER.find((refusal) => refusals.has(refusal)),
    refused: Math.min(claimed - different([...counted, ...ahead].filter(fits)), MOST),
  };
}

/** Which reason is given when there are several. */
const ORDER: readonly OfflineRefusal[] = ['invalid', 'too_long', 'outside_licence', 'in_future'];

/** More than anybody plays, and it fits the table. */
const MOST = 1_000_000;

const length = ([first, last]: Run): number => Math.max(0, last - first + 1);
/** How many minutes there are in these runs, each of them once. */
const different = (runs: readonly Run[]): number => {
  let [minutes, until] = [0, -Infinity];
  for (const [first, last] of runs.filter(length).sort(([a], [b]) => a - b)) {
    minutes += Math.max(0, last - Math.max(first, until + 1) + 1);
    until = Math.max(until, last);
  }
  return minutes;
};
const sum = (numbers: readonly number[]): number => numbers.reduce((all, one) => all + one, 0);
const within = (told: Date, from: Date, until: Date): Date =>
  new Date(Math.min(Math.max(told.getTime(), from.getTime()), until.getTime()));

const fits = ([first]: Run): boolean => first < END_OF_TIME;

/** Runs of minutes as PostgreSQL reads a set of ranges; it joins those that touch or overlap. */
const setOf = (runs: readonly Run[]): string => {
  const ranges = runs
    .filter(fits)
    .map(([first, last]) => `[${first},${Math.min(last + 1, END_OF_TIME)})`);
  return `{${ranges.join(',')}}`;
};
