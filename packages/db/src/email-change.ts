import { CONFIRM_LINK_SECONDS } from '@sp/config';
import { normalizeEmail, PREFERENCE_CATEGORIES, uuidv7 } from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { queueMessage, type TransactionalQueue } from './messages';
import { recipientState, savePreferencesWithin, type SuppressionReason } from './suppressions';

/**
 * A new address for a creator whom our emails no longer reach (Creator Terms 26.6): the old one
 * bounced, or an email of ours was marked as spam there. They type it on their dashboard, a link
 * goes to it, and the account has it once they open that link, signed in to the same account.
 * While our emails reach them there is nothing to change here, and what a founder stopped is for a
 * founder to start again.
 */

/** The template the worker sends the link with. */
export const EMAIL_CHANGE_TEMPLATE_ID = 'account.email_change';

/** Whether an address that is stopped for `reason` can be replaced by the creator. */
export const canReplaceAddress = (
  reason: SuppressionReason | null,
): reason is 'bounce' | 'complaint' => reason === 'bounce' || reason === 'complaint';

/**
 * Sends the link to a creator's new address: the message is queued in one transaction with the
 * look at their old one. Whether another account has the new address is not said here, where
 * anyone's could be typed: only who opens the link hears it.
 */
export async function askEmailChange(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: { creatorId: string; email: string; requestId: string; now: Date },
): Promise<'asked' | 'same_address' | 'not_stopped'> {
  const { creatorId, email, requestId, now } = input;
  return sql.begin(async (tx) => {
    const [user] = await tx<{ email: string }[]>`
      SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${creatorId}
    `;
    if (!user) throw new Error('no such creator');
    const { suppression } = await recipientState(tx, user.email, now);
    if (!canReplaceAddress(suppression)) return 'not_stopped';
    if (normalizeEmail(email) === normalizeEmail(user.email)) return 'same_address';
    await queueMessage(tx, queue, {
      kind: 'confirm',
      recipient: email,
      creatorId,
      templateId: EMAIL_CHANGE_TEMPLATE_ID,
      idempotencyKey: `email_change:${uuidv7()}`,
      requestId,
      now,
    });
    return 'asked';
  });
}

/** Where a link to a new address stands. */
export type EmailChangeState =
  /** It can be confirmed. */
  | 'waiting'
  | 'done'
  | 'expired'
  /** Another account has the address. */
  | 'taken'
  /** Our emails reach their old address again. */
  | 'not_stopped'
  /** They are signed in to another account than the one that asked. */
  | 'other_account';

export interface EmailChangeLink {
  state: EmailChangeState;
  /** The new address, for whoever opened the link in the email to it. */
  email: string;
}

/** Where the link in the email `messageId` stands for the creator who opened it; null if it is none. */
export async function emailChangeLink(
  sql: postgres.Sql | postgres.TransactionSql,
  { messageId, creatorId, now }: { messageId: string; creatorId: string; now: Date },
): Promise<EmailChangeLink | null> {
  const [row] = await sql<
    { email: string; askedAt: Date; asker: string; userId: string; current: string }[]
  >`
    SELECT m.recipient AS email, m.created_at AS "askedAt", m.creator_id AS asker,
           u.id AS "userId", u.email AS current
    FROM messages m JOIN creators c ON c.id = m.creator_id JOIN users u ON u.id = c.user_id
    WHERE m.id = ${messageId} AND m.template_id = ${EMAIL_CHANGE_TEMPLATE_ID}
  `;
  if (!row) return null;
  const { email, askedAt, asker, userId, current } = row;
  const state = async (): Promise<EmailChangeState> => {
    if (asker !== creatorId) return 'other_account';
    const normalized = normalizeEmail(email);
    if (normalized === normalizeEmail(current)) return 'done';
    if (!canReplaceAddress((await recipientState(sql, current, now)).suppression)) {
      return 'not_stopped';
    }
    if (now.getTime() - askedAt.getTime() >= CONFIRM_LINK_SECONDS * 1000) return 'expired';
    const [other] = await sql`
      SELECT 1 FROM users
      WHERE email_normalized = ${normalized} AND id <> ${userId} AND deleted_at IS NULL
    `;
    return other ? 'taken' : 'waiting';
  };
  return { state: await state(), email };
}

const UNIQUE_VIOLATION = '23505';

/**
 * Gives a creator's account the address whose link they opened, if that link still can. Their
 * choices about our emails go along, and a kind that either address has turned off stays off. After
 * an email was marked as spam, all that has a switch stays off until they turn it on.
 */
export async function confirmEmailChange(
  sql: postgres.Sql,
  input: { messageId: string; creatorId: string; now: Date },
): Promise<EmailChangeState | null> {
  const { creatorId, now } = input;
  try {
    return await sql.begin(async (tx) => {
      const [user] = await tx<{ id: string; email: string }[]>`
        SELECT u.id, u.email FROM users u JOIN creators c ON c.user_id = u.id
        WHERE c.id = ${creatorId} FOR UPDATE OF u
      `;
      // Read once the account is ours to change: of two presses, the second finds it done.
      const link = await emailChangeLink(tx, input);
      if (!user || link?.state !== 'waiting') return link?.state ?? null;
      const old = await recipientState(tx, user.email, now);
      const normalized = normalizeEmail(link.email);
      await tx`
        UPDATE users SET email = ${link.email}, email_normalized = ${normalized}
        WHERE id = ${user.id}
      `;
      const off = PREFERENCE_CATEGORIES.filter(
        (category) => old.suppression === 'complaint' || old.preferences[category] === false,
      );
      if (off.length > 0) {
        const choices = Object.fromEntries(off.map((category) => [category, false]));
        await savePreferencesWithin(tx, link.email, choices, now);
      }
      await writeAudit(
        tx,
        {
          actor: 'system:email-change',
          action: 'user.email_change',
          entity: `user:${user.id}`,
          // Never an address: the log is kept for good.
          before: { stopped: old.suppression },
          after: { message: input.messageId },
          reason: 'Their old address was stopped, and they opened the link sent to the new one',
        },
        now,
      );
      return 'done' as const;
    });
  } catch (error) {
    // Somebody signed up with the address a moment ago.
    if ((error as { code?: unknown }).code === UNIQUE_VIOLATION) return 'taken';
    throw error;
  }
}
