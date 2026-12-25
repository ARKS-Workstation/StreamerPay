import { randomUUID } from 'node:crypto';

import { tellCreator, type TransactionalQueue } from '@sp/db';
import { emailChangeToken, NEW_ADDRESS_PATH, parseKeyring, type NoticeText } from '@sp/domain';
import type { Sql } from 'postgres';

import { e2eState, withAdmin } from './db';

/** What a creator is told on their dashboard, set up as the worker and Resend's events leave it. */

/** Nothing here sends mail: the message waits. */
const queue: TransactionalQueue = { send: () => Promise.resolve('job') };

/** Tells a creator something, as a founder's decision would. */
export const tellWith = (sql: Sql, creatorId: string, notice: NoticeText, now = new Date()) =>
  sql.begin((tx) =>
    tellCreator(tx, queue, {
      creatorId,
      notice,
      key: `${notice.kind}:${randomUUID()}`,
      requestId: 'req_e2e_notice',
      now,
    }),
  );
export const tell = (creatorId: string, notice: NoticeText, now?: Date) =>
  withAdmin((sql) => tellWith(sql, creatorId, notice, now));

/** Resend said that an email to this address bounced, or was marked as spam. */
export const stopMail = (email: string, reason: 'bounce' | 'complaint') =>
  withAdmin(
    (sql) => sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${email}, ${reason}, 'resend:evt_e2e') ON CONFLICT DO NOTHING
    `,
  );

const addressLink = (messageId: string) => {
  const keyring = parseKeyring(e2eState().sealingKeys, { min: 32, max: 32 }, 'SEALING_KEYS');
  return `${NEW_ADDRESS_PATH}?t=${emailChangeToken(keyring, messageId)}`;
};

/** The link in the newest email to a new address of theirs, or null if none was queued. */
export async function sentLink(email: string): Promise<string | null> {
  const [message] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      SELECT id FROM messages
      WHERE recipient = ${email} AND template_id = 'account.email_change'
      ORDER BY created_at DESC LIMIT 1
    `,
  );
  return message ? addressLink(message.id) : null;
}

/** A link that a creator asked for `hoursAgo`, made without the form. */
export async function askedLink(creatorId: string, email: string, hoursAgo = 0): Promise<string> {
  const [message] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO messages (id, recipient, creator_id, kind, template_id, idempotency_key,
                            created_at)
      VALUES (uuidv7(), ${email}, ${creatorId}, 'service', 'account.email_change',
              ${`email_change:${randomUUID()}`}, now() - ${`${hoursAgo} hours`}::interval)
      RETURNING id
    `,
  );
  return addressLink(message?.id ?? '');
}
