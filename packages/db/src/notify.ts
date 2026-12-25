import { CONFIRM_LINK_SECONDS } from '@sp/config';
import { canonicalEmail, normalizeEmail, type KeyedHash } from '@sp/domain';
import type postgres from 'postgres';

import { byStoreOrder, isPreLaunch, type StoreGamePage } from './games';
import { unlockInvites } from './invites';
import { recordLinkLive } from './link-live';
import { queueMessage, type TransactionalQueue } from './messages';
import type { NotifyUncounted } from './schema/monitoring';

/**
 * Notify-me lists (plan 9.5, T36, T57): a viewer asks to hear when a game launches, and confirms
 * by email. Every sign-up is a row of its own until one is confirmed, so the first confirmed one
 * keeps the credit, and nobody learns from the form whether an address is on a list.
 */

/** The email that asks for the confirmation, as the worker knows it (`messages.template_id`). */
export const NOTIFY_CONFIRM_TEMPLATE_ID = 'notify-confirm';

export interface NewNotifySignup {
  /** Made by the caller, whose confirmation token comes from it. */
  id: string;
  gameSlug: string;
  email: string;
  /** The streamer's code the browser carries (`creator_codes.id`), which gets the credit. */
  codeId: string | null;
  confirmTokenHash: string;
  /** Why it will not count for that streamer, or null. */
  uncounted: NotifyUncounted | null;
  consentVersion: number;
  ip: KeyedHash | null;
  requestId: string;
  now: Date;
}

/** Whether a game's list takes sign-ups: from its announcement until it launches. */
export async function notifyListOpen(sql: postgres.Sql, gameSlug: string): Promise<boolean> {
  const [game] = await sql<{ status: StoreGamePage['status'] }[]>`
    SELECT status FROM games WHERE slug = ${gameSlug}
  `;
  return game !== undefined && isPreLaunch(game);
}

/**
 * Adds an unconfirmed sign-up and queues its email, together or not at all. `closed` when the
 * game has launched or left the store; null when there is no such game. The same work is done
 * for an address that is already on the list: the email then says so instead (`notifyMail`).
 */
export async function addNotifySignup(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: NewNotifySignup,
): Promise<'added' | 'closed' | null> {
  const email = canonicalEmail(input.email);
  return sql.begin(async (tx) => {
    const [game] = await tx<{ id: string; status: StoreGamePage['status'] }[]>`
      SELECT id, status FROM games WHERE slug = ${input.gameSlug}
    `;
    if (!game) return null;
    if (!isPreLaunch(game)) return 'closed';
    await tx`
      INSERT INTO notify_signups (id, game_id, email, email_normalized, creator_code_id,
                                  confirm_token_hash, uncounted, consent_version, ip_hmac,
                                  ip_key_version, created_at)
      VALUES (${input.id}, ${game.id}, ${email}, ${normalizeEmail(email)}, ${input.codeId},
              ${input.confirmTokenHash}, ${input.uncounted}, ${input.consentVersion},
              ${input.ip?.hash ?? null}, ${input.ip?.keyVersion ?? null}, ${input.now})
    `;
    await queueMessage(tx, queue, {
      kind: 'confirm',
      recipient: email,
      templateId: NOTIFY_CONFIRM_TEMPLATE_ID,
      idempotencyKey: `notify_confirm:${input.id}`,
      notifySignupId: input.id,
      requestId: input.requestId,
    });
    return 'added';
  });
}

/** What a confirmation email is about. */
export interface NotifyMail {
  gameTitle: string;
  confirmTokenHash: string;
  /** This address, however it is written, is on the game's list: there is nothing to confirm. */
  listed: boolean;
}

export async function notifyMail(
  tx: postgres.TransactionSql,
  signupId: string,
): Promise<NotifyMail | null> {
  const [row] = await tx<NotifyMail[]>`
    SELECT g.title AS "gameTitle", s.confirm_token_hash AS "confirmTokenHash",
           EXISTS (
             SELECT 1 FROM notify_signups o
             WHERE o.game_id = s.game_id AND o.email_normalized = s.email_normalized
               AND o.confirmed_at IS NOT NULL AND o.unsubscribed_at IS NULL
           ) AS listed
    FROM notify_signups s JOIN games g ON g.id = s.game_id
    WHERE s.id = ${signupId}
  `;
  return row ?? null;
}

/** A confirmation link, as the page behind it needs it. */
export interface NotifyLink {
  /**
   * `listed`: the address is on the list, by this link or an earlier one. `waiting`: the button
   * puts it there. `expired`: 24 hours have passed since the email went. `closed`: the game
   * launched, or left the store, before anybody confirmed.
   */
  state: 'listed' | 'waiting' | 'expired' | 'closed';
  email: string;
  game: { slug: string; title: string; onSale: boolean };
  /** The code of the streamer it is credited to, while a buyer can use it. */
  code: string | null;
}

interface LinkRow {
  id: string;
  email: string;
  emailNormalized: string;
  gameId: string;
  slug: string;
  title: string;
  status: StoreGamePage['status'];
  code: string | null;
  mailedAt: Date;
}

/**
 * Reads the sign-up a link's token is for, and where it stands. `lock` holds every sign-up of
 * that address for the game until the transaction ends, so two links pressed at once are taken
 * one after the other.
 */
