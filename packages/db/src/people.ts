import {
  isEmailSyntaxOk,
  isUuid,
  normalizeEmail,
  PREFERENCE_CATEGORIES,
  sendPolicy,
  switchIsOn,
  type PreferenceCategory,
} from '@sp/domain';
import type postgres from 'postgres';

import type { LEAD_STATUSES } from './schema/messages';
import { recipientState, type SuppressionReason } from './suppressions';

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Somebody we write to, for the console (plan 14.2 Leads, Messages): a lead, a creator, a notify-me
 * sign-up or whoever else has an account, with whatever else is theirs. One creator, or one address
 * in any spelling (`normalizeEmail`), is one person. A deleted account counts for as long as it has
 * an address, which it keeps while money is on its way to its owner (Privacy Policy 23.1).
 */
export interface Person {
  /** Their handle, or the name they gave on the form. */
  name: string | null;
  creatorId: string | null;
  /**
   * Their accounts, the creator's first. Somebody can have one more, to play with, at the address
   * that they gave us as a lead.
   */
  userIds: string[];
  leadIds: string[];
  signupIds: string[];
  /** Every address we have for them, each mailbox once: their accounts' first, then the newest. */
  emails: string[];
}

/**
 * Whoever has this ID as a creator, a lead, a notify-me sign-up or an account; null when nobody
 * does.
 */
export async function personOf(sql: Sql, id: string): Promise<Person | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<Person[]>`
    WITH named AS (
      SELECT c.id AS creator_id, u.email_normalized AS address
      FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${id}
      UNION ALL
      SELECT creator_id, email_normalized FROM leads WHERE id = ${id}
      UNION ALL
      SELECT NULL, email_normalized FROM notify_signups WHERE id = ${id}
      UNION ALL
      SELECT c.id, u.email_normalized FROM users u LEFT JOIN creators c ON c.user_id = u.id
      WHERE u.id = ${id} AND u.email IS NOT NULL
    ), creator AS (
      SELECT c.id, c.handle, u.email_normalized FROM creators c JOIN users u ON u.id = c.user_id
      WHERE c.id = coalesce(
        (SELECT creator_id FROM named),
        (SELECT l.creator_id FROM leads l JOIN named ON named.address = l.email_normalized),
        (
          SELECT mine.id FROM creators mine JOIN users who ON who.id = mine.user_id
          JOIN named ON named.address = who.email_normalized
          -- The one whose account is open, or else the last who closed theirs.
          ORDER BY who.deleted_at DESC NULLS FIRST LIMIT 1
        )
      )
    ), addresses AS (
      SELECT address FROM named
      UNION SELECT email_normalized FROM creator
      UNION SELECT l.email_normalized FROM leads l JOIN creator ON l.creator_id = creator.id
    ), accounts AS (
      SELECT u.id, u.email, u.email_normalized, u.created_at,
             CASE WHEN c.id IS NOT NULL THEN 1 WHEN u.deleted_at IS NULL THEN 2 ELSE 3 END AS place
      FROM users u LEFT JOIN creators c ON c.user_id = u.id
      WHERE c.id = (SELECT id FROM creator)
        -- Another creator, at the address of this one's lead, has a page of their own.
        OR (c.id IS NULL AND u.email_normalized IN (SELECT address FROM addresses))
    ), theirs AS (
      SELECT l.id, l.name, l.email, l.email_normalized, l.created_at FROM leads l
      WHERE l.email_normalized IN (SELECT address FROM addresses)
    ), signups AS (
      SELECT id, email, email_normalized, created_at FROM notify_signups
      WHERE email_normalized IN (SELECT address FROM addresses)
    ), mailboxes AS (
      SELECT DISTINCT ON (email_normalized) email, place, created_at FROM (
        SELECT email, email_normalized, place, created_at FROM accounts
        UNION ALL SELECT email, email_normalized, 4, created_at FROM theirs
        UNION ALL SELECT email, email_normalized, 4, created_at FROM signups
      ) every_one
      -- The account of somebody who has gone has no address any more.
      WHERE email IS NOT NULL ORDER BY email_normalized, place, created_at DESC
    )
    SELECT coalesce(
             (SELECT handle FROM creator),
             (SELECT name FROM theirs WHERE name IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1)
           ) AS name,
           (SELECT id FROM creator) AS "creatorId",
           ARRAY(SELECT id FROM accounts ORDER BY place, created_at DESC, id DESC) AS "userIds",
           ARRAY(SELECT id FROM theirs ORDER BY created_at DESC, id DESC) AS "leadIds",
           ARRAY(SELECT id FROM signups ORDER BY created_at DESC, id DESC) AS "signupIds",
           ARRAY(SELECT email FROM mailboxes ORDER BY place, created_at DESC, email) AS emails
    FROM named
  `;
  return row ?? null;
}

