import {
  isUuid,
  newSupportReference,
  open,
  seal,
  supportReferenceIn,
  urgentForPerson,
  uuidv7,
  type Keyring,
  type SenderCheck,
  type SupportAuthor,
  type SupportStart,
  type SupportTopic,
  type ThreadTopic,
} from '@sp/domain';
import type postgres from 'postgres';

import { accountKeys } from './accounts';
import { openQueueItem } from './founder-queue';
import type { ReplyWords } from './reply-record';
import type { SUPPORT_STATUSES } from './schema/monitoring';

/**
 * Buyer support (plan 14.1): a conversation is a thread of messages, each sealed for itself. One
 * begins on the form of the help pages, with the assistant, or with an email from somebody who has
 * an account. While its last word is a buyer's that no person has answered, it waits for a founder
 * (`escalated`) and has an open item in their queue (`support-answers.ts`).
 *
 * Whatever writes to a thread takes the locks in one order: its writer's account, the open queue
 * item, the thread. A founder's decision takes the last two in that order, and closing an account
 * begins with the first, so nobody ever waits for the other in a circle.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** What a message says, as it is sealed. */
export interface SupportWords {
  /** Of an email; null for what was written on our own pages. */
  subject: string | null;
  text: string;
  /** Files that came with an email. They are not kept. */
  attachments: number;
}

const sealContext = (messageId: string) => `support:${messageId}`;

/** A message's sealed words, as its row holds them. */
export interface SealedSupportMessage {
  id: string;
  body_encrypted: Buffer;
  body_key_version: number;
}

/** What a message says; null when it was changed, or sealed with a key that we no longer have. */
export function openSupportWords(
  sealing: Keyring,
  { id, body_encrypted, body_key_version }: SealedSupportMessage,
): SupportWords | null {
  const sealed = { ciphertext: body_encrypted, keyVersion: body_key_version };
  try {
    return JSON.parse(open(sealing, sealed, sealContext(id)).toString('utf8')) as SupportWords;
  } catch {
    return null;
  }
}

export interface SupportThread {
  id: string;
  userId: string;
  /** Where our answers go; null once the account was emptied. */
  email: string | null;
  /** The account was deleted: only what an open order needs is left of it. */
  deleted: boolean;
  orderId: string | null;
  /** The copy it is about. */
  entitlementId: string | null;
  /** The game of either, by its name. */
  game: string | null;
  reference: string;
  topic: ThreadTopic;
  began: SupportStart;
  status: (typeof SUPPORT_STATUSES)[number];
  waitingSince: Date | null;
}

export interface SupportMessage {
  id: string;
  author: SupportAuthor;
  /** Null when it cannot be opened with the keys we have. */
  words: SupportWords | null;
  /** With it a founder may look at the crash logs and devices. */
  withDetails: boolean;
  /** For one that came by email. */
  senderCheck: SenderCheck | null;
  /** The first name under a founder's. */
  signature: string | null;
  at: Date;
}

/** A conversation, or null. */
export async function getSupportThread(sql: Sql, id: string): Promise<SupportThread | null> {
  if (!isUuid(id)) return null;
  const [thread] = await sql<SupportThread[]>`
    SELECT t.id, t.buyer_user_id AS "userId", u.email, u.deleted_at IS NOT NULL AS deleted,
           t.order_id AS "orderId", t.entitlement_id AS "entitlementId", g.title AS game,
           t.reference, t.topic, t.began, t.status, t.waiting_since AS "waitingSince"
    FROM support_threads t
    JOIN users u ON u.id = t.buyer_user_id
    LEFT JOIN orders o ON o.id = t.order_id
    LEFT JOIN entitlements e ON e.id = t.entitlement_id
    LEFT JOIN games g ON g.id = coalesce(o.game_id, e.game_id)
    WHERE t.id = ${id}
  `;
  return thread ?? null;
}

/**
 * A conversation, held for the caller's transaction. The row is locked first and read in a second
 * statement, so what whoever held it before did to it is seen.
 */
export async function lockSupportThread(
  tx: postgres.TransactionSql,
  id: string,
): Promise<SupportThread | null> {
  const locked = await tx`SELECT 1 FROM support_threads WHERE id = ${id} FOR UPDATE`;
  return locked.length === 0 ? null : getSupportThread(tx, id);
}

