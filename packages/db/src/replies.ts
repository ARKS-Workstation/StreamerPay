import { REPLIES_READ_FROM_STRANGERS, REPLIES_READ_PER_SENDER } from '@sp/config';
import {
  ANSWER_TOPICS,
  normalizeEmail,
  stopRequest,
  uuidv7,
  uuidv7Floor,
  withoutLinkTokens,
  type AutomaticMail,
  type Keyring,
  type ReplyCategory,
  type ReplyClassification,
  type ReplySender,
  type ReplyTopic,
  type SenderCheck,
} from '@sp/domain';
import type postgres from 'postgres';

import { accountAt } from './accounts';
import { openQueueItem } from './founder-queue';
import { keptAccounts } from './kept-accounts';
import type { TransactionalQueue } from './messages';
import { hasSupportEmail, supportKnows, takeSupportEmail } from './support';
import {
  sealReplyWords,
  SORTED_WITHOUT_CLAUDE,
  stopWriting,
  type ReplyWords,
  type StoredReply,
} from './reply-record';
import { liftBlock } from './unblock';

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

/**
 * Hours after which a reply that nothing has sorted counts as forgotten: well past the job's whole
 * retry window. Its job was lost, as when the worker died on its last try.
 */
export const REPLY_SORT_WINDOW_HOURS = 4;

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
  /** It belongs to a support conversation, which waits for a founder now (`support.ts`). */
  | { status: 'support'; id: string; threadId: string; stopped: boolean }
  | {
      status: 'stored';
      id: string;
      from: ReplySender;
      /** They asked us to stop, so no more goes to them. */
      stopped: boolean;
      /**
       * What happens to it: `classify` queued the job, `automatic` was sent by a program, so there
       * is nothing to classify and no one to answer, and `over_limit` is past what is read in a
       * day from one address, or from everyone we do not know.
       */
      next: 'classify' | 'automatic' | 'over_limit';
    };

/** Who an address belongs to, as far as we can tell. */
interface Sender {
  leadId: string | null;
  creatorId: string | null;
  /** They closed their account, and something is still on its way to them (`kept-accounts.ts`). */
  waits: boolean;
}

/**
 * Who an address belongs to: the account whose mailbox it is, an account that is closed and whose
 * address we have kept, or the lead it was imported as. Any other closed account is nobody's: a reply
 * from there is a stranger's again.
 *
 * A lead whose invitation led to an account at another address stays the lead here. Mostly that is one
 * person, but whoever they forwarded the invitation to could have pressed its button, and what a
 * streamer earns is only for the address that they sign in with.
 */
async function senderOf(sql: postgres.Sql, sender: string): Promise<Sender> {
  const nobody: Sender = { leadId: null, creatorId: null, waits: false };
  let normalized: string;
  try {
    normalized = normalizeEmail(sender);
  } catch {
    return nobody;
  }
  const account = await accountAt(sql, sender);
  const [creator] = account
    ? await sql<{ id: string }[]>`
        SELECT id FROM creators WHERE user_id = ${account.id} AND status <> 'closed'
      `
    : [];
  if (creator) return { ...nobody, creatorId: creator.id };
  // Before what an old form says of them: money comes before an invitation.
  const kept = await keptAccounts(sql, sender);
  if (kept.length > 0) {
    const streamer = kept.find(({ creatorId }) => creatorId !== null);
    return { ...nobody, creatorId: streamer?.creatorId ?? null, waits: true };
  }
  const [lead] = await sql<{ id: string }[]>`
    SELECT id FROM leads WHERE email_normalized = ${normalized}
  `;
  return { ...nobody, leadId: lead?.id ?? null };
}

/** What sorted a reply when it was not the model, in the model's own form. */
const sortedBy = (
  model: keyof typeof SORTED_WITHOUT_CLAUDE,
  category: ReplyCategory,
  summary: string,
  sure = true,
): { model: string; classification: ReplyClassification } => ({
  model: SORTED_WITHOUT_CLAUDE[model],
  classification: {
    category,
    channel_urls: [],
    question_topics: [],
    needs_human: !sure,
    confidence: sure ? 'high' : 'low',
    summary,
  },
});
const BY_HEADERS = sortedBy('headers', 'auto_reply', 'Sent by a program, by its headers.');
const BY_KEYWORDS = sortedBy('keywords', 'unsubscribe', 'They ask us to stop writing.');
const UNREAD = 'Not read: past the limit of a day.';