/** What somebody is to us, as their page in the console says it. */
export interface PersonFacts {
  /** The creator they are. */
  creator: { handle: string; status: string; since: Date } | null;
  /** Their first account. `deleted`: only its address is left, until what is open is settled. */
  account: { since: Date; deleted: boolean } | null;
  /** Their leads, the newest first. */
  leads: {
    id: string;
    email: string;
    status: (typeof LEAD_STATUSES)[number];
    importedAt: Date;
  }[];
  /** The games whose launch email they asked for; `confirmed` once they pressed the button. */
  waitsFor: { game: string; confirmed: boolean }[];
}

export async function personFacts(
  sql: Sql,
  person: Pick<Person, 'creatorId' | 'userIds' | 'leadIds' | 'signupIds'>,
): Promise<PersonFacts> {
  const { creatorId, userIds, leadIds, signupIds } = person;
  const [creator] = await sql<NonNullable<PersonFacts['creator']>[]>`
    SELECT handle, status, created_at AS since FROM creators WHERE id = ${creatorId}
  `;
  const [account] = await sql<NonNullable<PersonFacts['account']>[]>`
    SELECT created_at AS since, deleted_at IS NOT NULL AS deleted FROM users
    WHERE id = ${userIds[0] ?? null}
  `;
  const leads = await sql<PersonFacts['leads']>`
    SELECT id, email, status, created_at AS "importedAt" FROM leads
    WHERE id = ANY (${leadIds}::uuid[]) ORDER BY created_at DESC, id DESC
  `;
  // One game once: whoever signed up with two addresses waits for it all the same.
  const waitsFor = await sql<PersonFacts['waitsFor']>`
    SELECT g.title AS game, bool_or(n.confirmed_at IS NOT NULL) AS confirmed
    FROM notify_signups n JOIN games g ON g.id = n.game_id
    WHERE n.id = ANY (${signupIds}::uuid[]) GROUP BY g.id, g.title ORDER BY g.title
  `;
  return {
    creator: creator ? { ...creator } : null,
    account: account ? { ...account } : null,
    leads: [...leads],
    waitsFor: [...waitsFor],
  };
}

/** Somebody that a search found. */
export interface FoundPerson {
  /** `personOf` knows them by it. */
  id: string;
  /** What they are to us first. */
  kind: 'creator' | 'lead' | 'signup' | 'account';
  name: string | null;
  /** Null when no address is left of a creator whose account is closed. */
  email: string | null;
  since: Date;
  /** The account that they had is closed. */
  closed: boolean;
  /** One of their addresses is the very one that was typed. */
  exact: boolean;
}

/**
 * Whoever has what a founder typed in an address, a name, a handle, a code or a channel of theirs
 * (plan 14.2 Messages), each once, up to `limit`: first the one whose address it is, then the
 * newest. An address finds its owner in any spelling that is the same mailbox. A creator's handle
 * and code stay when their account is closed (policy 20.4), and find them for good.
 */
