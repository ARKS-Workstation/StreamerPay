import type postgres from 'postgres';

import { creatorHasAgreed } from './terms';

/**
 * SQL that is true for a streamer (a row of `creators`, under that name) whose invite link works
 * (plan 12.2, T49, Creator Terms 36.3 to 36.6): it is unlocked, for good, by going live with their
 * own link, they have agreed to the terms, and their account is neither suspended nor closed.
 * Whatever offers an invite link, or takes one, asks this and nothing else.
 */
export const canInvite = (sql: postgres.Sql | postgres.TransactionSql) => sql`(
  creators.invite_unlocked_at IS NOT NULL AND creators.status IN ('active', 'paused')
  AND ${creatorHasAgreed(sql)}
)`;

export interface InviteCheck {
  creatorId: string;
  now: Date;
  /**
   * What is just happening, and is not on record yet, or not again: a viewer opens their link, or
   * a command in their chat gave it, which we could verify (9.8).
   */
  by?: 'viewer' | 'command';
}

/**
 * Unlocks a streamer's invite link once somebody else has used their own link while they were live,
 * whatever they were playing (plan 12.2, T49, P27; Creator Terms 36.3): a viewer opened it, or a
 * command in their chat gave it, which we could verify (9.8). A YouTube streamer need not be live:
 * their first viewer is enough, or the first confirmed notify-me sign-up that counts for them (9.5).
 *
 * Whoever writes one of these down asks here in the same transaction: for a visit, a verified
 * command, a confirmed sign-up, and for word that the streamer is live, which may come after their
 * first viewer. This takes the streamer, so it comes before whatever else holds something of
 * theirs, as in a sign-in. Only the time is kept (`creators.invite_unlocked_at`), and invites stay
 * unlocked from then on (36.4).
 */
export async function unlockInvites(
  tx: postgres.TransactionSql,
  { creatorId, now, by }: InviteCheck,
): Promise<void> {
  // A visit and the word that its streamer is live may come at the same moment. The second waits
  // here for the first, and then sees it.
  const locked = await tx`
    SELECT 1 FROM creators
    WHERE id = ${creatorId} AND invite_unlocked_at IS NULL AND status IN ('active', 'paused')
    FOR NO KEY UPDATE
  `;
  if (locked.count === 0) return;
  const openedSince = (from: postgres.Fragment) => tx`(${by === 'viewer'} OR EXISTS (
    SELECT 1 FROM creator_codes own JOIN visits v ON v.code_id = own.id
    WHERE own.creator_id = creators.id AND v.from_viewer AND v.occurred_at >= ${from}
  ))`;
  // Visits and commands are kept by the minute.
  const start = tx`date_trunc('minute', live.since)`;
  await tx`
    UPDATE creators SET invite_unlocked_at = ${now}
    WHERE id = ${creatorId} AND (
      EXISTS (
        SELECT 1 FROM live_status live
        WHERE live.creator_id = creators.id AND live.is_live AND (
          ${openedSince(start)} OR ${by === 'command'} OR EXISTS (
            SELECT 1 FROM creator_codes own JOIN command_hits h ON h.code_id = own.id
            WHERE own.creator_id = creators.id AND h.verified AND h.minute >= ${start}
          )
        )
      ) OR EXISTS (
        SELECT 1 FROM channels c
        WHERE c.creator_id = creators.id AND c.platform = 'youtube'
          AND (${openedSince(tx`'-infinity'`)} OR EXISTS (
            SELECT 1 FROM creator_codes own JOIN notify_signups s ON s.creator_code_id = own.id
            WHERE own.creator_id = creators.id AND s.confirmed_at IS NOT NULL
              AND s.uncounted IS NULL
          ))
      )
    )
  `;
}

/** Whether this streamer's invite link works. */
export async function inviteWorks(sql: postgres.Sql, creatorId: string): Promise<boolean> {
  const works = await sql`SELECT 1 FROM creators WHERE id = ${creatorId} AND ${canInvite(sql)}`;
  return works.count === 1;
}

/**
 * The code in this streamer's invite link, for a message written at `at`: null while their link does
 * not work, and when it was unlocked only after that, so the message says the same on every try.
 */
export async function inviteCode(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
  at: Date,
): Promise<string | null> {
  const [row] = await sql<{ code: string }[]>`
    SELECT own.code
    FROM creators JOIN creator_codes own ON own.creator_id = creators.id AND own.is_primary
    WHERE creators.id = ${creatorId} AND ${canInvite(sql)} AND creators.invite_unlocked_at <= ${at}
  `;
  return row?.code ?? null;
}
