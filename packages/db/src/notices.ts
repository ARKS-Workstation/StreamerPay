import {
  noticeStart,
  uuidv7,
  type NoticeDelivery,
  type NoticeKind,
  type NoticeText,
} from '@sp/domain';
import type postgres from 'postgres';

import { queueMessage, type TransactionalQueue } from './messages';

/**
 * Notices about our terms and a creator's account (Creator Terms 26.1 (d), 26.6, 34.6, 34.8): each
 * is told once, by email and on their dashboard. Whoever decides something about an account tells
 * the creator in the same transaction (`tellCreator`), so a decision never stands untold.
 */

/** The template the worker sends a notice with. */
export const NOTICE_TEMPLATE_ID = 'account.notice';

/**
 * Tells a creator something, in the caller's transaction: the notice is on their dashboard and its
 * email queued once that commits. The same `key` (`<what>:<which>`) is told once, whatever the
 * text says the second time; `told` is then false. An address our mail does not reach changes
 * nothing here: the dashboard shows the notice all the same. A closed account whose address we have
 * deleted (policy 23.1) gets the notice alone, as our record of it, unless `to` is given: the address
 * it had until this very transaction closed it.
 */
export async function tellCreator(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  input: {
    creatorId: string;
    notice: NoticeText;
    key: string;
    to?: string | null;
    requestId: string;
    now: Date;
  },
): Promise<{ id: string; told: boolean }> {
  const { creatorId, notice, key, requestId, now } = input;
  // Whoever tells the same creator at the same moment waits here, and then sees this one.
  const [creator] = await tx<{ email: string | null }[]>`
    SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id
    WHERE c.id = ${creatorId} FOR NO KEY UPDATE OF c
  `;
  if (!creator) throw new Error('no such creator');
  const [told] = await tx<{ id: string }[]>`
    SELECT id FROM account_notices WHERE creator_id = ${creatorId} AND key = ${key}
  `;
  if (told) return { id: told.id, told: false };
  const id = uuidv7();
  const address = input.to ?? creator.email;
  const email =
    address === null
      ? null
      : await queueMessage(tx, queue, {
          kind: 'account_notice',
          recipient: address,
          creatorId,
          templateId: NOTICE_TEMPLATE_ID,
          idempotencyKey: `notice:${id}`,
          requestId,
          now,
        });
  await tx`
    INSERT INTO account_notices (id, creator_id, kind, key, subject, body, message_id, created_at)
    VALUES (${id}, ${creatorId}, ${notice.kind}, ${key}, ${notice.subject}, ${notice.body},
            ${email?.id ?? null}, ${now})
  `;
  return { id, told: true };
}

/** The words of the notice that a message carries; null for a message that carries none. */
export async function noticeMail(
  tx: postgres.TransactionSql,
  messageId: string,
): Promise<{ subject: string; body: string } | null> {
  const [row] = await tx<{ subject: string; body: string }[]>`
    SELECT subject, body FROM account_notices WHERE message_id = ${messageId}
  `;
  return row ? { ...row } : null;
}

/** A notice as the dashboard and the console show it. */
export interface AccountNotice {
  id: string;
  kind: NoticeKind;
  subject: string;
  body: string;
  createdAt: Date;
  /** When its email went; null while it waits, and for one that was never sent. */
  emailedAt: Date | null;
  /** We know that the email did not reach them. */
  undelivered: boolean;
  shownAt: Date | null;
  readAt: Date | null;
  /** When a period that it begins began (34.8); null while that has not come. */
  startedAt: Date | null;
}

/**
 * How an email that carried a notice went: the columns of a `NoticeDelivery`. The notice says it itself
 * where the record of the email went with an account that its owner closed (migration 0260).
 */
const delivery = (sql: postgres.Sql | postgres.TransactionSql) => sql`
  n.created_at AS "createdAt", coalesce(m.sent_at, n.emailed_at) AS "emailedAt",
  (n.undelivered OR m.cancelled_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'bounce'
  )) AS undelivered,
  n.shown_at AS "shownAt"
`;

/** How each of these notices reached whom it was for, by its ID. */
export async function noticeDeliveries(
  sql: postgres.Sql | postgres.TransactionSql,
  ids: readonly string[],
): Promise<ReadonlyMap<string, NoticeDelivery>> {
  const rows = await sql<(NoticeDelivery & { id: string })[]>`
    SELECT n.id, ${delivery(sql)}
    FROM account_notices n LEFT JOIN messages m ON m.id = n.message_id
    WHERE n.id = ANY (${[...ids]}::uuid[])
  `;
  return new Map(rows.map(({ id, ...reached }) => [id, reached]));
}

/** A creator's notices, the newest first. */
export async function creatorNotices(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<AccountNotice[]> {
  const rows = await sql<Omit<AccountNotice, 'startedAt'>[]>`
    SELECT n.id, n.kind, n.subject, n.body, n.read_at AS "readAt", ${delivery(sql)}
    FROM account_notices n LEFT JOIN messages m ON m.id = n.message_id
    WHERE n.creator_id = ${creatorId}
    ORDER BY n.created_at DESC, n.id DESC
  `;
  return rows.map((row) => ({ ...row, startedAt: noticeStart(row, now) }));
}

/** What a creator has not read yet, for the banner on their dashboard. */
export interface UnreadNotices {
  /** The kind of each. */
  kinds: NoticeKind[];
  newest: Pick<AccountNotice, 'id' | 'subject'>;
  /** Their dashboard has shown that there are some, the newest included. */
  shown: boolean;
}

export async function unreadNotices(
  sql: postgres.Sql,
  creatorId: string,
): Promise<UnreadNotices | null> {
  const [row] = await sql<
    { id: string; subject: string; shown: boolean; kinds: UnreadNotices['kinds'] }[]
  >`
    SELECT id, subject, shown_at IS NOT NULL AS shown, array_agg(kind) OVER () AS kinds
    FROM account_notices
    WHERE creator_id = ${creatorId} AND read_at IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;
  if (!row) return null;
  const { id, subject, shown, kinds } = row;
  return { kinds, newest: { id, subject }, shown };
}

/**
 * Marks a creator's notices as shown on their dashboard, or as read there, up to the newest one
 * that was on the page: one that arrived since stays new. Only the first time counts.
 */
export async function markNoticesSeen(
  sql: postgres.Sql,
  creatorId: string,
  seen: { newest: string; read: boolean; now: Date },
): Promise<void> {
  const { newest, read, now } = seen;
  await sql`
    UPDATE account_notices n
    SET shown_at = coalesce(n.shown_at, ${now}::timestamptz),
        read_at = CASE WHEN ${read} THEN coalesce(n.read_at, greatest(n.shown_at, ${now}))
                       ELSE n.read_at END
    FROM account_notices last
    WHERE last.id = ${newest} AND last.creator_id = ${creatorId} AND n.creator_id = ${creatorId}
      AND (n.created_at, n.id) <= (last.created_at, last.id)
      AND (n.shown_at IS NULL OR (${read} AND n.read_at IS NULL))
  `;
}

/** Whether a creator was ever told anything. */
export async function hasNotices(sql: postgres.Sql, creatorId: string): Promise<boolean> {
  const [row] = await sql`SELECT 1 FROM account_notices WHERE creator_id = ${creatorId} LIMIT 1`;
  return row !== undefined;
}