export async function findPeople(
  sql: Sql,
  typed: string,
  limit: number,
  {
    others = false,
  }: { /** Only whoever is neither a creator nor a lead. */ others?: boolean } = {},
): Promise<FoundPerson[]> {
  const words = typed.trim();
  // A handle is mostly written with an @ in front, and never holds one.
  const named = words.replace(/^@/, '');
  if (named === '') return [];
  const address = isEmailSyntaxOk(words) ? normalizeEmail(words) : null;
  const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const holds = like(words);
  const names = like(named);
  return sql<FoundPerson[]>`
    WITH hits AS (
      SELECT u.email_normalized AS address, c.id AS creator_id
      FROM users u LEFT JOIN creators c ON c.user_id = u.id
      WHERE u.email_normalized = ${address} OR u.email ILIKE ${holds} OR c.handle ILIKE ${names}
        OR EXISTS (
          SELECT 1 FROM creator_codes k WHERE k.creator_id = c.id AND k.code ILIKE ${names}
        )
        OR EXISTS (
          SELECT 1 FROM channels ch WHERE ch.creator_id = c.id AND ch.display_name ILIKE ${names}
        )
      UNION
      SELECT email_normalized, creator_id FROM leads
      WHERE email_normalized = ${address} OR email ILIKE ${holds} OR name ILIKE ${names}
        OR channel_url_hint ILIKE ${holds}
      UNION
      SELECT email_normalized, NULL FROM notify_signups
      WHERE email_normalized = ${address} OR email ILIKE ${holds}
    ), theirs AS (
      SELECT hits.address, coalesce(
        hits.creator_id,
        (SELECT l.creator_id FROM leads l WHERE l.email_normalized = hits.address),
        (
          SELECT c.id FROM creators c JOIN users u ON u.id = c.user_id
          WHERE u.email_normalized = hits.address
          ORDER BY u.deleted_at DESC NULLS FIRST LIMIT 1
        )
      ) AS creator_id
      FROM hits
    ), people AS (
      SELECT creator_id, CASE WHEN creator_id IS NULL THEN address END AS address,
             bool_or(address = ${address}) IS TRUE AS exact, min(address) AS known
      FROM theirs GROUP BY 1, 2
    )
    SELECT coalesce(c.id, l.id, n.id, u.id) AS id,
           CASE WHEN c.id IS NOT NULL THEN 'creator' WHEN l.id IS NOT NULL THEN 'lead'
                WHEN n.id IS NOT NULL THEN 'signup' ELSE 'account' END AS kind,
           coalesce(c.handle, l.name) AS name,
           coalesce(cu.email, l.email, n.email, u.email, p.known) AS email,
           coalesce(c.created_at, l.created_at, n.created_at, u.created_at) AS since,
           coalesce(c.status = 'closed',
                    l.id IS NULL AND n.id IS NULL AND u.deleted_at IS NOT NULL) AS closed,
           p.exact
    FROM people p
    LEFT JOIN creators c ON c.id = p.creator_id
    LEFT JOIN users cu ON cu.id = c.user_id
    LEFT JOIN leads l ON l.email_normalized = p.address
    LEFT JOIN LATERAL (
      SELECT id, email, created_at FROM notify_signups s WHERE s.email_normalized = p.address
      ORDER BY s.created_at DESC, s.id DESC LIMIT 1
    ) n ON true
    LEFT JOIN LATERAL (
      SELECT id, email, created_at, deleted_at FROM users a WHERE a.email_normalized = p.address
      ORDER BY a.deleted_at DESC NULLS FIRST LIMIT 1
    ) u ON true
    WHERE NOT ${others} OR (c.id IS NULL AND l.id IS NULL)
    ORDER BY p.exact DESC, since DESC, id DESC
    LIMIT ${limit}
  `;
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
  /**
   * Whoever has it closed their account, and is no lead: we start nothing, and write to them only
   * about money that is not settled yet (policy 23.1).
   */
  closed: boolean;
}

export async function addressMail(sql: Sql, email: string, now: Date): Promise<AddressMail> {
  const state = await recipientState(sql, email, now);
  const { suppression: stopped, paused } = state;
  const normalized = normalizeEmail(email);
  const [account] = await sql<{ closed: boolean }[]>`
    SELECT coalesce(bool_and(deleted_at IS NOT NULL), false)
             AND NOT EXISTS (SELECT 1 FROM leads WHERE email_normalized = ${normalized}) AS closed
    FROM users WHERE email_normalized = ${normalized}
  `;
  const closed = account?.closed ?? false;
  const none = closed || (stopped !== null && stopped !== 'unsubscribe');
  return {
    email,
    stopped,
    on: none ? [] : PREFERENCE_CATEGORIES.filter((category) => switchIsOn(category, state)),
    launch: sendPolicy('launch', state).send,
    paused,
    closed,
  };
}
