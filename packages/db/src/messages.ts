import {
  canonicalEmail,
  mailPriority,
  STORED_MESSAGE_KIND,
  type MessageKind,
  type StoredMessageKind,
} from '@sp/domain';
import type postgres from 'postgres';

import type { MessageCancelReason } from './schema/messages';

/**
 * The message send pipeline's database side (plan 4.1 messages, 3.7): a message is queued as a
 * `messages` row and a job in one transaction, and the job sends it once, recording the outcome
 * on the row.
 */

/** The worker job that renders and sends a queued message; `{ messageId }` is its payload. */
export const MESSAGE_SEND_JOB = 'message-send';

/**
 * Its retry policy: about two hours of backoff in all (30 s doubling to an hour), well inside the
 * 24 hours Resend keeps an idempotency key, so a retry after a lost answer is never a second
 * email.
 */
export const MESSAGE_SEND_POLICY = {
  retryLimit: 8,
  retryDelaySeconds: 30,
  retryDelayMaxSeconds: 3600,
  expireInSeconds: 300,
} as const;

/** Queues a job inside the caller's transaction (the api's and the worker's queues both can). */
export interface TransactionalQueue {
  send(
    name: string,
    envelope: { requestId: string; payload: object },
    tx: postgres.TransactionSql,
    /** Of the jobs that wait, those of the highest priority run first. Default 0. */
    priority?: number,
  ): Promise<string | null>;
}

export interface QueueMessageInput {
  /** The kind of mail (`MESSAGE_KINDS` in @sp/domain): its switch and sending stream. */
  kind: MessageKind;
  recipient: string;
  /** The template the worker renders it with. */
  templateId: string;
  /** One email per key, ever: `<purpose>:<what it is about>`, such as `sequence:e1:<lead id>`. */
  idempotencyKey: string;
  creatorId?: string | null;
  leadId?: string | null;
  /** The notify-me sign-up it is about (9.5); the recipient is then the sign-up's own address. */
  notifySignupId?: string | null;
  /** The order it is about; the recipient is then its buyer's own address. */
  orderId?: string | null;
  /** The sign-in code it brings (6.1 step 2); the recipient is then where that code goes. */
  signInCodeId?: string | null;
  /** The payout it is about; the recipient is then the creator it went to. */
  payoutId?: string | null;
  /** The founder's answer to a buyer that it carries (14.1); the recipient is then the buyer. */
  supportMessageId?: string | null;
  /** What it tells somebody with an account, and whom (`account-news.ts`). */
  news?: { id: string; userId: string } | null;
  /** E1 to E3 (T31). */
  sequenceStep?: 1 | 2 | 3 | null;
  variantId?: string | null;
  /** The request that caused it, carried into the job's logs (plan 3.8). */
  requestId: string;
  /** When it is queued, by the caller's clock; left out, the database's. */
  now?: Date;
}

/** An idempotency key already used for a different message. */
export class MessageKeyConflictError extends Error {
  constructor(key: string) {
    super(`the idempotency key ${key} is already used for a different message`);
    this.name = 'MessageKeyConflictError';
  }
}

/**
 * Writes a `messages` row and queues its send job, in the caller's transaction, so both happen
 * or neither does. Queuing the same key again changes nothing and queues no second job; the same
 * key for a different message is refused. Mail somebody waits for goes ahead of everything else in
 * the queue, a sign-in code before all (`mailPriority`). The database enforces the rest: at most three sequence
 * emails per lead (T31), the recipient of a sequence email being the lead, of one about a
 * notify-me sign-up or with a sign-in code being the address of that and of one about an order or
 * a support conversation being its buyer, of news for an account being that account, and a creator on nudges, recaps and every other service
 * message.
 */
export async function queueMessage(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  input: QueueMessageInput,
): Promise<{ id: string; queued: boolean }> {
  const kind = STORED_MESSAGE_KIND[input.kind];
  if (!kind) throw new Error(`${input.kind} mail is not sent as a message`);
  const recipient = canonicalEmail(input.recipient);
  const row = {
    recipient,
    creator_id: input.creatorId ?? null,
    lead_id: input.leadId ?? null,
    notify_signup_id: input.notifySignupId ?? null,
    order_id: input.orderId ?? null,
    sign_in_code_id: input.signInCodeId ?? null,
    payout_id: input.payoutId ?? null,
    support_message_id: input.supportMessageId ?? null,
    news_id: input.news?.id ?? null,
    news_user_id: input.news?.userId ?? null,
    kind,
    sequence_step: input.sequenceStep ?? null,
    template_id: input.templateId,
    variant_id: input.variantId ?? null,
  };
  const [inserted] = await tx<{ id: string }[]>`
    INSERT INTO messages (recipient, creator_id, lead_id, notify_signup_id, order_id, payout_id,
                          sign_in_code_id, support_message_id, news_id, news_user_id, kind,
                          sequence_step, template_id, variant_id, idempotency_key, created_at)
    VALUES (${row.recipient}, ${row.creator_id}, ${row.lead_id}, ${row.notify_signup_id},
            ${row.order_id}, ${row.payout_id}, ${row.sign_in_code_id}, ${row.support_message_id},
            ${row.news_id}, ${row.news_user_id}, ${row.kind}, ${row.sequence_step}, ${row.template_id}, ${row.variant_id},
            ${input.idempotencyKey},
            coalesce(${input.now ?? null}::timestamptz, now()))
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id
  `;
  if (inserted) {
    await queue.send(
      MESSAGE_SEND_JOB,
      { requestId: input.requestId, payload: { messageId: inserted.id } },
      tx,
      mailPriority(input.kind),
    );
    return { id: inserted.id, queued: true };
  }
  const [existing] = await tx<(typeof row & { id: string })[]>`
    SELECT id, recipient, creator_id, lead_id, notify_signup_id, order_id, payout_id, sign_in_code_id,
           support_message_id, news_id, news_user_id, kind, sequence_step, template_id, variant_id
    FROM messages WHERE idempotency_key = ${input.idempotencyKey}
  `;
  const same =
    existing &&
    (Object.keys(row) as (keyof typeof row)[]).every((name) => existing[name] === row[name]);
  if (!existing || !same) throw new MessageKeyConflictError(input.idempotencyKey);
  return { id: existing.id, queued: false };
}

