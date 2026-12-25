import {
  isUuid,
  normalizeEmail,
  open,
  seal,
  type Keyring,
  type ReplyCategory,
  type ReplyClassification,
  type ReplySender,
  type ReplyStage,
  type Sealed,
  type SenderCheck,
} from '@sp/domain';
import type postgres from 'postgres';

import { recordLeadEngagedWithin } from './engagement';
import { keptAccounts, keptEvidence } from './kept-accounts';
import type { EvidenceRow, EvidenceSection } from './queue-kinds';
import { recordReaction } from './reactions';
import type { LEAD_STATUSES, MessageCancelReason } from './schema/messages';
import {
  suppressionReason,
  unsubscribeWithin,
  type SuppressionReason,
  type Unsubscribe,
} from './suppressions';

/**
 * A stored reply (plan 4.1 `inbound_replies`, 11.3): its sealed words, what was found out about it,
 * and the rows that change with it. `replies.ts` stores them, the worker's `reply-classify` job
 * sorts them and acts on them, and the `reply` kind of the founder queue shows and settles them.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** What a reply says, as it is sealed. */
export interface ReplyWords {
  subject: string;
  /** The sender's own words, history stripped; empty when they wrote none. */
  text: string;
  /** Only quoted history was there, so `text` is all of it. */
  whole: boolean;
  /** How many files came with it. They are not kept. */
  attachments: number;
  /** Whom our emails quoted in it were sent to (`quotedRecipients`). */
  quotedFor: readonly string[];
}

const sealContext = (replyId: string) => `reply:${replyId}`;

export const sealReplyWords = (keyring: Keyring, replyId: string, words: ReplyWords): Sealed =>
  seal(keyring, JSON.stringify(words), sealContext(replyId));

/** A reply's sealed words, as its row holds them. */
export interface SealedReply {
  id: string;
  body_encrypted: Buffer;
  body_key_version: number;
}

/** What a stored reply says. Throws when it was changed, or sealed for another row. */
export function openReplyWords(keyring: Keyring, reply: SealedReply): ReplyWords {
  const sealed = { ciphertext: reply.body_encrypted, keyVersion: reply.body_key_version };
  return JSON.parse(open(keyring, sealed, sealContext(reply.id)).toString('utf8')) as ReplyWords;
}

export interface StoredReply extends SealedReply {
  sender: string;
  senderCheck: SenderCheck;
  from: ReplySender;
  leadId: string | null;
  creatorId: string | null;
  /**
   * Where an answer goes: to the address they wrote from, or for a lead to the one they gave us,
   * which may be the same mailbox spelled another way.
   */
  answerTo: string;
  /** Where the sender stands with us now. */
  stage: ReplyStage;
  /**
   * They closed their account, and we have kept this address while something is on its way to them
   * (`kept-accounts.ts`).
   */
  waits: boolean;
  receivedAt: Date;
  classification: ReplyClassification | null;
  /** What sorted it: a model, or `headers`, `keywords` or a day's limit (`replies.ts`). */
  model: string | null;
  /** The category a founder gave it, which replaces any other. */
  label: ReplyCategory | null;
  /** The founder who last decided a queue item of it. */
  founderId: string | null;
  /** Nothing is code's to do: it is settled, or a founder has yet to decide. */
  done: boolean;
}

const STAGE: Readonly<Record<(typeof LEAD_STATUSES)[number], ReplyStage>> = {
  imported: 'invited',
  in_sequence: 'invited',
  engaged: 'engaged',
  signed_up: 'signed_up',
  unsubscribed: 'closed',
  bounced: 'closed',
  complained: 'closed',
  not_a_streamer: 'closed',
};

const stageOf = (lead: keyof typeof STAGE | null): ReplyStage => (lead ? STAGE[lead] : 'stranger');