/** A day's limit that a reply is past. */
interface PastLimit {
  sorted: { model: string; classification: ReplyClassification };
  why: string;
  /** None was past it in the day before, so the founders have not been told. */
  first: boolean;
}

/**
 * The limit that a reply just stored is past, or null. Everything that one person sends counts towards
 * their own, however they spell their address, so a machine that goes on writing stays unread. What
 * their mail provider does not vouch for has a count of its own: a flood in their name does not use up
 * what they may write themselves. Of the mail of people we do not know only what was read counts, so a
 * flood of it does not shut everyone out.
 */
async function pastLimit(
  tx: postgres.TransactionSql,
  reply: IncomingReply,
  from: Sender,
): Promise<PastLimit | null> {
  const { sender, senderCheck, receivedAt } = reply;
  const { leadId, creatorId, waits } = from;
  const thatDay = tx`
    received_at > ${receivedAt}::timestamptz - interval '24 hours' AND received_at <= ${receivedAt}
  `;
  const [theirs] = await tx<{ sent: number; told: boolean }[]>`
    SELECT count(*) FILTER (WHERE model IS DISTINCT FROM 'headers')::int AS sent,
           count(*) FILTER (WHERE model = 'sender_limit') > 0 AS told
    FROM inbound_replies
    WHERE (sender = ${sender} OR lead_id = ${leadId}::uuid OR creator_id = ${creatorId}::uuid)
      AND (sender_check = 'pass') = ${senderCheck === 'pass'} AND ${thatDay}
  `;
  if ((theirs?.sent ?? 0) > REPLIES_READ_PER_SENDER) {
    return {
      sorted: sortedBy('sender_limit', 'other', UNREAD, false),
      why: `They wrote over ${REPLIES_READ_PER_SENDER} times in a day; later ones wait unread`,
      first: !theirs?.told,
    };
  }
  if (leadId || creatorId || waits) return null;
  const [strangers] = await tx<{ read: number; told: boolean }[]>`
    SELECT count(*) FILTER (
             WHERE model IS NULL OR model NOT IN ('headers', 'sender_limit', 'strangers_limit')
           )::int AS read,
           count(*) FILTER (WHERE model = 'strangers_limit') > 0 AS told
    FROM inbound_replies WHERE lead_id IS NULL AND creator_id IS NULL AND ${thatDay}
  `;
  if ((strangers?.read ?? 0) <= REPLIES_READ_FROM_STRANGERS) return null;
  return {
    sorted: sortedBy('strangers_limit', 'other', UNREAD, false),
    why: `People we do not know wrote over ${REPLIES_READ_FROM_STRANGERS} times in a day; later ones wait unread`,
    first: !strangers?.told,
  };
}

