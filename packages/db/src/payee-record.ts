import type postgres from 'postgres';

import { placeHold, releaseHold } from './holds';

/**
 * What a founder looks at and decides about somebody we pay (plan 7.4; Creator Terms 16.5, 16.10), for
 * the founder queue: whether a name is on a sanctions list, and whether new bank details are the
 * streamer's own.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

/** Why a founder can hold somebody's payouts until they end that themselves. */
export const PAYEE_HOLDS = ['sanctions_match', 'details_check'] as const;
export type PayeeHoldReason = (typeof PAYEE_HOLDS)[number];

/** A founder held somebody's payouts from their page in the console: `audit_log.action`. */
export const HOLD_ACTION = 'creator.payouts_hold';

interface Payee {
  name: string;
  country: string;
}

/** Whose details a founder is asked about, and what else there is to know of them. */
export interface PayeeToCheck extends Payee {
  creatorId: string;
  handle: string;
  /** When they gave these details. */
  givenAt: Date;
  /** When these began to count: they opened the link in our email, or a week had gone by. */
  countsSince: Date | null;
  /** Their details before these. */
  former: Payee | null;
  /** Their newest details, when these are not. */
  newest: Payee | null;
  /** The pages of other streamers who gave the very same account. */
  sharedWith: string[];
  /** A payout that is approved, and goes to another account of theirs from before these (16.7). */
  underWay: { batch: string; cents: number } | null;
  /** The holds on their payouts that a founder has to end, the oldest first. */
  held: PayeeHold[];
}

/** A hold on somebody's payouts that stands until a founder ends it. */
export interface PayeeHold {
  reason: PayeeHoldReason;
  since: Date;
  /** Our email with the link to first bank details did not arrive, which placed it by itself. */
  unreached: boolean;
  /** Every time that a founder held them for it: the name that it was about, and their words. */
  placed: { name: string | null; why: string | null }[];
}

/** Whether the details `of` and `other` name the same account, by hashes made with one key. */
export const sameAccount = (sql: Sql, of: string, other: string): Fragment => sql`(
  ${sql(of)}.account_hmac = ${sql(other)}.account_hmac
  AND ${sql(of)}.hmac_key_version = ${sql(other)}.hmac_key_version
)`;

/** The open items `match` about a name of the streamer `creatorId` that is like one on a sanctions list. */
export const openMatches = (sql: Sql, creatorId: Fragment): Fragment => sql`
  FROM founder_queue_items match
  JOIN payout_profiles named ON match.subject = 'payout_profile:' || named.id
  WHERE named.creator_id = ${creatorId} AND match.kind = 'payee_check' AND match.status = 'open'
    AND match.evidence->>'listed' IS NOT NULL
`;

/**
 * SQL that is true while a founder has not decided about a name of the streamer `creatorId` that is
 * like one on a sanctions list. Whoever gives another name meanwhile is not paid under that one either.
 */
export const matchIsOpen = (sql: Sql, creatorId: Fragment): Fragment =>
  sql`EXISTS (SELECT ${openMatches(sql, creatorId)})`;

/** By the ID of some details, or by that of the streamer, whose newest ones they are then. */
export async function payeeToCheck(sql: Sql, id: string): Promise<PayeeToCheck | null> {
  const [row] = await sql<Omit<PayeeToCheck, 'held'>[]>`
    SELECT p.creator_id AS "creatorId", c.handle, p.payout_name AS name, p.country,
      p.created_at AS "givenAt", p.verified_at AS "countsSince",
      (SELECT jsonb_build_object('name', o.payout_name, 'country', o.country) FROM payout_profiles o
       WHERE o.creator_id = p.creator_id AND o.version < p.version
       ORDER BY o.version DESC LIMIT 1) AS former,
      (SELECT jsonb_build_object('name', o.payout_name, 'country', o.country) FROM payout_profiles o
       WHERE o.creator_id = p.creator_id AND o.version > p.version
       ORDER BY o.version DESC LIMIT 1) AS newest,
      ARRAY(
        SELECT DISTINCT other.handle FROM payout_profiles o JOIN creators other ON other.id = o.creator_id
        WHERE o.creator_id <> p.creator_id AND ${sameAccount(sql, 'o', 'p')} ORDER BY 1 LIMIT 20
      ) AS "sharedWith",
      (SELECT jsonb_build_object('batch', to_char(b.period, 'YYYY-MM'), 'cents', x.amount_cents)
       FROM payouts x JOIN payout_batches b ON b.id = x.batch_id
       JOIN payout_profiles o ON o.id = x.payout_profile_id
       WHERE x.creator_id = p.creator_id AND x.status IN ('included', 'exported')
         AND b.status IN ('approved', 'exported') AND o.version < p.version
         AND NOT ${sameAccount(sql, 'o', 'p')}
       ORDER BY b.period DESC LIMIT 1) AS "underWay"
    FROM payout_profiles p JOIN creators c ON c.id = p.creator_id
    WHERE ${id} IN (p.id, p.creator_id) ORDER BY p.version DESC LIMIT 1
  `;
  return row ? { ...row, held: await payeeHolds(sql, row.creatorId) } : null;
}