/** A stored reply, or null. */
export async function getReply(sql: Sql, id: string): Promise<StoredReply | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<
    (Omit<StoredReply, 'from' | 'stage' | 'waits'> & {
      leadStatus: keyof typeof STAGE | null;
      closed: boolean | null;
    })[]
  >`
    SELECT r.id, r.sender, r.sender_check AS "senderCheck", r.lead_id AS "leadId",
           r.creator_id AS "creatorId", coalesce(l.email, r.sender) AS "answerTo",
           l.status AS "leadStatus", c.status = 'closed' AS closed, r.received_at AS "receivedAt",
           r.classification, r.model, r.human_label AS label, r.body_encrypted,
           r.body_key_version, items.founder AS "founderId",
           r.settled_at IS NOT NULL OR (items.opened AND r.human_label IS NULL) AS done
    FROM inbound_replies r
    LEFT JOIN leads l ON l.id = r.lead_id
    LEFT JOIN creators c ON c.id = r.creator_id
    CROSS JOIN LATERAL (
      SELECT count(*) > 0 AS opened,
             (array_agg(q.resolved_by ORDER BY q.resolved_at DESC, q.id DESC)
                FILTER (WHERE q.resolved_by IS NOT NULL))[1] AS founder
      FROM founder_queue_items q
      WHERE q.kind IN ('reply', 'reply_check')
        AND q.subject IN ('inbound_reply:' || r.id::text, 'inbound_question:' || r.id::text)
    ) items
    WHERE r.id = ${id}
  `;
  if (!row) return null;
  const { leadStatus, closed, ...reply } = row;
  const from: ReplySender = row.creatorId ? 'creator' : row.leadId ? 'lead' : 'unknown';
  return {
    ...{ ...reply, from },
    stage: closed ? 'closed' : from === 'creator' ? 'signed_up' : stageOf(leadStatus),
    waits:
      (closed === true || from === 'unknown') && (await keptAccounts(sql, row.sender)).length > 0,
  };
}

/**
 * A stored reply, held for the caller's transaction. The row is locked first and read in a second
 * statement, so what whoever held it before did to it, or opened about it, is seen.
 */
export async function lockReply(
  tx: postgres.TransactionSql,
  id: string,
): Promise<StoredReply | null> {
  const locked = await tx`SELECT 1 FROM inbound_replies WHERE id = ${id} FOR UPDATE`;
  return locked.length === 0 ? null : getReply(tx, id);
}

/** Keeps what sorted a reply made of it. One that was sorted before stays as it was. */
export async function saveClassification(
  sql: Sql,
  id: string,
  sorted: { model: string; classification: ReplyClassification },
): Promise<boolean> {
  const saved = await sql`
    UPDATE inbound_replies
    SET model = ${sorted.model}, classification = ${sql.json({ ...sorted.classification })}
    WHERE id = ${id} AND classification IS NULL AND human_label IS NULL
  `;
  return saved.count > 0;
}

/** Nothing more is due on a reply, so its lead's sequence no longer waits for it. */
export async function settleReply(sql: Sql, id: string, now: Date): Promise<void> {
  await sql`UPDATE inbound_replies SET settled_at = ${now} WHERE id = ${id} AND settled_at IS NULL`;
}

/**
 * Files a reply under a founder's category; the worker then does what goes with it, unless it did so
 * before.
 */
export async function labelReply(
  tx: postgres.TransactionSql,
  id: string,
  label: string,
): Promise<void> {
  await tx`
    UPDATE inbound_replies
    SET human_label = ${label},
        settled_at = CASE
          WHEN coalesce(human_label, classification->>'category') = ${label} THEN settled_at
        END
    WHERE id = ${id}
  `;
}

/**
 * Records that a person wrote to us, at the time their reply arrived: a fast signal for the last
 * email that they had had by then (T34) and, for a lead, `lead.engaged` (plan 11.7).
 */
export async function recordReplyEngaged(
  tx: postgres.TransactionSql,
  reply: { leadId: string | null; creatorId: string | null; receivedAt: Date },
  now: Date,
): Promise<void> {
  const { leadId, creatorId, receivedAt } = reply;
  // The receiving server's clock may be ahead of ours.
  const at = receivedAt < now ? receivedAt : now;
  await recordReaction(tx, { leadId, creatorId }, 'replied', { at });
  if (!leadId) return;
  const [email] = await tx<{ id: string }[]>`
    SELECT id FROM messages WHERE lead_id = ${leadId} AND sent_at <= ${receivedAt}
    ORDER BY sent_at DESC, id DESC LIMIT 1
  `;
  await recordLeadEngagedWithin(tx, {
    leadId,
    messageId: email?.id ?? null,
    now: at,
    source: 'reply_classifier',
  });
}

