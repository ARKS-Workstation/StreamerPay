import {
  isUuid,
  type Keyring,
  type ReplyCategory,
  type SenderCheck,
  type ThreadTopic,
} from '@sp/domain';
import type postgres from 'postgres';

import { answerMail } from './answers';
import type { Person } from './people';
import type { Reaction } from './reactions';
import { openReplyWords, type ReplyWords, type SealedReply } from './reply-record';
import type { MESSAGE_KINDS, MessageCancelReason } from './schema/messages';
import { openSupportWords, type SealedSupportMessage, type SupportWords } from './support';
import { supportMail } from './support-answers';

/**
 * What went between us and somebody (plan 14.2 Leads, Messages): every email that we queued for
 * them, every reply that is known to be theirs and whatever they wrote to support, with the stages
 * of the funnel that they reached.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** An email to them. */
export interface HistoryEmail {
  what: 'email';
  id: string;
  /** When it went, or when it was given up; while it waits, when it was queued. */
  at: Date;
  to: string;
  kind: (typeof MESSAGE_KINDS)[number];
  templateId: string;
  /** The approved wording that it went with. */
  variant: { id: string; subject: string } | null;
  state: 'waiting' | 'sent' | 'not_sent';
  /** Why it was not sent. */
  because: MessageCancelReason | null;
  /** What came back about it (0081). */
  harm: ('bounce' | 'complaint')[];
  /** What they did after it, if it went with a variant (11.6). */
  reactions: Reaction[];
  /**
   * Its words, if it was written to them alone: a founder's answer, or a notice. `sealed` when it
   * cannot be opened with the keys we have.
   */
  words: { subject: string; text: string } | 'sealed' | null;
}

/** An email from them. */
export interface HistoryReply {
  what: 'reply';
  id: string;
  /** When it reached us. */
  at: Date;
  from: string;
  senderCheck: SenderCheck;
  words: ReplyWords | 'sealed';
  /** What it is: as a founder filed it, or else as it was sorted. */
  category: ReplyCategory | null;
  /** Nothing more is due on it. */
  settled: boolean;
  /** Its item in the founder queue; the newest, when there were several. */
  item: { id: string; open: boolean } | null;
}

/** What they wrote to support, on the form or by email (14.1). */
export interface HistorySupport {
  what: 'support';
  id: string;
  at: Date;
  /** The name of the conversation, as it stands in our emails. */
  reference: string;
  topic: ThreadTopic;
  /** For one that came by email. */
  senderCheck: SenderCheck | null;
  words: SupportWords | 'sealed';
  /** The newest item of the conversation in the founder queue. */
  item: { id: string; open: boolean } | null;
}

export type HistoryEntry = HistoryEmail | HistoryReply | HistorySupport;

/**
 * The newest `limit` of them, or those before the entry `before`, an ID from the page before it. A
 * reply that nobody was known to have sent is theirs when it came from an address of theirs.
 */
