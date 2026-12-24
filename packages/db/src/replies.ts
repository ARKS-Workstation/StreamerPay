import { REPLIES_READ_PER_SENDER } from '@sp/config';
import {
  FOUNDER_REASONS,
  normalizeEmail,
  open,
  seal,
  stopRequest,
  uuidv7,
  withoutLinkTokens,
  type AutomaticMail,
  type Keyring,
  type ModelAnswer,
  type ReplyClassification,
  type SenderCheck,
} from '@sp/domain';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { unsubscribeWithin } from './suppressions';

/**
 * Replies to our emails (plan 4.1 `inbound_replies`, 11.3 steps 1 and 2): each is stored once,
 * matched to the lead or creator it came from, with its words sealed, and a job classifies it.
 * Whoever asks us to stop is unsubscribed as the reply is stored, by its words alone, so nothing
 * that is slow or down later can come in between. What someone wrote is opened only to classify it
 * or to show it to a founder: it never reaches a log, a job's payload or a queue item.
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
  /** Whom our emails quoted in it were sent to (`quotedRecipients`): they are asked for too. */
  quotedFor?: readonly string[];
  receivedAt: Date;
}

export type StoreReplyResult =
  | { status: 'repeated' }
  | {
      status: 'stored';
      id: string;
      from: 'lead' | 'creator' | 'unknown';
      /** They asked us to stop, so no more goes to them. */
      stopped: boolean;
      /**
       * What happens to it: `classify` queued the job, `automatic` was sent by a program, so there
       * is nothing to classify and no one to answer, and `over_limit` is past what one address may
       * send in a day.
       */
      next: 'classify' | 'automatic' | 'over_limit';
    };

/** Who an address belongs to: the account it signs in with, or the lead it was imported as. */
async function senderOf(
  sql: postgres.Sql,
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
  const [creator] = await sql<{ id: string }[]>`
    SELECT c.id FROM creators c JOIN users u ON u.id = c.user_id
    WHERE u.deleted_at IS NULL AND c.status <> 'closed'
      AND (u.email_normalized = ${normalized}
           OR c.id = (SELECT creator_id FROM leads WHERE email_normalized = ${normalized}))
    ORDER BY u.email_normalized = ${normalized} DESC
    LIMIT 1
  `;
  if (creator) return { leadId: null, creatorId: creator.id };
  const [lead] = await sql<{ id: string }[]>`
    SELECT id FROM leads WHERE email_normalized = ${normalized}
  `;
  return { leadId: lead?.id ?? null, creatorId: null };
}

/**
 * Unsubscribes whoever asks us to stop at every address we may have for them: the one they wrote
 * from, the ones our emails in their reply went to, and with each the account and the lead it
 * belongs to.
 */
async function stopWriting(
  tx: postgres.TransactionSql,
  addresses: readonly string[],
  now: Date,
): Promise<void> {
  const known = new Set<string>();
  for (const address of addresses) {
    try {
      known.add(normalizeEmail(address));
    } catch {
      // Not an address that we could ever write to.
    }
  }
  const rows = await tx<{ email_normalized: string }[]>`
    WITH theirs AS (
      SELECT c.id FROM creators c JOIN users u ON u.id = c.user_id
      WHERE u.deleted_at IS NULL AND u.email_normalized = ANY (${[...known]})
      UNION
      SELECT creator_id FROM leads
      WHERE creator_id IS NOT NULL AND email_normalized = ANY (${[...known]})
    )
    SELECT unnest(${[...known]}::text[]) AS email_normalized
    UNION
    SELECT u.email_normalized FROM theirs JOIN creators c USING (id) JOIN users u ON u.id = c.user_id
    WHERE u.deleted_at IS NULL
    UNION
    SELECT l.email_normalized FROM theirs JOIN leads l ON l.creator_id = theirs.id
    ORDER BY email_normalized
  `;
  for (const row of rows) {
    await unsubscribeWithin(tx, row.email_normalized, { source: 'reply_filter', now });
  }
}

/** What the headers or the words of a reply said, as the classifier would have. */
const readBy = (
  model: 'headers' | 'keywords',
  category: 'auto_reply' | 'unsubscribe',
  summary: string,
) => ({
  model,
  classification: {
    category,
    channel_urls: [],
    question_topics: [],
    needs_human: false,
    confidence: 'high',
    summary,
  },
});
const BY_HEADERS = readBy('headers', 'auto_reply', 'Sent by a program, by its headers.');
const BY_KEYWORDS = readBy('keywords', 'unsubscribe', 'They ask us to stop writing.');

