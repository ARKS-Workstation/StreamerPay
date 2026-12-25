import { isUuid, type LicenceBreach, type LicenceOutcome } from '@sp/domain';
import type postgres from 'postgres';

import type { LicenceKind } from './licences';
import type { OrderStatus } from './order-state';
import type { SuppressionReason } from './suppressions';

/**
 * The copies that somebody has, and the cases about them, as they are stored (migration 0202). What
 * founders do about them is in `licence-cases.ts`.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** A case about a licence, as the console shows it. */
export interface LicenceCase {
  id: string;
  breach: LicenceBreach;
  openedAt: Date;
  /** Whoever opened it, while they are a founder: somebody else looks at an objection. */
  openedBy: string | null;
  /** The day that our email named. */
  endsOn: Date;
  pausedAt: Date | null;
  lookedAt: Date;
  /** We know that our email about it did not reach them. */
  undelivered: boolean;
  /**
   * What its owner has written to us since, outside our conversation about it: on the form that our
   * email names, or by email without its number. It counts whatever it says it is about: people pick
   * the wrong game, or none.
   */
  elsewhere: {
    messages: number;
    /** Since when some of it waits for an answer. */
    waitingSince: Date | null;
    /** The queue's item of what has waited longest. */
    itemId: string | null;
  };
  ended: { at: Date; outcome: LicenceOutcome } | null;
}

/** A copy of a game that somebody has, or had. */
export interface PersonLicence {
  id: string;
  /** Where our emails about it go; null once the account was emptied. */
  email: string | null;
  /** Why nothing can be sent there; null when it can. */
  mailStopped: Exclude<SuppressionReason, 'unsubscribe'> | null;
  /** The game, by its name. */
  game: string;
  kind: LicenceKind;
  since: Date;
  status: 'active' | 'suspended' | 'revoked';
  /** What a founder did to it; null for one that only its order moves. */
  stopped: 'paused' | 'ended' | null;
  /** When it was over. */
  endedAt: Date | null;
  order: { id: string; status: OrderStatus } | null;
  devices: number;
  /** The newest case about it. */
  case: LicenceCase | null;
  /** The newest conversation about it that we began. */
  thread: {
    id: string;
    /** Its name in the subject of our emails. */
    reference: string;
    messages: number;
    /** How many of them are theirs. */
    theirs: number;
    /** Since when they wait for our answer. */
    waitingSince: Date | null;
  } | null;
}

interface LicenceRow extends Omit<PersonLicence, 'case' | 'thread' | 'order'> {
  orderId: string | null;
  orderStatus: OrderStatus | null;
  caseId: string | null;
  breach: LicenceBreach | null;
  openedAt: Date | null;
  openedBy: string | null;
  endsOn: Date | null;
  pausedAt: Date | null;
  lookedAt: Date | null;
  caseEndedAt: Date | null;
  outcome: LicenceOutcome | null;
  undelivered: boolean | null;
  elsewhere: number;
  elsewhereSince: Date | null;
  elsewhereItem: string | null;
  threadId: string | null;
  reference: string | null;
  messages: number;
  theirs: number;
  waitingSince: Date | null;
}