/** What was said in a conversation, the oldest first: the last `limit` of it. */
export async function supportMessages(
  sql: Sql,
  sealing: Keyring,
  threadId: string,
  limit: number,
): Promise<{ messages: SupportMessage[]; total: number }> {
  const rows = await sql<
    (Omit<SupportMessage, 'words'> & SealedSupportMessage & { total: number })[]
  >`
    SELECT id, author, with_details AS "withDetails", sender_check AS "senderCheck", signature,
           created_at AS at, body_encrypted, body_key_version, count(*) OVER ()::int AS total
    FROM support_messages WHERE thread_id = ${threadId}
    ORDER BY created_at DESC, id DESC LIMIT ${limit}
  `;
  const messages = rows
    .map(({ body_encrypted, body_key_version, total: _, ...message }) => ({
      ...message,
      words: openSupportWords(sealing, { id: message.id, body_encrypted, body_key_version }),
    }))
    .reverse();
  return { messages, total: rows[0]?.total ?? 0 };
}

/** The address of whoever wrote a message; null when it is gone. */
export async function supportAddress(sql: Sql, messageId: string): Promise<string | null> {
  if (!isUuid(messageId)) return null;
  const [row] = await sql<{ email: string | null }[]>`
    SELECT u.email FROM support_messages m
    JOIN support_threads t ON t.id = m.thread_id JOIN users u ON u.id = t.buyer_user_id
    WHERE m.id = ${messageId} AND m.author = 'buyer'
  `;
  return row?.email ?? null;
}

