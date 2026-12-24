import { REPLIES_READ_PER_SENDER } from '@sp/config';
import {
  normalizeEmail,
  open,
  seal,
  uuidv7,
  withoutLinkTokens,
  type AutomaticMail,
  type Keyring,
  type SenderCheck,
} from '@sp/domain';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';

/**
 * Replies to our emails (plan 4.1 `inbound_replies`, 11.3 step 1): each is stored once, matched to
 * the lead or creator it came from, with its words sealed, and a job classifies it. What someone
 * wrote is opened only to classify it or to show it to a founder: it never reaches a log, a job's
 * payload or a queue item.
 */

/** The job that classifies a stored reply; `{ replyId }` is its payload. */
export const REPLY_CLASSIFY_JOB = 'reply-classify';

/** Its retry policy: about two hours of backoff in all (30 s doubling to an hour). */
export const REPLY_CLASSIFY_POLICY = {
  retryLimit: 8,
  retryDelaySeconds: 30,
  retryDelayMaxSeconds: 3600,
  expireInSeconds: 300,
} as const;

/** What a reply says, as it is sealed. */
export interface ReplyWords {
  subject: string;
  /** The sender's own words, history stripped; empty when they wrote none. */
  text: string;
  /** Only quoted history was there, so `text` is all of it. */
  whole: boolean;
  /** How many files came with it. They are not kept. */
  attachments: number;
}

const sealContext = (replyId: string) => `reply:${replyId}`;

/** What a stored reply says. Throws when it was changed, or sealed for another row. */
export function openReplyWords(
  keyring: Keyring,
  reply: { id: string; body_encrypted: Buffer; body_key_version: number },
): ReplyWords {
  const sealed = { ciphertext: reply.body_encrypted, keyVersion: reply.body_key_version };
  return JSON.parse(open(keyring, sealed, sealContext(reply.id)).toString('utf8')) as ReplyWords;
}

export interface IncomingReply {
  /** `<source>:<its own ID there>`: one row, however often it is delivered. */
  providerMessageId: string;
  /** The `From` address, as addresses are stored. */
  sender: string;
  senderCheck: SenderCheck;
  words: ReplyWords;
  /** A program sent it, by its headers. */
  automatic: AutomaticMail | null;
  receivedAt: Date;
}

export type StoreReplyResult =
  | { status: 'repeated' }
  | {
      status: 'stored';
      id: string;
      from: 'lead' | 'creator' | 'unknown';
      /**
       * What happens to it: `classify` queued the job, `automatic` was sent by a program, so there
       * is nothing to classify and no one to answer, and `over_limit` is past what one address may
       * send in a day.
       */
      next: 'classify' | 'automatic' | 'over_limit';
    };

/** Who an address belongs to: the account it signs in with, or the lead it was imported as. */
async function senderOf(
  tx: postgres.TransactionSql,
  sender: string,
): Promise<{ leadId: string | null; creatorId: string | null }> {
  let normalized: string;
  try {
    normalized = normalizeEmail(sender);
  } catch {
    return { leadId: null, creatorId: null };
  }
  // A lead who signed up with another address is the creator they became. A closed account is
  // nobody's: a reply from its address is a stranger's again, or its lead's.
  const [creator] = await tx<{ id: string }[]>`
    SELECT c.id FROM creators c JOIN users u ON u.id = c.user_id
    WHERE u.deleted_at IS NULL AND c.status <> 'closed'
      AND (u.email_normalized = ${normalized}
           OR c.id = (SELECT creator_id FROM leads WHERE email_normalized = ${normalized}))
    ORDER BY u.email_normalized = ${normalized} DESC
    LIMIT 1
  `;
  if (creator) return { leadId: null, creatorId: creator.id };
  const [lead] = await tx<{ id: string }[]>`
    SELECT id FROM leads WHERE email_normalized = ${normalized}
  `;
  return { leadId: lead?.id ?? null, creatorId: null };
}

/**
 * Stores a reply and queues the job that classifies it, in one transaction, so both happen or
 * neither does. The same message again changes nothing. A sender who is neither a lead nor a
 * creator is stored too, as nobody's.
 */
export async function storeReply(
  sql: postgres.Sql,
  deps: { queue: TransactionalQueue; sealing: Keyring },
  reply: IncomingReply,
  context: { requestId: string; now: Date },
): Promise<StoreReplyResult> {
  const id = uuidv7();
  const words = { ...reply.words, text: withoutLinkTokens(reply.words.text) };
  const sealed = seal(deps.sealing, JSON.stringify(words), sealContext(id));
  return sql.begin(async (tx) => {
    const { leadId, creatorId } = await senderOf(tx, reply.sender);
    const stored = await tx`
      INSERT INTO inbound_replies (id, sender, sender_check, lead_id, creator_id,
                                   provider_message_id, body_encrypted, body_key_version,
                                   received_at)
      VALUES (${id}, ${reply.sender}, ${reply.senderCheck}, ${leadId}, ${creatorId},
              ${reply.providerMessageId}, ${sealed.ciphertext}, ${sealed.keyVersion},
              ${reply.receivedAt})
      ON CONFLICT (provider_message_id) DO NOTHING
    `;
    if (stored.count === 0) return { status: 'repeated' };
    const from = creatorId ? 'creator' : leadId ? 'lead' : 'unknown';

    // Some tools people write with add a mailing list's headers, so a lead or a creator is read.
    if (reply.automatic && (reply.automatic !== 'list' || from === 'unknown')) {
      await tx`
        UPDATE inbound_replies
        SET model = 'headers', classification = ${tx.json({
          category: 'auto_reply',
          channel_urls: [],
          question_topics: [],
          needs_human: false,
          confidence: 'high',
          summary: 'Sent by a program, by its headers.',
        })}
        WHERE id = ${id}
      `;
      return { status: 'stored', id, from, next: 'automatic' };
    }

    const [day] = await tx<{ replies: number }[]>`
      SELECT count(*)::int AS replies FROM inbound_replies
      WHERE sender = ${reply.sender} AND model IS DISTINCT FROM 'headers'
        AND received_at > ${reply.receivedAt}::timestamptz - interval '24 hours'
        AND received_at <= ${reply.receivedAt}
    `;
    const replies = day?.replies ?? 0;
    if (replies > REPLIES_READ_PER_SENDER) {
      // One item says so; an address that writes a thousand times must not fill the queue.
      if (replies === REPLIES_READ_PER_SENDER + 1) {
        await openQueueItem(tx, {
          kind: 'reply',
          subject: `inbound_reply:${id}`,
          evidence: {
            why: `This address wrote over ${REPLIES_READ_PER_SENDER} times in a day; later ones wait unread`,
            category: null,
            topics: [],
          },
          now: context.now,
        });
      }
      return { status: 'stored', id, from, next: 'over_limit' };
    }
    await deps.queue.send(
      REPLY_CLASSIFY_JOB,
      { requestId: context.requestId, payload: { replyId: id } },
      tx,
    );
    return { status: 'stored', id, from, next: 'classify' };
  }) as Promise<StoreReplyResult>;
}