/**
 * A founder has dealt with a reply themselves: nothing more is sent, and it counts as what it was,
 * a person's reply.
 */
export async function closeReply(
  tx: postgres.TransactionSql,
  id: string,
  now: Date,
): Promise<void> {
  const [reply] = await tx<{ leadId: string | null; creatorId: string | null; receivedAt: Date }[]>`
    UPDATE inbound_replies SET settled_at = ${now} WHERE id = ${id}
    RETURNING lead_id AS "leadId", creator_id AS "creatorId", received_at AS "receivedAt"
  `;
  if (reply) await recordReplyEngaged(tx, reply, now);
}

/** Closes a lead who does not stream (11.3): it gets nothing more of the sequence. */
export async function closeLead(tx: postgres.TransactionSql, leadId: string): Promise<void> {
  await tx`
    UPDATE leads SET status = 'not_a_streamer'
    WHERE id = ${leadId} AND status IN ('imported', 'in_sequence', 'engaged')
  `;
}

/** Opens a lead again who was closed for not streaming: they wrote to us, and a founder says so. */
export async function reopenLead(tx: postgres.TransactionSql, leadId: string): Promise<void> {
  await tx`UPDATE leads SET status = 'engaged' WHERE id = ${leadId} AND status = 'not_a_streamer'`;
}

/** Keeps the channel a lead told us about, in place of any we guessed before. */
export async function keepChannel(
  tx: postgres.TransactionSql,
  leadId: string,
  url: string,
): Promise<void> {
  await tx`UPDATE leads SET channel_url_hint = ${url} WHERE id = ${leadId}`;
}

/**
 * Unsubscribes whoever asks us to stop at every address we may have for them: the one they wrote
 * from, the ones our emails in their reply went to, and with each the account and the lead it
 * belongs to. Returns the addresses at which something still had to stop, normalized.
 */
export async function stopWriting(
  tx: postgres.TransactionSql,
  addresses: readonly string[],
  input: Unsubscribe,
): Promise<string[]> {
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
  const stopped: string[] = [];
  for (const { email_normalized: address } of rows) {
    if (await unsubscribeWithin(tx, address, input)) stopped.push(address);
  }
  return stopped;
}

/** The variants and the template of the answer to a lead who wants in (11.3 step 5). */
export const REPLY_SIGN_IN_STEP = 'reply_sign_in';
export const REPLY_SIGN_IN_TEMPLATE_ID = 'lead.reply_sign_in';
/** One key per lead: they get it once, however often they write that they want in. */
export const replySignInKey = (leadId: string) => `${REPLY_SIGN_IN_STEP}:${leadId}`;

/** What that answer depends on, and what became of it. */
export interface SignInAnswer {
  email: string;
  /** The lead's form date (YYYY-MM-DD), for a variant that quotes it. */
  formDate: string | null;
  /** They have an account by now. */
  signedUp: boolean;
  /** What they wrote after the reply that asks for it closed the lead: they do not stream. */
  closedSince: boolean;
  /** Null until it is queued. */
  queuedAt: Date | null;
  sentAt: Date | null;
  cancelReason: MessageCancelReason | null;
}

export async function signInAnswer(
  sql: Sql,
  leadId: string,
  /** When the reply came that it would answer. */
  receivedAt: Date | null = null,
): Promise<SignInAnswer | null> {
  const [row] = await sql<SignInAnswer[]>`
    SELECT l.email, l.form_date::text AS "formDate", l.creator_id IS NOT NULL AS "signedUp",
           l.status = 'not_a_streamer' AND EXISTS (
             SELECT FROM inbound_replies r
             WHERE r.lead_id = l.id AND r.settled_at IS NOT NULL
               AND r.received_at > ${receivedAt}::timestamptz
               AND coalesce(r.human_label, r.classification ->> 'category') = 'not_a_streamer'
           ) AS "closedSince",
           m.created_at AS "queuedAt", m.sent_at AS "sentAt", m.cancel_reason AS "cancelReason"
    FROM leads l LEFT JOIN messages m ON m.idempotency_key = ${replySignInKey(leadId)}
    WHERE l.id = ${leadId}
  `;
  return row ?? null;
}