/** How many messages a conversation has: more, once there is more to read. */
export async function countSupportMessages(sql: Sql, threadId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM support_messages WHERE thread_id = ${threadId}
  `;
  return row?.count ?? 0;
}

/** A message as it is stored: who wrote it, and what goes with that. */
export interface NewSupportMessage {
  threadId: string;
  author: SupportAuthor;
  words: SupportWords;
  now: Date;
  withDetails?: boolean;
  /** The form's own key for it. */
  formKey?: string;
  email?: { providerMessageId: string; senderCheck: SenderCheck };
  /** `queueItemId` is the item that it decided, if it was one. */
  founder?: { id: string; signature: string; queueItemId: string | null };
}

/** Writes a message, and says what it is called; null when it was there already. */
export async function writeSupportMessage(
  tx: postgres.TransactionSql,
  sealing: Keyring,
  message: NewSupportMessage,
): Promise<string | null> {
  const id = uuidv7();
  const { formKey = null, email, founder, words } = message;
  const sealed = seal(sealing, JSON.stringify(words), sealContext(id));
  const written = await tx`
    INSERT INTO support_messages (id, thread_id, author, body_encrypted, body_key_version,
                                  with_details, form_key, provider_message_id, sender_check,
                                  sent_by, signature, queue_item_id, created_at)
    VALUES (${id}, ${message.threadId}, ${message.author}, ${sealed.ciphertext},
            ${sealed.keyVersion}, ${message.withDetails ?? false}, ${formKey},
            ${email?.providerMessageId ?? null}, ${email?.senderCheck ?? null},
            ${founder?.id ?? null}, ${founder?.signature ?? null},
            ${founder?.queueItemId ?? null}, ${message.now})
    ON CONFLICT (provider_message_id) DO NOTHING
  `;
  return written.count > 0 ? id : null;
}

/**
 * Holds the open item of a conversation, if it has one, before the conversation itself: so a message
 * and a founder's decision on what was there before it take turns (`QueueKind.readUpTo`).
 */
const lockOpenItem = (tx: postgres.TransactionSql, threadId: string) => tx`
  SELECT id FROM founder_queue_items
  WHERE kind = 'support' AND subject = ${`support_thread:${threadId}`} AND status = 'open'
  FOR UPDATE
`;

/** Holds an account that is open, so that nothing is written for one that closes at this moment. */
export async function lockAccount(tx: postgres.TransactionSql, userId: string): Promise<boolean> {
  const held = await tx`
    SELECT 1 FROM users WHERE id = ${userId} AND deleted_at IS NULL FOR NO KEY UPDATE
  `;
  return held.length > 0;
}

/** Puts a conversation before the founders, or leaves it there: its writer waits for a person. */
async function waitForFounder(
  tx: postgres.TransactionSql,
  thread: SupportThread,
  { again, text, now }: { again: boolean; text: string; now: Date },
): Promise<void> {
  await tx`
    UPDATE support_threads
    SET status = 'escalated', waiting_since = coalesce(waiting_since, ${now}), updated_at = ${now}
    WHERE id = ${thread.id}
  `;
  await openQueueItem(tx, {
    kind: 'support',
    subject: `support_thread:${thread.id}`,
    evidence: { topic: thread.topic, game: thread.game, again, flag: urgentForPerson(text) },
    now,
  });
}

// ---------------------------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------------------------

/** A game somebody can ask about: an order they paid, or a copy they got for free. */
export interface SupportGame {
  /** What the form sends: the order's ID, or for a free copy its own. */
  about: string;
  orderId: string | null;
  entitlementId: string | null;
  game: string;
  kind: 'purchase' | 'creator' | 'playtest' | 'review';
  /** When it was bought or given. */
  at: Date;
  /** What it cost, tax included; null for a free copy. */
  totalCents: bigint | null;
  /** What goes along with a message while its box is ticked. */
  devices: number;
  crashLogs: number;
}

/** What somebody can ask about, the newest first. */
export async function supportGames(sql: Sql, userId: string): Promise<SupportGame[]> {
  const rows = await sql<(Omit<SupportGame, 'totalCents'> & { totalCents: string | null })[]>`
    WITH theirs AS (
      SELECT o.id AS about, o.id AS order_id, e.id AS entitlement_id, o.game_id,
             'purchase' AS kind, o.paid_at AS at, o.total_cents
      FROM orders o LEFT JOIN entitlements e ON e.order_id = o.id
      WHERE o.buyer_user_id = ${userId} AND o.paid_at IS NOT NULL
      UNION ALL
      SELECT e.id, NULL, e.id, e.game_id, e.kind, e.created_at, NULL
      FROM entitlements e
      WHERE e.user_id = ${userId} AND e.order_id IS NULL AND e.status <> 'revoked'
    )
    SELECT t.about, t.order_id AS "orderId", t.entitlement_id AS "entitlementId", g.title AS game,
           t.kind, t.at, t.total_cents::text AS "totalCents",
           (SELECT count(*)::int FROM devices d WHERE d.entitlement_id = t.entitlement_id)
             AS devices,
           (SELECT count(*)::int FROM crash_reports r JOIN devices d
              ON d.install_id = r.install_id AND d.game_id = r.game_id
            WHERE d.entitlement_id = t.entitlement_id AND r.log_object_key IS NOT NULL)
             AS "crashLogs"
    FROM theirs t JOIN games g ON g.id = t.game_id
    ORDER BY t.at DESC, t.about DESC
  `;
  return rows.map((row) => ({
    ...row,
    totalCents: row.totalCents === null ? null : BigInt(row.totalCents),
  }));
}

/** What somebody sends with the form. */
export interface SupportRequest {
  userId: string;
  topic: SupportTopic;
  /** The game it is about, as `supportGames` calls it; null when it is about none. */
  about: string | null;
  text: string;
  /** Crash logs and system details go along. */
  withDetails: boolean;
  /** Made by the form for this message: sent twice, it is one. */
  key: string;
  /** The conversation with the assistant that led to the form. It goes on, with a person. */
  chat?: string | null;
}

export type SupportSent =
  | { status: 'sent'; threadId: string; reference: string }
  /** It is about a game that is not theirs, or the key is another's. */
  | { status: 'refused' };

/** Starts a conversation with what somebody wrote on the form, and puts it before the founders. */
export async function sendSupportRequest(
  sql: postgres.Sql,
  sealing: Keyring,
  request: SupportRequest,
  now: Date,
): Promise<SupportSent> {
  const { userId, topic, about, key, chat = null } = request;
  const games = about === null ? [] : await supportGames(sql, userId);
  const game = games.find((one) => one.about === about) ?? null;
  if (about !== null && !game) return { status: 'refused' };
  return sql.begin(async (tx): Promise<SupportSent> => {
    // The same press twice, at once: the second waits here and then finds the first.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`support_form:${key}`}, 0))`;
    if (!(await lockAccount(tx, userId))) return { status: 'refused' };
    const [before] = await tx<{ threadId: string; reference: string; userId: string }[]>`
      SELECT t.id AS "threadId", t.reference, t.buyer_user_id AS "userId"
      FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
      WHERE m.form_key = ${key}
    `;
    if (before) {
      const { userId: writer, ...sent } = before;
      return writer === userId ? { status: 'sent', ...sent } : { status: 'refused' };
    }
    const talk = chat ? await afterAssistant(tx, chat, { userId, topic, game }) : null;
    const thread = talk ?? (await beginThread(tx, { userId, topic, began: 'form', game, now }));
    await writeSupportMessage(tx, sealing, {
      threadId: thread.id,
      author: 'buyer',
      words: { subject: null, text: request.text, attachments: 0 },
      withDetails: request.withDetails,
      formKey: key,
      now,
    });
    const again = talk !== null && talk.status !== 'open';
    await waitForFounder(tx, thread, { again, text: request.text, now });
    return { status: 'sent', threadId: thread.id, reference: thread.reference };
  }) as Promise<SupportSent>;
}