/**
 * Unsubscribes the sender of a reply that asks for it; then stores the reply and queues the job
 * that classifies it, in one transaction, so both happen or neither does. The request comes first
 * and stands by itself: whatever fails after it, they are not emailed again. It counts whatever
 * else is true of the reply: from a sender we cannot verify, from a program that speaks for an
 * address, past the day's limit. A wrong one costs an email, a missed one a promise.
 *
 * A reply that asks for no stop, from a person whose address is verified, lets our mail through to
 * that address again if a bounce or a complaint had stopped it (Privacy Policy 17.5).
 *
 * What answers our support, or comes from a buyer, goes into the support inbox instead and is not
 * sorted: a person reads it (14.1).
 *
 * The same message again changes nothing. A sender who is neither a lead nor a creator is stored
 * too, as nobody's. One who closed their account and waits for money of ours is still who they were.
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
  if (seen || (await hasSupportEmail(sql, reply.providerMessageId))) return { status: 'repeated' };
  const who = await senderOf(sql, reply.sender);
  const { leadId, creatorId, waits } = who;
  const from = creatorId ? 'creator' : leadId ? 'lead' : 'unknown';
  const known = from !== 'unknown' || waits;
  // Some tools people write with add a mailing list's headers, so whoever we know is read.
  const automatic =
    reply.automatic !== null &&
    (reply.automatic !== 'list' || !(known || (await supportKnows(sql, { ...reply, words }))));

  const { subject, text, whole, quotedFor } = words;
  const stop = stopRequest({ subject, text, whole, automatic });
  if (stop) {
    const input = { source: 'reply_filter', now: context.now, askedAt: reply.receivedAt };
    await sql.begin((tx) => stopWriting(tx, [reply.sender, ...quotedFor], input));
  }
  const read = stop && (stop.only || automatic) ? BY_KEYWORDS : automatic ? BY_HEADERS : null;
  const wrote = { email: reply.sender, now: context.now };
  const wroteAt = reply.receivedAt;
  if (!read) {
    const lift = async (tx: postgres.TransactionSql, supportMessageId: string) => {
      if (stop || reply.senderCheck !== 'pass') return;
      await liftBlock(tx, { ...wrote, by: { supportMessageId, wroteAt } });
    };
    const taken = await takeSupportEmail(sql, deps.sealing, { ...reply, words }, context.now, lift);
    if (taken) {
      const { messageId, threadId } = taken;
      return { status: 'support', id: messageId, threadId, stopped: stop !== null };
    }
  }

  const sealed = sealReplyWords(deps.sealing, id, words);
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
    // Mail reaches the address that they wrote from, and it is theirs.
    if (!stop && !automatic && reply.senderCheck === 'pass') {
      await liftBlock(tx, { ...wrote, by: { replyId: id, wroteAt } });
    }
    const past = read ? null : await pastLimit(tx, reply, who);
    const sorted = read ?? past?.sorted;
    if (sorted) {
      // Nobody reads what is past a limit, except the first of a day, which says so to a founder.
      const settled = automatic || (past !== null && !past.first);
      await tx`
        UPDATE inbound_replies
        SET model = ${sorted.model}, classification = ${tx.json({ ...sorted.classification })},
            settled_at = ${settled ? context.now : null}
        WHERE id = ${id}
      `;
    }
    const outcome = { status: 'stored', id, from, stopped: stop !== null } as const;
    if (automatic) return { ...outcome, next: 'automatic' };
    if (past) {
      if (past.first)
        await replyToFounders(tx, { id, classification: null }, past.why, context.now);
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

/** Puts a reply before the founders, who settle it from then on. */
export async function replyToFounders(
  sql: postgres.Sql | postgres.TransactionSql,
  reply: Pick<StoredReply, 'id' | 'classification'>,
  why: string,
  now: Date,
): Promise<void> {
  await openQueueItem(sql, {
    kind: 'reply',
    subject: `inbound_reply:${reply.id}`,
    evidence: {
      why,
      category: reply.classification?.category ?? null,
      topics: reply.classification?.question_topics ?? [],
    },
    now,
  });
}

/**
 * Brings a reply back to a founder who said that it is a question, now to answer it: the item it
 * came in with is decided. Once per reply.
 */
export async function questionToFounders(
  tx: postgres.TransactionSql,
  reply: Pick<StoredReply, 'id' | 'classification'>,
  now: Date,
): Promise<void> {
  const answerable: ReadonlySet<ReplyTopic> = new Set(ANSWER_TOPICS);
  await openQueueItem(tx, {
    kind: 'reply',
    subject: `inbound_question:${reply.id}`,
    evidence: {
      why: 'You filed it as a question, so it needs an answer',
      category: 'question',
      // They have read it: a legal matter in it is no news to alert them about again.
      topics: reply.classification?.question_topics.filter((topic) => answerable.has(topic)) ?? [],
    },
    now,
  });
}

/**
 * The replies that code still has something to do for: those whose category is known, from a
 * founder or without one having to look, and that are not settled. A founder's come first, then
 * the oldest.
 */
export async function repliesDue(sql: postgres.Sql, limit: number): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT r.id FROM inbound_replies r
    WHERE r.settled_at IS NULL
      AND (r.human_label IS NOT NULL OR (r.classification IS NOT NULL AND ${inNoQueue(sql)}))
    ORDER BY r.human_label IS NULL, r.received_at, r.id
    LIMIT ${limit}
  `;
  return rows.map((row) => row.id);
}

/** The replies that nothing sorted within the job's whole retry window. */
export async function repliesForgotten(sql: postgres.Sql, now: Date): Promise<string[]> {
  const before = uuidv7Floor(now.getTime() - REPLY_SORT_WINDOW_HOURS * 3_600_000);
  const rows = await sql<{ id: string }[]>`
    SELECT r.id FROM inbound_replies r
    WHERE r.settled_at IS NULL AND r.classification IS NULL AND r.human_label IS NULL
      AND r.id < ${before} AND ${inNoQueue(sql)}
    ORDER BY r.id LIMIT 100
  `;
  return rows.map((row) => row.id);
}

const inNoQueue = (sql: postgres.Sql) => sql`
  NOT EXISTS (
    SELECT 1 FROM founder_queue_items q
    WHERE q.kind = 'reply' AND q.subject = 'inbound_reply:' || r.id::text
  )
`;