/** What `model` says when it was not Claude that sorted a reply. */
export const SORTED_WITHOUT_CLAUDE = {
  headers: 'headers',
  keywords: 'keywords',
  /** Past what is read in a day from one address, or from everyone we do not know. */
  sender_limit: 'sender_limit',
  strangers_limit: 'strangers_limit',
} as const;

/** What the founders call each category. */
export const REPLY_CATEGORY_NAMES: Readonly<Record<ReplyCategory, string>> = {
  interested: 'Interested',
  question: 'Question',
  sent_channel_link: 'Sent their channel',
  not_a_streamer: 'Not a streamer',
  unsubscribe: 'Wants no more mail',
  hostile: 'Hostile',
  auto_reply: 'Automatic reply',
  other: 'Something else',
};

const FROM: Readonly<Record<ReplySender, string>> = {
  lead: 'A lead',
  creator: 'A streamer who signed up',
  unknown: 'Nobody we know',
};
const CHECKED: Readonly<Record<SenderCheck, string>> = {
  pass: 'Passed',
  fail: 'Failed: someone else may have written from this address',
  none: 'None: their mail provider says nothing about it',
};
const SURE: Readonly<Record<ReplyClassification['confidence'], string>> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};
const STOPPED: Readonly<Record<SuppressionReason, string>> = {
  unsubscribe: 'Stopped: they want no more',
  bounce: 'Stopped: the address does not work',
  complaint: 'Stopped: they reported one as spam',
  manual: 'Stopped by a founder',
};

/**
 * What a founder reads about a reply, opened as they look at it (`QueueKind.detail`): it is never
 * copied into the queue. All of it is plain text, and most of it a stranger's.
 */
export async function replyEvidence(
  sql: postgres.Sql,
  sealing: Keyring,
  id: string,
  now: Date = new Date(),
): Promise<EvidenceSection[]> {
  const reply = await getReply(sql, id);
  if (!reply) return [{ heading: 'What they wrote', text: 'This reply is no longer here.' }];
  let words: ReplyWords | null;
  try {
    words = openReplyWords(sealing, reply);
  } catch {
    // Sealed with a key we no longer have. The founder can still decide.
    words = null;
  }
  const others = words?.quotedFor.filter((address) => address !== reply.sender) ?? [];
  const known = others[0] ?? (reply.from === 'unknown' ? null : reply.sender);
  const stopped = known && (await suppressionReason(sql, known));
  const answer = reply.leadId ? await signInAnswer(sql, reply.leadId) : null;

  const row = (label: string, value: string): EvidenceRow => ({ label, value: { text: value } });
  const { classification } = reply;
  const byClaude = classification && !Object.hasOwn(SORTED_WITHOUT_CLAUDE, reply.model ?? '');
  return [
    {
      heading: 'What they wrote',
      text: words
        ? words.text || 'Nothing: the email has no text.'
        : 'It cannot be opened with the keys we have.',
    },
    {
      heading: 'The email',
      rows: [
        row('From', reply.sender),
        row('Who', reply.waits ? 'Somebody who closed their account' : FROM[reply.from]),
        ...(words ? [row('Subject', words.subject || 'None')] : []),
        { label: 'Received', value: { at: reply.receivedAt.toISOString() } },
        row('Address check', CHECKED[reply.senderCheck]),
        ...(others.length > 0 ? [row('We wrote to', others.join(', '))] : []),
        ...(known ? [row('Our emails', stopped ? STOPPED[stopped] : 'They still get them')] : []),
        ...(answer
          ? [
              answer.sentAt
                ? { label: 'Sign-in email', value: { at: answer.sentAt.toISOString() } }
                : row('Sign-in email', 'Not sent'),
            ]
          : []),
        ...(words?.whole ? [row('Note', 'Only quoted mail was found, so all of it is here')] : []),
        ...(words && words.attachments > 0
          ? [row('Files', `${words.attachments}, which we do not keep`)]
          : []),
      ],
    },
    ...(reply.waits ? await keptEvidence(sql, reply.sender, now) : []),
    ...(byClaude
      ? [
          {
            heading: 'What Claude made of it',
            rows: [
              row('How sure', SURE[classification.confidence]),
              row('In short', classification.summary || 'Nothing'),
              ...classification.channel_urls.map((url) => ({
                label: 'Channel',
                value: { code: url },
              })),
            ],
          },
        ]
      : []),
  ];
}