/**
 * A conversation with the assistant that a person takes over now, about what the form says. Null for
 * one that is not theirs: what they wrote then begins one of its own.
 */
async function afterAssistant(
  tx: postgres.TransactionSql,
  chat: string,
  form: {
    userId: string;
    topic: SupportTopic;
    game: Pick<SupportGame, 'orderId' | 'entitlementId'> | null;
  },
): Promise<SupportThread | null> {
  if (!isUuid(chat)) return null;
  await lockOpenItem(tx, chat);
  const before = await lockSupportThread(tx, chat);
  if (before?.userId !== form.userId || before.began !== 'assistant') return null;
  await tx`
    UPDATE support_threads
    SET topic = ${form.topic}, order_id = ${form.game?.orderId ?? null},
        entitlement_id = ${form.game?.entitlementId ?? null}
    WHERE id = ${chat}
  `;
  const thread = await getSupportThread(tx, chat);
  return thread && { ...thread, status: before.status };
}

/** A new conversation, under a reference that no other has. */
export async function beginThread(
  tx: postgres.TransactionSql,
  start: {
    userId: string;
    topic: ThreadTopic;
    began: SupportStart;
    game: Pick<SupportGame, 'orderId' | 'entitlementId'> | null;
    now: Date;
  },
): Promise<SupportThread> {
  const { userId, topic, began, game, now } = start;
  const id = uuidv7();
  // There are 700 million of them; two that meet draw again.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const written = await tx`
      INSERT INTO support_threads (id, buyer_user_id, order_id, entitlement_id, reference, topic,
                                   began, status, created_at, updated_at)
      VALUES (${id}, ${userId}, ${game?.orderId ?? null}, ${game?.entitlementId ?? null},
              ${newSupportReference()}, ${topic}, ${began}, 'open', ${now}, ${now})
      ON CONFLICT (reference) DO NOTHING
    `;
    if (written.count === 0) continue;
    const thread = await getSupportThread(tx, id);
    if (thread) return thread;
  }
  throw new Error('no free reference for a support conversation');
}

// ---------------------------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------------------------

/** An email to us, as the reply intake has it. */
export interface SupportEmail {
  providerMessageId: string;
  sender: string;
  senderCheck: SenderCheck;
  words: ReplyWords;
  receivedAt: Date;
}

/** Emails a day from one address that are taken into conversations. Nobody writes more by hand. */
export const SUPPORT_EMAILS_A_DAY = 20;

/** Whether an email was taken into a conversation before. */
export async function hasSupportEmail(sql: Sql, providerMessageId: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM support_messages WHERE provider_message_id = ${providerMessageId}
  `;
  return rows.length > 0;
}

/**
 * The conversation that an email belongs to, as far as we can tell: the one whose reference stands
 * in its subject, if it comes from the address that our answers in it go to. Null for any other,
 * and for an email whose sender is not who it says.
 */
async function threadOfEmail(
  sql: Sql,
  email: SupportEmail,
): Promise<{ id: string; userId: string } | null> {
  const reference = supportReferenceIn(email.words.subject);
  if (!reference || email.senderCheck === 'fail') return null;
  let keys: string[];
  try {
    keys = accountKeys(email.sender);
  } catch {
    return null;
  }
  const [thread] = await sql<{ id: string; userId: string }[]>`
    SELECT t.id, u.id AS "userId" FROM support_threads t JOIN users u ON u.id = t.buyer_user_id
    WHERE t.reference = ${reference} AND u.deleted_at IS NULL AND u.email_normalized = ANY (${keys})
  `;
  return thread ?? null;
}

/**
 * The account of somebody who writes without a reference, if they are a buyer to us and nothing
 * else: their email is about what they have here, and not an answer to our mail for streamers. Of a
 * streamer too while a licence of theirs is to end: it may be their objection, which a person reads
 * (Game Licence 14.3).
 */