/** The copies `e` that `where` names, the newest first. */
export async function readLicences(
  sql: Sql,
  where: postgres.PendingQuery<postgres.Row[]>,
): Promise<PersonLicence[]> {
  const rows = await sql<LicenceRow[]>`
    SELECT e.id, w.email, (
             SELECT s.reason FROM suppressions s
             WHERE s.email_normalized = w.email_normalized AND s.reason <> 'unsubscribe'
           ) AS "mailStopped", g.title AS game, e.kind, e.created_at AS since, e.status, e.stopped,
           e.revoked_at AS "endedAt", o.id AS "orderId", o.status AS "orderStatus",
           (SELECT count(*)::int FROM devices d
            WHERE d.entitlement_id = e.id AND d.removed_at IS NULL) AS devices,
           k.id AS "caseId", k.breach, k.opened_at AS "openedAt",
           (SELECT u.email FROM founders f JOIN users u ON u.id = f.user_id
            WHERE f.user_id = k.opened_by AND u.deleted_at IS NULL) AS "openedBy",
           k.ends_on AS "endsOn", k.paused_at AS "pausedAt", k.looked_at AS "lookedAt",
           k.ended_at AS "caseEndedAt", k.outcome, ${undelivered(sql)} AS undelivered,
           coalesce(x.messages, 0) AS elsewhere, x.since AS "elsewhereSince", (
             SELECT q.id FROM founder_queue_items q
             WHERE q.kind = 'support' AND q.status = 'open'
               AND q.subject = 'support_thread:' || x.waits::text
           ) AS "elsewhereItem",
           t.id AS "threadId", t.reference, t.waiting_since AS "waitingSince",
           (SELECT count(*)::int FROM support_messages m WHERE m.thread_id = t.id) AS messages,
           (SELECT count(*)::int FROM support_messages m
            WHERE m.thread_id = t.id AND m.author = 'buyer') AS theirs
    FROM entitlements e
    JOIN users w ON w.id = e.user_id
    JOIN games g ON g.id = e.game_id
    LEFT JOIN orders o ON o.id = e.order_id
    LEFT JOIN LATERAL (
      SELECT * FROM licence_cases WHERE entitlement_id = e.id
      ORDER BY opened_at DESC, id DESC LIMIT 1
    ) k ON true
    LEFT JOIN LATERAL (
      SELECT * FROM support_threads
      WHERE buyer_user_id = e.user_id AND entitlement_id = e.id AND topic = 'licence'
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) t ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS messages, min(o.waiting_since) AS since,
             (array_agg(o.id ORDER BY o.waiting_since, o.id)
                FILTER (WHERE o.waiting_since IS NOT NULL))[1] AS waits
      FROM support_threads o JOIN support_messages m ON m.thread_id = o.id
      WHERE o.buyer_user_id = e.user_id AND o.id <> k.thread_id AND m.author = 'buyer'
        AND m.created_at >= k.opened_at
        -- To a person. A question to the assistant alone is no word to us.
        AND NOT EXISTS (SELECT FROM assistant_questions q WHERE q.message_id = m.id)
    ) x ON k.id IS NOT NULL
    WHERE ${where} ORDER BY e.created_at DESC, e.id DESC
  `;
  return rows.map((row) => {
    const { orderId, orderStatus, threadId, reference, messages, theirs, waitingSince } = row;
    return {
      id: row.id,
      email: row.email,
      mailStopped: row.mailStopped,
      game: row.game,
      kind: row.kind,
      since: row.since,
      status: row.status,
      stopped: row.stopped,
      endedAt: row.endedAt,
      devices: row.devices,
      order: orderId && orderStatus ? { id: orderId, status: orderStatus } : null,
      case:
        row.caseId && row.breach && row.openedAt && row.endsOn && row.lookedAt
          ? {
              id: row.caseId,
              breach: row.breach,
              openedAt: row.openedAt,
              openedBy: row.openedBy,
              endsOn: row.endsOn,
              pausedAt: row.pausedAt,
              lookedAt: row.lookedAt,
              undelivered: row.undelivered ?? false,
              elsewhere: {
                messages: row.elsewhere,
                waitingSince: row.elsewhereSince,
                itemId: row.elsewhereItem,
              },
              ended:
                row.caseEndedAt && row.outcome
                  ? { at: row.caseEndedAt, outcome: row.outcome }
                  : null,
            }
          : null,
      thread:
        threadId && reference ? { id: threadId, reference, messages, theirs, waitingSince } : null,
    };
  });
}

/** Whether the first email of the case `k` came back, or never went. */
const undelivered = (sql: Sql) => sql`
  (SELECT m.cancelled_at IS NOT NULL OR EXISTS (
     SELECT FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'bounce')
   FROM support_messages s JOIN messages m ON m.support_message_id = s.id
   WHERE s.thread_id = k.thread_id ORDER BY s.created_at, s.id LIMIT 1)
`;

/** Every copy that somebody has or had, the newest first. */
export const personLicences = (sql: Sql, userIds: readonly string[]): Promise<PersonLicence[]> =>
  readLicences(sql, sql`e.user_id = ANY (${[...userIds]}::uuid[])`);

/** Whether a copy that a founder ended can be given back: the money of its order is still ours. */
export const mayGiveBack = ({ status, stopped, order }: PersonLicence): boolean =>
  status === 'revoked' &&
  stopped === 'ended' &&
  (order === null || ['paid', 'partially_refunded', 'disputed'].includes(order.status));

/** A case for whoever opens its item in the queue; null once it is deleted. */
export async function licenceCaseForQueue(
  sql: Sql,
  caseId: string,
): Promise<{ userId: string; email: string | null; licence: PersonLicence } | null> {
  if (!isUuid(caseId)) return null;
  const [found] = await sql<{ userId: string; email: string | null; licenceId: string }[]>`
    SELECT u.id AS "userId", u.email, e.id AS "licenceId"
    FROM licence_cases k JOIN entitlements e ON e.id = k.entitlement_id
    JOIN users u ON u.id = e.user_id WHERE k.id = ${caseId}
  `;
  if (!found) return null;
  const [licence] = await readLicences(sql, sql`e.id = ${found.licenceId}`);
  return licence ? { userId: found.userId, email: found.email, licence } : null;
}

/** The copy whose case a conversation is about; null for any other conversation. */
export async function licenceOfThread(sql: Sql, threadId: string): Promise<PersonLicence | null> {
  const [licence] = await readLicences(
    sql,
    sql`e.id = (SELECT entitlement_id FROM licence_cases WHERE thread_id = ${threadId})`,
  );
  return licence ?? null;
}

/** The copies of somebody's about which a case is open, the newest first. */
export const openLicenceCases = (sql: Sql, userId: string): Promise<PersonLicence[]> =>
  readLicences(
    sql,
    sql`e.user_id = ${userId} AND EXISTS (
      SELECT FROM licence_cases o WHERE o.entitlement_id = e.id AND o.ended_at IS NULL)`,
  );

/** Records that a founder looked at an open case. */
export async function markLicenceLooked(
  tx: postgres.TransactionSql,
  caseId: string,
  now: Date,
): Promise<void> {
  await tx`
    UPDATE licence_cases SET looked_at = greatest(looked_at, ${now})
    WHERE id = ${caseId} AND ended_at IS NULL
  `;
}