/**
 * Unsubscribes the sender of a reply that asks for it; then stores the reply and queues the job
 * that classifies it, in one transaction, so both happen or neither does. The request comes first
 * and stands by itself: whatever fails after it, they are not emailed again. It counts whatever
 * else is true of the reply: from a sender we cannot verify, from a program that speaks for an
 * address, past the day's limit. A wrong one costs an email, a missed one a promise.
 *
 * The same message again changes nothing. A sender who is neither a lead nor a creator is stored
 * too, as nobody's.
 */
export async function storeReply(
  sql: postgres.Sql,
  deps: { queue: TransactionalQueue; sealing: Keyring },
  reply: IncomingReply,
  context: { requestId: string; now: Date },
): Promise<StoreReplyResult> {
  const id = uuidv7();
  const words = { ...reply.words, text: withoutLinkTokens(reply.words.text) };
  const [seen] = await sql`
    SELECT 1 FROM inbound_replies WHERE provider_message_id = ${reply.providerMessageId}
  `;
  if (seen) return { status: 'repeated' };
  const { leadId, creatorId } = await senderOf(sql, reply.sender);
  const from = creatorId ? 'creator' : leadId ? 'lead' : 'unknown';
  // Some tools people write with add a mailing list's headers, so a lead or a creator is read.
  const automatic = reply.automatic !== null && (reply.automatic !== 'list' || from === 'unknown');

  const { subject, text, whole } = words;
  const stop = stopRequest({ subject, text, whole, automatic });
  if (stop) {
    const addresses = [reply.sender, ...(reply.quotedFor ?? [])];
    await sql.begin((tx) => stopWriting(tx, addresses, context.now));
  }
  const read = stop && (stop.only || automatic) ? BY_KEYWORDS : automatic ? BY_HEADERS : null;

  const sealed = seal(deps.sealing, JSON.stringify(words), sealContext(id));
  return sql.begin(async (tx) => {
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
    if (read) {
      await tx`
        UPDATE inbound_replies
        SET model = ${read.model}, classification = ${tx.json(read.classification)}
        WHERE id = ${id}
      `;
    }
    const outcome = { status: 'stored', id, from, stopped: stop !== null } as const;
    if (automatic) return { ...outcome, next: 'automatic' };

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
      return { ...outcome, next: 'over_limit' };
    }
    await deps.queue.send(
      REPLY_CLASSIFY_JOB,
      { requestId: context.requestId, payload: { replyId: id } },
      tx,
    );
    return { ...outcome, next: 'classify' };
  }) as Promise<StoreReplyResult>;
}

/**
 * Keeps what the classifier made of a reply, and puts the reply before the founders when code may
 * not act on the answer (P23): a refusal, an answer that was cut off or does not fit the form, one
 * that asks for a person, one that is not sure. A reply is sorted once: an answer that comes after
 * another one, or after a founder's, changes nothing.
 */
export async function recordClassification(
  sql: postgres.Sql,
  input: { replyId: string; answer: ModelAnswer<ReplyClassification>; now: Date },
): Promise<'recorded' | 'already_sorted'> {
  const { replyId, answer, now } = input;
  return sql.begin(async (tx) => {
    const [unsorted] = await tx`
      SELECT 1 FROM inbound_replies
      WHERE id = ${replyId} AND classification IS NULL AND human_label IS NULL
      FOR UPDATE
    `;
    if (!unsorted) return 'already_sorted';
    const said = answer.status === 'answered' ? answer.output : null;
    if (said) {
      await tx`
        UPDATE inbound_replies SET model = ${answer.model}, classification = ${tx.json({ ...said })}
        WHERE id = ${replyId}
      `;
    }
    if (answer.founder) {
      await openQueueItem(tx, {
        kind: 'reply',
        subject: `inbound_reply:${replyId}`,
        evidence: {
          why: FOUNDER_REASONS[answer.founder],
          category: said?.category ?? null,
          topics: said?.question_topics ?? [],
        },
        now,
      });
    }
    return 'recorded';
  });
}
