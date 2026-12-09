import { canonicalEmail, STORED_MESSAGE_KIND, type MessageKind } from '@sp/domain';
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
  /** E1 to E3 (T31). */
  sequenceStep?: 1 | 2 | 3 | null;
  variantId?: string | null;
  /** The request that caused it, carried into the job's logs (plan 3.8). */
  requestId: string;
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
 * key for a different message is refused. The database enforces the rest: at most three sequence
 * emails per lead (T31), the recipient of a sequence email being the lead, a creator on nudges,
 * recaps and service messages.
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
    kind,
    sequence_step: input.sequenceStep ?? null,
    template_id: input.templateId,
    variant_id: input.variantId ?? null,
  };
  const [inserted] = await tx<{ id: string }[]>`
    INSERT INTO messages (recipient, creator_id, lead_id, kind, sequence_step, template_id,
                          variant_id, idempotency_key)
    VALUES (${row.recipient}, ${row.creator_id}, ${row.lead_id}, ${row.kind},
            ${row.sequence_step}, ${row.template_id}, ${row.variant_id}, ${input.idempotencyKey})
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id
  `;
  if (inserted) {
    await queue.send(
      MESSAGE_SEND_JOB,
      { requestId: input.requestId, payload: { messageId: inserted.id } },
      tx,
    );
    return { id: inserted.id, queued: true };
  }
  const [existing] = await tx<(typeof row & { id: string })[]>`
    SELECT id, recipient, creator_id, lead_id, kind, sequence_step, template_id, variant_id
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
  kind: 'sequence' | 'nudge' | 'service' | 'recap' | 'launch';
  creatorId: string | null;
  leadId: string | null;
  sequenceStep: number | null;
  templateId: string;
  variantId: string | null;
  idempotencyKey: string;
  sentAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: MessageCancelReason | null;
  /** A try failed in a way that leaves open whether Resend accepted it. */
  maybeSentAt: Date | null;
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
): Promise<QueuedMessage | null> {
  const [row] = await tx<QueuedMessage[]>`
    SELECT id, recipient, kind, creator_id AS "creatorId", lead_id AS "leadId",
           sequence_step AS "sequenceStep", template_id AS "templateId", variant_id AS "variantId",
           idempotency_key AS "idempotencyKey", sent_at AS "sentAt",
           cancelled_at AS "cancelledAt", cancel_reason AS "cancelReason",
           maybe_sent_at AS "maybeSentAt", created_at AS "createdAt"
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
 * Marks an unsent message as possibly received: a try failed in a way that leaves open whether
 * Resend accepted it. Written after that try's transaction rolled back; the first mark stays.
 */
export async function markMaybeSent(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
  now: Date,
): Promise<void> {
  await sql`
    UPDATE messages SET maybe_sent_at = ${now}
    WHERE id = ${id} AND maybe_sent_at IS NULL AND sent_at IS NULL AND cancelled_at IS NULL
  `;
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