async function readLink(
  sql: postgres.Sql | postgres.TransactionSql,
  tokenHash: string,
  now: Date,
  lock: boolean,
): Promise<{
  row: LinkRow;
  link: NotifyLink;
  /** The confirmed sign-up of the address for the game: there is at most one. */
  earlier: string | null;
} | null> {
  const [row] = await sql<LinkRow[]>`
    SELECT s.id, s.email, s.email_normalized AS "emailNormalized", s.game_id AS "gameId",
           g.slug, g.title, g.status,
           CASE WHEN o.status IN ('active', 'paused') THEN c.code END AS code,
           coalesce(
             (SELECT max(m.sent_at) FROM messages m WHERE m.notify_signup_id = s.id),
             s.created_at
           ) AS "mailedAt"
    FROM notify_signups s
    JOIN games g ON g.id = s.game_id
    LEFT JOIN creator_codes c ON c.id = s.creator_code_id
    LEFT JOIN creators o ON o.id = c.creator_id
    WHERE s.confirm_token_hash = ${tokenHash}
  `;
  if (!row) return null;
  const same = await sql<{ id: string; confirmedAt: Date | null; unsubscribedAt: Date | null }[]>`
    SELECT id, confirmed_at AS "confirmedAt", unsubscribed_at AS "unsubscribedAt"
    FROM notify_signups
    WHERE game_id = ${row.gameId} AND email_normalized = ${row.emailNormalized}
    ORDER BY id
    ${lock ? sql`FOR UPDATE` : sql``}
  `;
  const confirmed = same.find((signup) => signup.confirmedAt !== null);
  let state: NotifyLink['state'] = 'waiting';
  if (confirmed && confirmed.unsubscribedAt === null) state = 'listed';
  else if (!isPreLaunch(row)) state = 'closed';
  else if (now.getTime() >= row.mailedAt.getTime() + CONFIRM_LINK_SECONDS * 1000) state = 'expired';
  return {
    row,
    link: {
      state,
      email: row.email,
      game: { slug: row.slug, title: row.title, onSale: row.status === 'on_sale' },
      code: row.code,
    },
    earlier: confirmed?.id ?? null,
  };
}

/** Where a confirmation link stands; null for a token that is not one of ours. */
export async function notifyLink(
  sql: postgres.Sql,
  tokenHash: string,
  now: Date,
): Promise<NotifyLink | null> {
  return (await readLink(sql, tokenHash, now, false))?.link ?? null;
}

/**
 * Confirms a sign-up (9.5). The first confirmed sign-up of an address for a game keeps the credit:
 * a later one changes nothing, except that it puts an address back that had unsubscribed. Pressing
 * twice, or two links at once, gives one confirmed sign-up. One that counts for a streamer may
 * unlock their invites (12.2), and the first one shows that their link is live (11.7).
 */
export async function confirmNotifySignup(
  sql: postgres.Sql,
  tokenHash: string,
  now: Date,
): Promise<NotifyLink | null> {
  return sql.begin(async (tx) => {
    const found = await readLink(tx, tokenHash, now, true);
    if (!found || found.link.state !== 'waiting') return found?.link ?? null;
    if (found.earlier) {
      await tx`UPDATE notify_signups SET unsubscribed_at = NULL WHERE id = ${found.earlier}`;
    } else {
      const [credited] = await tx<{ creatorId: string | null; counts: boolean }[]>`
        UPDATE notify_signups s SET confirmed_at = ${now} WHERE s.id = ${found.row.id}
        RETURNING s.uncounted IS NULL AS counts,
                  (SELECT creator_id FROM creator_codes c WHERE c.id = s.creator_code_id) AS "creatorId"
      `;
      if (credited?.creatorId && credited.counts) {
        const { creatorId } = credited;
        await unlockInvites(tx, { creatorId, now });
        await recordLinkLive(tx, { creatorId, at: now, source: 'notify_confirm' });
        // For their overlay (9.7). Last, since the streamer's next event waits for this one.
        await tx`
          INSERT INTO sale_events (creator_id, game_id, kind, created_at)
          SELECT ${creatorId}, game_id, 'notify_signup', ${now}
          FROM notify_signups WHERE id = ${found.row.id}
        `;
      }
    }
    return { ...found.link, state: 'listed' as const };
  });
}

/** How many people confirmed a sign-up for a game through a streamer's code. */
export interface NotifyCount {
  slug: string;
  title: string;
  signups: number;
}

/**
 * A streamer's notify-me counters (9.5, T57), one per game that has not launched, in the store's
 * order: confirmed sign-ups under any of their codes, one per person, without throwaway addresses
 * and bursts. Somebody who unsubscribes later still counts, since they did sign up. Numbers only:
 * a streamer never sees an address (AT-39).
 */
export async function notifyCounts(sql: postgres.Sql, creatorId: string): Promise<NotifyCount[]> {
  const rows = await sql<NotifyCount[]>`
    SELECT g.slug, g.title, (
      SELECT count(*)::int
      FROM notify_signups s JOIN creator_codes c ON c.id = s.creator_code_id
      WHERE s.game_id = g.id AND c.creator_id = ${creatorId}
        AND s.confirmed_at IS NOT NULL AND s.uncounted IS NULL
    ) AS signups
    FROM games g
    WHERE g.status IN ('announced', 'playtest')
  `;
  return [...rows].sort(byStoreOrder);
}