export async function personHistory(
  sql: Sql,
  sealing: Keyring,
  person: Pick<Person, 'creatorId' | 'userIds' | 'leadIds' | 'signupIds'>,
  page: { before?: string | null; limit: number },
): Promise<HistoryEntry[]> {
  const { creatorId, userIds, leadIds, signupIds } = person;
  const before = page.before && isUuid(page.before) ? page.before : null;
  const rows = await sql<{ what: HistoryEntry['what']; id: string; at: Date }[]>`
    WITH theirs AS (
      SELECT 'email' AS what, id, coalesce(sent_at, cancelled_at, created_at) AS at FROM messages
      WHERE creator_id = ${creatorId} OR lead_id = ANY (${leadIds}::uuid[])
         OR notify_signup_id = ANY (${signupIds}::uuid[])
         OR order_id IN (SELECT id FROM orders WHERE buyer_user_id = ANY (${userIds}::uuid[]))
         OR support_message_id IN (
              SELECT m.id FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
              WHERE t.buyer_user_id = ANY (${userIds}::uuid[])
            )
         OR news_user_id = ANY (${userIds}::uuid[])
      UNION ALL
      SELECT 'support', m.id, m.created_at
      FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
      WHERE m.author = 'buyer' AND t.buyer_user_id = ANY (${userIds}::uuid[])
      UNION ALL
      SELECT 'reply', id, received_at FROM inbound_replies
      WHERE creator_id = ${creatorId} OR lead_id = ANY (${leadIds}::uuid[])
         OR (creator_id IS NULL AND lead_id IS NULL AND sender IN (
              SELECT email FROM notify_signups WHERE id = ANY (${signupIds}::uuid[])
              UNION SELECT email FROM leads WHERE id = ANY (${leadIds}::uuid[])
              UNION SELECT email FROM users WHERE id = ANY (${userIds}::uuid[])
            ))
    )
    SELECT what, id, at FROM theirs
    WHERE ${before}::uuid IS NULL
       OR (at, id) < (SELECT at, id FROM theirs WHERE id = ${before}::uuid)
    ORDER BY at DESC, id DESC
    LIMIT ${page.limit}
  `;
  const idsOf = (what: HistoryEntry['what']) =>
    rows.filter((row) => row.what === what).map((row) => row.id);
  const entries = new Map<string, HistoryEntry>();
  for (const email of await emailsOf(sql, sealing, idsOf('email'))) entries.set(email.id, email);
  for (const reply of await repliesOf(sql, sealing, idsOf('reply'))) entries.set(reply.id, reply);
  for (const said of await supportOf(sql, sealing, idsOf('support'))) entries.set(said.id, said);
  return rows.flatMap(({ id }) => entries.get(id) ?? []);
}

async function emailsOf(
  sql: Sql,
  sealing: Keyring,
  ids: readonly string[],
): Promise<HistoryEmail[]> {
  if (ids.length === 0) return [];
  const rows = await sql<
    (Omit<HistoryEmail, 'what' | 'variant' | 'words'> & {
      variantId: string | null;
      variantSubject: string | null;
      noticeSubject: string | null;
      noticeBody: string | null;
      answered: boolean;
      supportMessageId: string | null;
    })[]
  >`
    SELECT m.id, coalesce(m.sent_at, m.cancelled_at, m.created_at) AS at, m.recipient AS to, m.kind,
           m.template_id AS "templateId", v.id AS "variantId",
           v.subject_template AS "variantSubject",
           CASE WHEN m.sent_at IS NOT NULL THEN 'sent' WHEN m.cancelled_at IS NOT NULL THEN 'not_sent'
                ELSE 'waiting' END AS state,
           m.cancel_reason AS because,
           ARRAY(SELECT h.reason FROM email_harm h WHERE h.provider_id = m.provider_id
                 ORDER BY h.at, h.reason) AS harm,
           ARRAY(SELECT r.reaction FROM message_reactions r WHERE r.message_id = m.id
                 ORDER BY r.at, r.reaction) AS reactions,
           coalesce(n.subject, w.subject) AS "noticeSubject", coalesce(n.body, w.body) AS "noticeBody",
           EXISTS (SELECT 1 FROM reply_answers a WHERE a.message_id = m.id) AS answered,
           m.support_message_id AS "supportMessageId"
    FROM messages m
    LEFT JOIN message_variants v ON v.id = m.variant_id
    LEFT JOIN account_notices n ON n.message_id = m.id
    LEFT JOIN account_news w ON w.id = m.news_id
    WHERE m.id = ANY (${[...ids]}::uuid[])
  `;
  return Promise.all(
    rows.map(async (row) => {
      const { variantId, variantSubject, noticeSubject, noticeBody, answered, ...rest } = row;
      const { supportMessageId, ...email } = rest;
      let words: HistoryEmail['words'] = null;
      if (noticeSubject !== null && noticeBody !== null) {
        words = { subject: noticeSubject, text: noticeBody };
      } else if (answered || supportMessageId) {
        const letter = await (
          supportMessageId
            ? supportMail(sql, sealing, supportMessageId)
            : answerMail(sql, sealing, email.id)
        ).catch(() => null);
        words = letter
          ? { subject: letter.subject, text: `${letter.text}\n\n${letter.signature}` }
          : 'sealed';
      }
      const variant =
        variantId && variantSubject ? { id: variantId, subject: variantSubject } : null;
      return { what: 'email' as const, ...email, variant, words };
    }),
  );
}

