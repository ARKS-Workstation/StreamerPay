import { OFFLINE_QUEUE_DAYS } from '@sp/config';
import type postgres from 'postgres';

import type { ReleasePlatform } from './releases';

/**
 * Playtime (plan 8.5, T60). A play session is one row however long it lasts: `covered` holds the
 * minutes in which a heartbeat of it came in, by our clock. A licence has played for the length of
 * the union of its sessions' minutes, so two devices at the same time, and anything that is sent
 * twice, count once.
 *
 * A session belongs to the licence and the install that started it. For anybody else there is no
 * such session, only an ID that is taken.
 */

/** Who is playing: the licence, and the install that reports it. */
export interface Player {
  entitlementId: string;
  installId: string;
}

/** A session as the server has it. */
export interface PlaySession {
  sessionId: string;
  startedAt: Date;
  /** The highest heartbeat number that came in; 0 before the first. */
  lastSeq: number;
  endedAt: Date | null;
}

export type PlayResult =
  | { status: 'ok'; session: PlaySession }
  /** This player has no session with this ID. */
  | { status: 'not_found' }
  /** The ID is another player's, or the session has ended. */
  | { status: 'conflict' };

export interface NewPlaySession {
  sessionId: string;
  version: string;
  platform: ReleasePlatform;
  /** By the device's clock. */
  startedAt: Date;
}

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Starts a session. Sent again, it is the session there is, unless that one has ended. */
export async function startPlaySession(
  tx: postgres.TransactionSql,
  player: Player,
  { sessionId, version, platform, startedAt }: NewPlaySession,
  now: Date = new Date(),
): Promise<PlayResult> {
  const [started] = await tx<PlaySession[]>`
    INSERT INTO play_sessions
      (session_id, entitlement_id, install_id, version, platform, started_at)
    VALUES (${sessionId}, ${player.entitlementId}, ${player.installId}, ${version}, ${platform},
            ${believed(startedAt, now)})
    ON CONFLICT (session_id) DO NOTHING
    RETURNING ${asSession(tx)}
  `;
  if (started) return { status: 'ok', session: started };
  const session = await ownSession(tx, player, sessionId);
  return session && !session.endedAt ? { status: 'ok', session } : { status: 'conflict' };
}

/**
 * Takes a heartbeat, which stands for the minute it comes in. A number that is not above the last
 * one was seen before, or was overtaken on the way, and adds nothing. Two that come at once are
 * two or one by the same rule: the second waits for the row, then finds its number taken or not.
 */
export async function addPlayedMinute(
  tx: postgres.TransactionSql,
  player: Player,
  { sessionId, seq }: { sessionId: string; seq: number },
  now: Date = new Date(),
): Promise<PlayResult> {
  const minute = Math.floor(now.getTime() / MINUTE);
  const [beating] = await tx<PlaySession[]>`
    UPDATE play_sessions
    SET covered = covered + int4multirange(int4range(${minute}, ${minute + 1})), last_seq = ${seq}
    WHERE ${of(tx, player, sessionId)} AND ended_at IS NULL AND last_seq < ${seq}
    RETURNING ${asSession(tx)}
  `;
  if (beating) return { status: 'ok', session: beating };
  const session = await ownSession(tx, player, sessionId);
  if (!session) return { status: 'not_found' };
  return seq > session.lastSeq ? { status: 'conflict' } : { status: 'ok', session };
}

/**
 * Ends a session, once. The device says when, and is believed as far as it can be right: a session
 * did not end before its last heartbeat, nor after now.
 */
export async function endPlaySession(
  tx: postgres.TransactionSql,
  player: Player,
  { sessionId, endedAt }: { sessionId: string; endedAt: Date },
  now: Date = new Date(),
): Promise<PlayResult> {
  const [ended] = await tx<PlaySession[]>`
    UPDATE play_sessions
    SET ended_at = GREATEST(${believed(endedAt, now)}, started_at,
                            to_timestamp((upper(covered) - 1) * 60.0))
    WHERE ${of(tx, player, sessionId)} AND ended_at IS NULL
    RETURNING ${asSession(tx)}
  `;
  const session = ended ?? (await ownSession(tx, player, sessionId));
  return session ? { status: 'ok', session } : { status: 'not_found' };
}

/**
 * How many minutes a licence was played, on all its devices together: those of its sessions, and as
 * a number those of the sessions that are deleted by now (`forgetPlaySessions`).
 */
export async function playedMinutes(
  sql: postgres.Sql | postgres.TransactionSql,
  entitlementId: string,
): Promise<number> {
  const [total] = await sql<{ minutes: number }[]>`
    SELECT e.earlier_minutes + (
      SELECT ${minutesIn(sql, sql`range_agg(covered)`)} FROM play_sessions
      WHERE entitlement_id = e.id
    ) AS minutes
    FROM entitlements e WHERE e.id = ${entitlementId}
  `;
  return total?.minutes ?? 0;
}

/** How many minutes there are in a set of ranges. */
export const minutesIn = (sql: postgres.Sql | postgres.TransactionSql, set: postgres.Fragment) =>
  sql`(SELECT coalesce(sum(upper(run) - lower(run)), 0)::int FROM unnest(${set}) AS run)`;

/**
 * What the device's clock said, where it can be right. A clock that runs ahead of ours, or shows a
 * time from before a device may still send it, is wrong, and then it is now.
 */
export const believed = (told: Date, now: Date): Date =>
  told <= now && told.getTime() >= now.getTime() - OFFLINE_QUEUE_DAYS * DAY ? told : now;

const asSession = (tx: postgres.TransactionSql) => tx`
  session_id AS "sessionId", started_at AS "startedAt", last_seq AS "lastSeq", ended_at AS "endedAt"
`;

const of = (tx: postgres.TransactionSql, player: Player, sessionId: string) => tx`
  session_id = ${sessionId} AND entitlement_id = ${player.entitlementId}
    AND install_id = ${player.installId}
`;

async function ownSession(
  tx: postgres.TransactionSql,
  player: Player,
  sessionId: string,
): Promise<PlaySession | undefined> {
  const [session] = await tx<PlaySession[]>`
    SELECT ${asSession(tx)} FROM play_sessions WHERE ${of(tx, player, sessionId)}
  `;
  return session;
}
