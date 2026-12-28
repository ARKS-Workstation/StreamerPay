import { mayNudge, type NudgeKind, type NudgeRecipientFacts, type NudgeRefusal } from '@sp/domain';
import type postgres from 'postgres';

import { isCreatorLive } from './dashboard-settings';
import { cancelMessage, queueMessage, type TransactionalQueue } from './messages';
import type { MessageCancelReason } from './schema/messages';
import { recipientState } from './suppressions';

/**
 * Nudges, the messages we start ourselves (plan 11.4, T32, T33): what the message gate has to know
 * about a creator, and the way into the send queue. `offerNudge` asks the gate as a nudge is
 * queued, and the send job asks it again, with the words, in the transaction that sends it.
 */

/** Ways a nudge ends that may still have reached the creator: they count as one they got. */
export const MAY_HAVE_ARRIVED = [
  'refused_maybe_sent',
  'send_failed',
  'maybe_sent',
] as const satisfies readonly MessageCancelReason[];

/**
 * Of a row `m` of `messages`: it went, or may have, or still waits. One that was stopped before it went
 * told nobody anything, so what it was about can be offered again.
 */
export const notStopped = (
  sql: postgres.Sql | postgres.TransactionSql,
): postgres.PendingQuery<postgres.Row[]> => sql`(
  m.cancelled_at IS NULL OR m.cancel_reason = ANY (${MAY_HAVE_ARRIVED}::text[])
)`;

/**
 * What the gate goes by for a nudge to a creator. An action of theirs is anything that they did
 * since: a funnel event about them (a first sale too, which makes most nudges out of date), a
 * sign-in or a visit to the dashboard, a stream, a video, and an email that they wrote.
 */
export async function nudgeFacts(
  tx: postgres.TransactionSql,
  nudge: { kind: NudgeKind; creatorId: string; recipient: string; queuedAt: Date },
  now: Date,
): Promise<NudgeRecipientFacts> {
  const [row] = await tx<
    Pick<NudgeRecipientFacts, 'switchedOn' | 'accountOpen' | 'lastNudgeAt' | 'lastActionAt'>[]
  >`
    SELECT
      coalesce((SELECT is_on FROM runtime_switches WHERE name = 'agent_nudges'), false)
        AS "switchedOn",
      c.status IN ('active', 'paused') AND u.deleted_at IS NULL AS "accountOpen",
      (SELECT max(coalesce(sent_at, cancelled_at)) FROM messages
       WHERE creator_id = c.id AND kind = 'nudge'
         AND (sent_at IS NOT NULL OR cancel_reason = ANY (${MAY_HAVE_ARRIVED}::text[])))
        AS "lastNudgeAt",
      greatest(
        (SELECT max(occurred_at) FROM funnel_events WHERE subject_id = c.id),
        (SELECT max(greatest(created_at, last_seen_at)) FROM sessions WHERE user_id = u.id),
        (SELECT max(started_at) FROM streams WHERE creator_id = c.id),
        -- One that will go public later is no action yet.
        (SELECT max(published_at) FROM videos WHERE creator_id = c.id AND published_at <= ${now}),
        (SELECT max(received_at) FROM inbound_replies
         WHERE creator_id = c.id
           AND coalesce(human_label, classification ->> 'category') IS DISTINCT FROM 'auto_reply')
      ) AS "lastActionAt"
    FROM creators c JOIN users u ON u.id = c.user_id
    WHERE c.id = ${nudge.creatorId}
  `;
  if (!row) throw new Error('no such creator');
  return {
    kind: nudge.kind,
    now,
    ...row,
    recipient: await recipientState(tx, nudge.recipient, now),
    live: await isCreatorLive(tx, nudge.creatorId, now),
    queuedAt: nudge.queuedAt,
  };
}

/** What became of a nudge that was offered. */
export type NudgeOffer =
  /** It goes with the next look of the send job, or once their stream is over. */
  | { status: 'queued'; id: string }
  /** It never goes; its text can wait for their next recap (10.4). */
  | { status: 'blocked'; reason: NudgeRefusal | 'nudge_waiting' }
  /** The same nudge was offered before, whatever became of it. */
  | { status: 'repeated'; id: string };

/**
 * Queues a nudge to a creator if the gate has nothing against one now, in the caller's transaction.
 * Someone live may get it when they are done, so it is queued. A creator has one nudge waiting at a
 * time, and the same key is one nudge however often it is offered.
 */
export async function offerNudge(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  nudge: {
    kind: NudgeKind;
    creatorId: string;
    templateId: string;
    variantId?: string | null;
    idempotencyKey: string;
    requestId: string;
    now: Date;
    /** When what it is about came up, if that was earlier: they may have acted on it since. */
    since?: Date;
  },
): Promise<NudgeOffer> {
  const { kind, creatorId, idempotencyKey, now, since = now } = nudge;
  // Two offers for one creator take turns, so the second sees the first.
  const [creator] = await tx<{ email: string | null }[]>`
    SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id
    WHERE c.id = ${creatorId} FOR NO KEY UPDATE OF c
  `;
  if (!creator) throw new Error('no such creator');
  // Only an account that was closed has no address (policy 23.1).
  if (creator.email === null) return { status: 'blocked', reason: 'account_not_open' };
  const earlier = await tx<{ id: string; same: boolean }[]>`
    SELECT id, idempotency_key = ${idempotencyKey} AS same FROM messages
    WHERE idempotency_key = ${idempotencyKey}
       OR (creator_id = ${creatorId} AND kind = 'nudge' AND sent_at IS NULL AND cancelled_at IS NULL)
  `;
  const same = earlier.find((message) => message.same);
  if (same) return { status: 'repeated', id: same.id };
  if (earlier.length > 0) return { status: 'blocked', reason: 'nudge_waiting' };

  const { email: recipient } = creator;
  const facts = await nudgeFacts(tx, { kind, creatorId, recipient, queuedAt: since }, now);
  const decision = mayNudge(facts);
  if (!decision.send && !decision.wait) return { status: 'blocked', reason: decision.reason };
  const { id } = await queueMessage(tx, queue, { ...nudge, recipient });
  return { status: 'queued', id };
}

/**
 * Cancels the nudge that waits for a creator, if one does: they did what it asks for, such as
 * adding the link it is about (10.4). One that is being sent at this moment is let go. The send job
 * looks for such actions itself (`nudgeFacts`); this is for one that leaves no trace it could find.
 */
export async function cancelQueuedNudge(
  tx: postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<boolean> {
  const [waiting] = await tx<{ id: string; maybeSent: boolean }[]>`
    SELECT m.id, EXISTS (
      SELECT 1 FROM message_send_attempts a WHERE a.message_id = m.id AND NOT a.withdrawn
    ) AS "maybeSent"
    FROM messages m
    WHERE m.creator_id = ${creatorId} AND m.kind = 'nudge'
      AND m.sent_at IS NULL AND m.cancelled_at IS NULL
    FOR UPDATE SKIP LOCKED
  `;
  if (!waiting) return false;
  await cancelMessage(tx, waiting.id, waiting.maybeSent ? 'maybe_sent' : 'streamer_action', now);
  return true;
}