async function repliesOf(
  sql: Sql,
  sealing: Keyring,
  ids: readonly string[],
): Promise<HistoryReply[]> {
  if (ids.length === 0) return [];
  const rows = await sql<
    (Omit<HistoryReply, 'what' | 'words' | 'item'> &
      SealedReply & { itemId: string | null; itemOpen: boolean | null })[]
  >`
    SELECT r.id, r.received_at AS at, r.sender AS from, r.sender_check AS "senderCheck",
           r.body_encrypted, r.body_key_version,
           coalesce(r.human_label, r.classification->>'category') AS category,
           r.settled_at IS NOT NULL AS settled, q.id AS "itemId", q.status = 'open' AS "itemOpen"
    FROM inbound_replies r
    LEFT JOIN LATERAL (
      SELECT id, status FROM founder_queue_items
      WHERE kind IN ('reply', 'reply_check')
        AND subject IN ('inbound_reply:' || r.id::text, 'inbound_question:' || r.id::text)
      ORDER BY status = 'open' DESC, created_at DESC, id DESC LIMIT 1
    ) q ON true
    WHERE r.id = ANY (${[...ids]}::uuid[])
  `;
  return rows.map((row) => {
    const { body_encrypted, body_key_version, itemId, itemOpen, ...reply } = row;
    let words: HistoryReply['words'];
    try {
      words = openReplyWords(sealing, { id: reply.id, body_encrypted, body_key_version });
    } catch {
      words = 'sealed';
    }
    const item = itemId ? { id: itemId, open: itemOpen ?? false } : null;
    return { what: 'reply' as const, ...reply, words, item };
  });
}

async function supportOf(
  sql: Sql,
  sealing: Keyring,
  ids: readonly string[],
): Promise<HistorySupport[]> {
  if (ids.length === 0) return [];
  const rows = await sql<
    (Omit<HistorySupport, 'what' | 'words' | 'item'> &
      SealedSupportMessage & { itemId: string | null; itemOpen: boolean | null })[]
  >`
    SELECT m.id, m.created_at AS at, t.reference, t.topic, m.sender_check AS "senderCheck",
           m.body_encrypted, m.body_key_version, q.id AS "itemId", q.status = 'open' AS "itemOpen"
    FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
    LEFT JOIN LATERAL (
      SELECT id, status FROM founder_queue_items
      WHERE kind = 'support' AND subject = 'support_thread:' || t.id::text
      ORDER BY status = 'open' DESC, created_at DESC, id DESC LIMIT 1
    ) q ON true
    WHERE m.id = ANY (${[...ids]}::uuid[])
  `;
  return rows.map(({ body_encrypted, body_key_version, itemId, itemOpen, ...said }) => ({
    what: 'support' as const,
    ...said,
    words: openSupportWords(sealing, { id: said.id, body_encrypted, body_key_version }) ?? 'sealed',
    item: itemId ? { id: itemId, open: itemOpen ?? false } : null,
  }));
}

/** A stage of the funnel that somebody reached (11.7), or something else of theirs on record. */
export interface PersonEvent {
  id: string;
  event: string;
  at: Date;
  /** What wrote it down. */
  source: string;
}

/** Somebody's funnel events, as a lead and as a creator, the newest first. */
export async function personEvents(
  sql: Sql,
  person: Pick<Person, 'creatorId' | 'leadIds'>,
  limit: number,
): Promise<PersonEvent[]> {
  const subjects = [...person.leadIds, ...(person.creatorId ? [person.creatorId] : [])];
  return sql<PersonEvent[]>`
    SELECT id, event, occurred_at AS at, source FROM funnel_events
    WHERE subject_id = ANY (${subjects}::uuid[])
    ORDER BY occurred_at DESC, id DESC
    LIMIT ${limit}
  `;
}
