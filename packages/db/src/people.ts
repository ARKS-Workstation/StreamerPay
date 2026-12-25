import {
  isUuid,
  PREFERENCE_CATEGORIES,
  sendPolicy,
  switchIsOn,
  type PreferenceCategory,
} from '@sp/domain';
import type postgres from 'postgres';

import { recipientState, type SuppressionReason } from './suppressions';

/**
 * Somebody we write to, for the console (plan 14.2 Leads, Messages): a lead, a creator or a
 * notify-me sign-up, with whatever else is theirs. One account, or one address in any spelling
 * (`normalizeEmail`), is one person.
 */
export interface Person {
  /** Their handle, or the name they gave on the form. */
  name: string | null;
  creatorId: string | null;
  leadIds: string[];
  signupIds: string[];
  /** Every address we have for them, each mailbox once: the account's first, then the newest. */
  emails: string[];
}

/** Whoever has this ID as a creator, a lead or a notify-me sign-up; null when nobody does. */
export async function personOf(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
): Promise<Person | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<Person[]>`
    WITH named AS (
      SELECT c.id AS creator_id, u.email_normalized AS address
      FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${id}
      UNION ALL
      SELECT creator_id, email_normalized FROM leads WHERE id = ${id}
      UNION ALL
      SELECT NULL, email_normalized FROM notify_signups WHERE id = ${id}
    ), creator AS (
      SELECT c.id, c.handle, u.email, u.email_normalized
      FROM creators c JOIN users u ON u.id = c.user_id
      WHERE c.id = coalesce(
        (SELECT creator_id FROM named),
        (SELECT l.creator_id FROM leads l JOIN named ON named.address = l.email_normalized),
        (
          SELECT mine.id FROM creators mine JOIN users who ON who.id = mine.user_id
          JOIN named ON named.address = who.email_normalized WHERE who.deleted_at IS NULL
        )
      )
    ), addresses AS (
      SELECT address FROM named
      UNION SELECT email_normalized FROM creator
      UNION SELECT l.email_normalized FROM leads l JOIN creator ON l.creator_id = creator.id
    ), theirs AS (
      SELECT l.id, l.name, l.email, l.email_normalized, l.created_at FROM leads l
      WHERE l.email_normalized IN (SELECT address FROM addresses)
    ), signups AS (
      SELECT id, email, email_normalized, created_at FROM notify_signups
      WHERE email_normalized IN (SELECT address FROM addresses)
    ), mailboxes AS (
      SELECT DISTINCT ON (email_normalized) email, place, created_at FROM (
        SELECT email, email_normalized, 1 AS place, now() AS created_at FROM creator
        UNION ALL SELECT email, email_normalized, 2, created_at FROM theirs
        UNION ALL SELECT email, email_normalized, 2, created_at FROM signups
      ) every_one
      -- The account of somebody who has gone has no address any more.
      WHERE email IS NOT NULL ORDER BY email_normalized, place, created_at DESC
    )
    SELECT coalesce(
             (SELECT handle FROM creator),
             (SELECT name FROM theirs WHERE name IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1)
           ) AS name,
           (SELECT id FROM creator) AS "creatorId",
           ARRAY(SELECT id FROM theirs ORDER BY created_at DESC, id DESC) AS "leadIds",
           ARRAY(SELECT id FROM signups ORDER BY created_at DESC, id DESC) AS "signupIds",
           ARRAY(SELECT email FROM mailboxes ORDER BY place, created_at DESC, email) AS emails
    FROM named
  `;
  return row ?? null;
}

/** What still goes to one of somebody's addresses. */
export interface AddressMail {
  email: string;
  /** Why the address is suppressed. After anything but an unsubscribe nothing goes at all. */
  stopped: SuppressionReason | null;
  /** The kinds that they get: a switch of the preferences page each (3.7). */
  on: PreferenceCategory[];
  /** It waits for a game on a notify-me list. */
  launch: boolean;
  /** The creator whose address it is has paused our emails for now (T32). */
  paused: boolean;
}

export async function addressMail(
  sql: postgres.Sql | postgres.TransactionSql,
  email: string,
  now: Date,
): Promise<AddressMail> {
  const state = await recipientState(sql, email, now);
  const { suppression: stopped, paused } = state;
  const nothing = stopped !== null && stopped !== 'unsubscribe';
  return {
    email,
    stopped,
    on: nothing ? [] : PREFERENCE_CATEGORIES.filter((category) => switchIsOn(category, state)),
    launch: sendPolicy('launch', state).send,
    paused,
  };
}