/** The holds of a streamer that only a founder ends: each has an item of its own that is open. */
async function payeeHolds(sql: Sql, creatorId: string): Promise<PayeeHold[]> {
  const rows = await sql<PayeeHold[]>`
    SELECT q.evidence->>'reason' AS reason, q.created_at AS since,
      coalesce((q.evidence->>'unreached')::boolean, false) AS unreached,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object('name', h.name, 'why', h.why) ORDER BY h.at)
        FROM (
          -- From the queue, about one of their names or details,
          SELECT p.payout_name AS name, a.reason AS why, d.resolved_at AS at
          FROM founder_queue_items d JOIN payout_profiles p ON d.subject = 'payout_profile:' || p.id
          LEFT JOIN audit_log a
            ON a.entity = 'founder_queue_item:' || d.id AND a.action = 'founder_queue.decide'
          WHERE p.creator_id = ${creatorId} AND d.resolution = 'hold'
            AND d.kind = CASE q.evidence->>'reason'
                           WHEN 'sanctions_match' THEN 'payee_check' ELSE 'new_details' END
            AND d.resolved_at >= q.created_at
          UNION ALL
          -- or from their page in the console.
          SELECT NULL, a.reason, a.at FROM audit_log a
          WHERE a.entity = 'creator:' || ${creatorId}::text AND a.action = ${HOLD_ACTION}
            AND a.at >= q.created_at AND q.evidence->>'reason' = 'details_check'
        ) AS h
      ), '[]') AS placed
    FROM founder_queue_items q
    WHERE q.kind = 'payee_hold' AND q.status = 'open'
      AND q.subject IN ${sql(PAYEE_HOLDS.map((reason) => `${reason}:${creatorId}`))}
    ORDER BY q.created_at, q.id
  `;
  return rows.map((row) => ({ ...row }));
}

/**
 * How many streamers are paid nothing before a founder has looked at a name: their newest one, or one
 * that is like a name on a list. An older name with a typing mistake in it keeps nobody waiting.
 */
export async function payeesToCheck(sql: Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(DISTINCT p.creator_id)::int AS count FROM founder_queue_items q
    JOIN payout_profiles p ON q.subject = 'payout_profile:' || p.id
    WHERE q.kind = 'payee_check' AND q.status = 'open' AND (
      q.evidence->>'listed' IS NOT NULL OR NOT EXISTS (
        SELECT FROM payout_profiles n WHERE n.creator_id = p.creator_id AND n.version > p.version
      )
    )
  `;
  return row?.count ?? 0;
}

const lockOwner = async (
  tx: postgres.TransactionSql,
  profileId: string,
): Promise<string | null> => {
  const [owner] = await tx<{ creatorId: string }[]>`
    SELECT c.id AS "creatorId" FROM creators c
    WHERE c.id = (SELECT creator_id FROM payout_profiles WHERE id = ${profileId}) FOR UPDATE
  `;
  return owner?.creatorId ?? null;
};

/**
 * The name that somebody gave is not on a list (16.5): that version of their details can be paid to. It
 * ends no hold: that has an item of its own, where the founder reads why it stands.
 */
export async function clearPayee(
  tx: postgres.TransactionSql,
  { profileId, now }: { profileId: string; now: Date },
): Promise<void> {
  if (!(await lockOwner(tx, profileId))) return;
  await tx`
    UPDATE payout_profiles SET sanctions_checked_at = ${now}
    WHERE id = ${profileId} AND sanctions_checked_at IS NULL
  `;
}

/** The item by which a founder ends a hold again. */
export interface PayeeHoldItem {
  /** `reason:creator`, since one streamer can be held for both, and each hold ends by itself. */
  subject: string;
  evidence: {
    reason: PayeeHoldReason;
    /** Our email with the link to their first bank details did not arrive. */
    unreached: boolean;
  };
}

/** There is one for each streamer and reason, however many names or details it was placed for. */
export const payeeHoldItem = (
  creatorId: string,
  reason: PayeeHoldReason,
  { unreached = false }: { unreached?: boolean } = {},
): PayeeHoldItem => ({ subject: `${reason}:${creatorId}`, evidence: { reason, unreached } });

/** Holds somebody's payouts until a founder ends that, by the item that the caller opens for it. */
export async function holdPayee(
  tx: postgres.TransactionSql,
  input: { profileId: string; reason: PayeeHoldReason; actor: string; now: Date },
): Promise<PayeeHoldItem | null> {
  const { profileId, reason, actor, now } = input;
  const creatorId = await lockOwner(tx, profileId);
  if (!creatorId) return null;
  await placeHold(tx, { creatorId }, { reason, actor, now });
  return payeeHoldItem(creatorId, reason);
}

/**
 * A founder ends such a hold, for good and whole. Somebody who is not the person on the list is not that
 * person under any name that they gave, so with it every name counts as checked that no other item is
 * open about. And bank details that are the streamer's own need no link in an email any more.
 */
export async function endPayeeHold(
  tx: postgres.TransactionSql,
  input: { creatorId: string; reason: PayeeHoldReason; actor: string; now: Date },
): Promise<void> {
  const { creatorId, reason, actor, now } = input;
  await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
  if (reason === 'sanctions_match') {
    await tx`
      UPDATE payout_profiles p SET sanctions_checked_at = ${now}
      WHERE p.creator_id = ${creatorId} AND p.sanctions_checked_at IS NULL AND NOT EXISTS (
        SELECT FROM founder_queue_items q
        WHERE q.kind = 'payee_check' AND q.status = 'open' AND q.subject = 'payout_profile:' || p.id
      )
    `;
  } else {
    await tx`
      UPDATE payout_profiles p SET verified_at = ${now}
      WHERE p.creator_id = ${creatorId} AND p.verified_at IS NULL AND NOT EXISTS (
        SELECT FROM payout_profiles n WHERE n.creator_id = p.creator_id AND n.version > p.version
      )
    `;
  }
  await releaseHold(tx, { creatorId }, { reason, actor, now });
}