/** A queued message as the send job reads it. */
export interface QueuedMessage {
  id: string;
  recipient: string;
  kind: StoredMessageKind;
  creatorId: string | null;
  leadId: string | null;
  notifySignupId: string | null;
  orderId: string | null;
  signInCodeId: string | null;
  payoutId: string | null;
  supportMessageId: string | null;
  newsId: string | null;
  sequenceStep: number | null;
  templateId: string;
  variantId: string | null;
  idempotencyKey: string;
  sentAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: MessageCancelReason | null;
  /**
   * The start of its first try that may have reached Resend (one not withdrawn), or null: it may
   * then have been received, so it is only ever sent again under its own key.
   */
  maybeSentSince: Date | null;
  createdAt: Date;
}

/** Another job holds the message: try again later. */
export class MessageBusyError extends Error {
  constructor(id: string) {
    super(`message ${id} is being sent by another job`);
    this.name = 'MessageBusyError';
  }
}

/**
 * Locks a message for the rest of the transaction, so no two jobs send it at once; null if
 * there is no such message. Throws `MessageBusyError` when another job holds it.
 */
export async function lockMessage(
  tx: postgres.TransactionSql,
  id: string,
  /** The caller's own try, recorded just before (`recordSendAttempt`): not an earlier one. */
  ownAttempt: string | null = null,
): Promise<QueuedMessage | null> {
  const [row] = await tx<QueuedMessage[]>`
    SELECT id, recipient, kind, creator_id AS "creatorId", lead_id AS "leadId",
           notify_signup_id AS "notifySignupId", order_id AS "orderId", payout_id AS "payoutId",
           sign_in_code_id AS "signInCodeId", support_message_id AS "supportMessageId",
           news_id AS "newsId", sequence_step AS "sequenceStep", template_id AS "templateId", variant_id AS "variantId",
           idempotency_key AS "idempotencyKey", sent_at AS "sentAt",
           cancelled_at AS "cancelledAt", cancel_reason AS "cancelReason",
           (SELECT min(a.started_at) FROM message_send_attempts a
            WHERE a.message_id = messages.id AND NOT a.withdrawn
              AND (${ownAttempt}::uuid IS NULL OR a.id <> ${ownAttempt}::uuid)) AS "maybeSentSince",
           created_at AS "createdAt"
    FROM messages WHERE id = ${id}
    FOR UPDATE SKIP LOCKED
  `;
  if (row) return row;
  const [held] = await tx`SELECT 1 FROM messages WHERE id = ${id}`;
  if (held) throw new MessageBusyError(id);
  return null;
}

/**
 * Marks the message sent at `now`, before it goes out: for a nudge this takes its place in the
 * gap (T32), and throws an exclusion violation (23P01) if another nudge holds it.
 */
export async function markMessageSending(
  tx: postgres.TransactionSql,
  id: string,
  now: Date,
): Promise<void> {
  await tx`UPDATE messages SET sent_at = ${now} WHERE id = ${id} AND sent_at IS NULL`;
}

/** Records the provider's message ID on a sent message. */
export async function recordProviderId(
  tx: postgres.TransactionSql,
  id: string,
  providerId: string,
): Promise<void> {
  await tx`UPDATE messages SET provider_id = ${providerId} WHERE id = ${id}`;
}

/**
 * Records a try at sending a message, committed at once, before the send's transaction starts (so
 * no lock is held while it waits for a connection): a try that dies with the worker still leaves
 * it. The try withdraws it if it ends without asking Resend, or Resend certainly did not take it.
 */
export async function recordSendAttempt(
  sql: postgres.Sql,
  messageId: string,
  now: Date,
): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO message_send_attempts (message_id, started_at) VALUES (${messageId}, ${now})
    RETURNING id
  `;
  if (!row) throw new Error('the send attempt was not recorded');
  return row.id;
}

/** Withdraws a try Resend certainly did not accept: rate limited, refused, or never sent. */
export async function withdrawSendAttempt(sql: postgres.Sql, attemptId: string): Promise<void> {
  await sql`UPDATE message_send_attempts SET withdrawn = true WHERE id = ${attemptId}`;
}

/** Forgets a message's tries once it is sent or cancelled: they matter only while it may go. */
export async function clearSendAttempts(sql: postgres.Sql, messageId: string): Promise<void> {
  await sql`DELETE FROM message_send_attempts WHERE message_id = ${messageId}`;
}

/** Records that a queued message will not go, and why. */
export async function cancelMessage(
  tx: postgres.TransactionSql,
  id: string,
  reason: MessageCancelReason,
  now: Date,
): Promise<void> {
  await tx`
    UPDATE messages SET cancelled_at = ${now}, cancel_reason = ${reason}
    WHERE id = ${id} AND sent_at IS NULL AND cancelled_at IS NULL
  `;
}