async function buyerOfEmail(sql: Sql, email: SupportEmail): Promise<string | null> {
  if (email.senderCheck === 'fail') return null;
  let keys: [written: string, simplified: string];
  try {
    keys = accountKeys(email.sender);
  } catch {
    return null;
  }
  const [written, simplified] = keys;
  const [user] = await sql<{ id: string }[]>`
    SELECT u.id FROM (
      -- Their own, where the address without its tag is another person's.
      SELECT id FROM users WHERE email_normalized = ANY (${keys}) AND deleted_at IS NULL
      ORDER BY email = ${written} DESC LIMIT 1
    ) u
    WHERE
      NOT EXISTS (SELECT FROM creators c WHERE c.user_id = u.id AND c.status <> 'closed')
      AND NOT EXISTS (SELECT FROM leads l WHERE l.email_normalized = ${simplified})
      OR EXISTS (
        SELECT FROM licence_cases k JOIN entitlements e ON e.id = k.entitlement_id
        WHERE e.user_id = u.id AND k.ended_at IS NULL
      )
  `;
  return user?.id ?? null;
}

/** Whether support knows who sent an email: by the conversation that it names, or as a buyer. */
export const supportKnows = async (sql: Sql, email: SupportEmail): Promise<boolean> =>
  (await threadOfEmail(sql, email)) !== null || (await buyerOfEmail(sql, email)) !== null;

/**
 * Takes an email that a person sent into the support inbox, if it belongs there: into the
 * conversation it names, or for a buyer who names none into the one that waits already, or a new
 * one. Null when it does not belong there, or when they have sent too many: the replies' own rules
 * (`storeReply`) then apply. It changes nothing for one that was taken before.
 */
export async function takeSupportEmail(
  sql: postgres.Sql,
  sealing: Keyring,
  email: SupportEmail,
  now: Date,
  /** What else goes with it, in the same transaction. */
  also: (tx: postgres.TransactionSql, messageId: string) => Promise<void> = async () => undefined,
): Promise<{ messageId: string; threadId: string } | null> {
  const named = await threadOfEmail(sql, email);
  const userId = named?.userId ?? (await buyerOfEmail(sql, email));
  if (!userId) return null;
  return sql.begin(async (tx) => {
    // Deleted since the look above, it is a stranger's again.
    if (!(await lockAccount(tx, userId))) return null;
    const [day] = await tx<{ sent: number }[]>`
      SELECT count(*)::int AS sent
      FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
      WHERE t.buyer_user_id = ${userId} AND m.provider_message_id IS NOT NULL
        AND m.created_at > ${email.receivedAt}::timestamptz - interval '24 hours'
    `;
    if ((day?.sent ?? 0) >= SUPPORT_EMAILS_A_DAY) return null;
    const goesOn = named?.id ?? (await waitingThread(tx, userId));
    if (goesOn) await lockOpenItem(tx, goesOn);
    const found = goesOn ? await lockSupportThread(tx, goesOn) : null;
    const start = { userId, topic: 'other', began: 'email', game: null } as const;
    const thread = found ?? (await beginThread(tx, { ...start, now: email.receivedAt }));
    const { subject, text, attachments } = email.words;
    const messageId = await writeSupportMessage(tx, sealing, {
      threadId: thread.id,
      author: 'buyer',
      words: { subject, text, attachments },
      email: { providerMessageId: email.providerMessageId, senderCheck: email.senderCheck },
      now: email.receivedAt,
    });
    if (!messageId) return null;
    await waitForFounder(tx, thread, { again: found !== null, text, now });
    await also(tx, messageId);
    return { messageId, threadId: thread.id };
  }) as Promise<{ messageId: string; threadId: string } | null>;
}

/** Somebody's conversation that waits for a founder already; the newest, if there are several. */
async function waitingThread(sql: Sql, userId: string): Promise<string | null> {
  const [thread] = await sql<{ id: string }[]>`
    SELECT id FROM support_threads
    WHERE buyer_user_id = ${userId} AND status = 'escalated'
    ORDER BY updated_at DESC, id DESC LIMIT 1
  `;
  return thread?.id ?? null;
}

// ---------------------------------------------------------------------------------------------
// Upkeep
// ---------------------------------------------------------------------------------------------

/** Since when the buyer who has waited longest waits for a person, and how many wait. */
export async function supportWaiting(sql: Sql): Promise<{ since: Date; waiting: number } | null> {
  const [row] = await sql<{ since: Date | null; waiting: number }[]>`
    SELECT min(waiting_since) AS since, count(*)::int AS waiting
    FROM support_threads WHERE waiting_since IS NOT NULL
  `;
  return row?.since ? { since: row.since, waiting: row.waiting } : null;
}
