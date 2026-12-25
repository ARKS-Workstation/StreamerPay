import {
  answerSubject,
  open,
  seal,
  sendPolicy,
  stopRequest,
  type FounderReason,
  type Keyring,
  type Sealed,
  type SendDecision,
} from '@sp/domain';
import type postgres from 'postgres';

import { DecisionRefused } from './decision-refused';
import { creatorLedgerFigures } from './ledger';
import { queueMessage, type TransactionalQueue } from './messages';
import type {
  DetailSources,
  EvidenceSection,
  Letter,
  LetterStart,
  LetterToSend,
} from './queue-kinds';
import {
  closeReply,
  getReply,
  lockReply,
  openReplyWords,
  type ReplyWords,
  type StoredReply,
} from './reply-record';
import type { MessageCancelReason, ReplyDraftOutcome } from './schema/messages';
import { leadFormDate } from './sequence';
import { recipientState } from './suppressions';

/**
 * Answers to questions (plan 11.3, P22): the draft that the model writes from the answer bank, and
 * the answer that a founder makes of it and sends. The model's draft goes no further than the
 * founder's screen. An answer goes out with the founder's decision on the queue item and in no
 * other way: `sendAnswer` runs inside that decision, and migration 0063 refuses any other message
 * of its kind.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The job that drafts an answer; `{ replyId }` is its payload. */
export const REPLY_DRAFT_JOB = 'reply-draft';

/** Its retry policy, that of the job that sorts replies: about two hours in all. */
export const REPLY_DRAFT_POLICY = {
  retryLimit: 8,
  retryDelaySeconds: 30,
  retryDelayMaxSeconds: 3600,
  // Three tries at a draft, each with time for the longest one.
  expireInSeconds: 600,
} as const;

/** Hours after which a draft that was asked for and never came counts as lost with its job. */
export const REPLY_DRAFT_WINDOW_HOURS = 4;

/** The template that renders an answer, and its one message per reply. */
export const ANSWER_TEMPLATE_ID = 'reply.answer';
const answerKey = (replyId: string) => `reply_answer:${replyId}`;

/** What the draft check found wrong with a draft (`DraftProblem` in @sp/emails). */
export interface DraftFinding {
  kind: string;
  found: string;
}

/** What the model wrote, as it is sealed. */
export interface DraftWords {
  text: string;
  /** What the person asks that no approved answer covers. */
  missing: string;
  /** Why the model itself says that it may be wrong. */
  doubt: FounderReason | null;
  /** Why the draft is not used. */
  problems: readonly DraftFinding[];
}

const draftContext = (replyId: string) => `reply_draft:${replyId}`;
const answerContext = (replyId: string) => `reply_answer:${replyId}`;

const openJson = (keyring: Keyring, sealed: Sealed, context: string): unknown =>
  JSON.parse(open(keyring, sealed, context).toString('utf8'));

// ---------------------------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------------------------

/**
 * Asks for a draft of an answer, in the transaction that puts the question before the founders.
 * Asking again changes nothing.
 */
export async function askForDraft(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  replyId: string,
  context: { requestId: string; now: Date },
): Promise<void> {
  const asked = await tx`
    INSERT INTO reply_drafts (reply_id, asked_at) VALUES (${replyId}, ${context.now})
    ON CONFLICT (reply_id) DO NOTHING
  `;
  if (asked.count > 0) await queueDraft(tx, queue, replyId, context.requestId);
}

const queueDraft = (
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  replyId: string,
  requestId: string,
) => queue.send(REPLY_DRAFT_JOB, { requestId, payload: { replyId } }, tx);

/** Whether a reply still waits for its draft, and still for a founder who would read it. */
export async function draftState(
  sql: Sql,
  replyId: string,
): Promise<{ outcome: ReplyDraftOutcome; open: boolean } | null> {
  const [row] = await sql<{ outcome: ReplyDraftOutcome; open: boolean }[]>`
    SELECT d.outcome, EXISTS (
      SELECT 1 FROM founder_queue_items q
      WHERE q.kind = 'reply' AND q.status = 'open'
        AND q.subject IN ('inbound_reply:' || d.reply_id::text, 'inbound_question:' || d.reply_id::text)
    ) AS open
    FROM reply_drafts d WHERE d.reply_id = ${replyId}
  `;
  return row ?? null;
}

/** Keeps what came of a draft. One that was finished before stays as it was. */
export async function finishDraft(
  sql: Sql,
  sealing: Keyring,
  replyId: string,
  result: {
    outcome: Exclude<ReplyDraftOutcome, 'waiting'>;
    model?: string;
    words?: DraftWords;
    answerIds?: readonly string[];
  },
  now: Date,
): Promise<boolean> {
  const sealed = result.words
    ? seal(sealing, JSON.stringify(result.words), draftContext(replyId))
    : null;
  const finished = await sql`
    UPDATE reply_drafts
    SET outcome = ${result.outcome}, body_encrypted = ${sealed?.ciphertext ?? null},
        body_key_version = ${sealed?.keyVersion ?? null},
        answer_ids = ${[...(result.answerIds ?? [])]}::uuid[], model = ${result.model ?? null},
        finished_at = ${now}
    WHERE reply_id = ${replyId} AND outcome = 'waiting'
  `;
  return finished.count > 0;
}

/**
 * Asks again for the drafts that found an empty answer bank, now that a founder has approved
 * something, and ends those whose job was lost. Returns how many of each.
 */
export async function reviveDrafts(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  context: { requestId: string; now: Date },
): Promise<{ asked: number; lost: number }> {
  const { now, requestId } = context;
  const lost = await sql`
    UPDATE reply_drafts SET outcome = 'unavailable', finished_at = ${now}
    WHERE outcome = 'waiting'
      AND asked_at < ${now}::timestamptz - make_interval(hours => ${REPLY_DRAFT_WINDOW_HOURS})
  `;
  const asked = await sql.begin(async (tx) => {
    const rows = await tx<{ reply_id: string }[]>`
      UPDATE reply_drafts d SET outcome = 'waiting', asked_at = ${now}, finished_at = NULL
      WHERE d.outcome = 'no_answers'
        AND EXISTS (SELECT 1 FROM answer_bank WHERE status = 'approved')
        AND EXISTS (
          SELECT 1 FROM founder_queue_items q
          WHERE q.kind = 'reply' AND q.status = 'open' AND q.subject IN (
            'inbound_reply:' || d.reply_id::text, 'inbound_question:' || d.reply_id::text
          )
        )
      RETURNING d.reply_id
    `;
    for (const row of rows) await queueDraft(tx, queue, row.reply_id, requestId);
    return rows.length;
  });
  return { asked, lost: lost.count };
}

/** A draft as a founder gets it. */
interface ReplyDraft {
  outcome: ReplyDraftOutcome;
  /** Null when there is none, or it cannot be opened any more. */
  words: DraftWords | null;
  /** The questions of the approved answers that it was drafted from. */
  from: readonly string[];
}

async function replyDraft(sql: Sql, sealing: Keyring, replyId: string): Promise<ReplyDraft | null> {
  const [row] = await sql<
    {
      outcome: ReplyDraftOutcome;
      body_encrypted: Buffer | null;
      body_key_version: number | null;
      from: string[];
    }[]
  >`
    SELECT d.outcome, d.body_encrypted, d.body_key_version, ARRAY(
      SELECT b.question FROM unnest(d.answer_ids) WITH ORDINALITY AS used (id, place)
      JOIN answer_bank b ON b.id = used.id ORDER BY used.place
    ) AS from
    FROM reply_drafts d WHERE d.reply_id = ${replyId}
  `;
  if (!row) return null;
  let words: DraftWords | null = null;
  if (row.body_encrypted && row.body_key_version !== null) {
    try {
      const sealed = { ciphertext: row.body_encrypted, keyVersion: row.body_key_version };
      words = openJson(sealing, sealed, draftContext(replyId)) as DraftWords;
    } catch {
      // Sealed with a key we no longer have: the founder writes their own.
    }
  }
  return { outcome: row.outcome, words, from: row.from };
}

const quoted = (questions: readonly string[]) => questions.map((q) => `“${q}”`).join(', ');

/** What a founder should know about the draft, or why there is none, a sentence each. */
function draftNotes(draft: ReplyDraft | null): string[] {
  if (!draft) return [];
  const { outcome, words, from } = draft;
  const missing = words?.missing ? [`Not in the answer bank: ${words.missing}`] : [];
  switch (outcome) {
    case 'waiting':
      return ['Claude is writing a draft. It shows up here when it’s ready.'];
    case 'drafted':
      if (!words) return ['The draft cannot be opened with the keys we have.'];
      return [
        `Claude’s draft comes from ${quoted(from)} in the answer bank.`,
        ...missing,
        ...(words.doubt === 'low_confidence' ? ['Claude is not sure of it.'] : []),
        ...(words.doubt === 'needs_human' ? ['Claude says that a person should decide.'] : []),
      ];
    case 'not_covered':
      return ['No approved answer covers this, so there’s no draft.', ...missing];
    case 'rejected':
      return ['Claude’s draft broke the rules for our emails, so it’s not used.', ...missing];
    case 'refused':
      return ['Claude declined to write a draft.'];
    case 'cut_off':
    case 'unreadable':
      return ['Claude’s draft could not be read.'];
    case 'no_answers':
      return [
        'No answer in the bank is approved yet, so there’s no draft. The bank is under Messages.',
      ];
    case 'unavailable':
      return ['Claude could not be reached, so there’s no draft.'];
    case 'not_needed':
      return [];
  }
}

/** A question that waits for a founder's answer. */
export interface WaitingAnswer {
  /** Its item in the queue, where the answer is written and sent. */
  itemId: string;
  from: string;
  /** When they wrote. */
  at: Date;
  /** What it is about; none when a founder filed it. */
  topics: string[];
  /** `none` too when no draft is asked for, as for a legal matter (`wantsDraft`). */
  draft: 'writing' | 'ready' | 'none';
}

/** The questions that wait for an answer, in the order of the queue; `total` counts them all. */
export async function waitingAnswers(
  sql: Sql,
  limit: number,
): Promise<{ questions: WaitingAnswer[]; total: number }> {
  const rows = await sql<(WaitingAnswer & { total: number })[]>`
    SELECT q.id AS "itemId", r.sender AS "from", r.received_at AS at,
           ARRAY(SELECT jsonb_array_elements_text(q.evidence->'topics')) AS topics,
           CASE d.outcome WHEN 'waiting' THEN 'writing' WHEN 'drafted' THEN 'ready' ELSE 'none' END
             AS draft,
           count(*) OVER ()::int AS total
    FROM founder_queue_items q
    -- Either 'inbound_reply:<its ID>' or 'inbound_question:<its ID>'.
    JOIN inbound_replies r ON r.id = split_part(q.subject, ':', 2)::uuid
    LEFT JOIN reply_drafts d ON d.reply_id = r.id
    WHERE q.kind = 'reply' AND q.status = 'open' AND q.evidence->>'category' = 'question'
    ORDER BY q.urgent DESC, q.default_at NULLS LAST, q.created_at, q.id
    LIMIT ${limit}
  `;
  return {
    questions: rows.map(({ itemId, from, at, topics, draft }) => ({
      ...{ itemId, from, at, topics, draft },
    })),
    total: rows[0]?.total ?? 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

const NO_MAIL: Readonly<Record<Extract<SendDecision, { send: false }>['reason'], string>> = {
  unsubscribed: 'They asked us to stop writing to them, so nothing can be sent.',
  opted_out: 'They asked us to stop writing to them, so nothing can be sent.',
  paused: 'They have paused our emails, so nothing can be sent.',
  bounce: 'Email to their address bounces, so nothing can be sent.',
  complaint: 'They marked an email of ours as spam, so nothing can be sent.',
  manual: 'A founder stopped our emails to them, so nothing can be sent.',
};

/** Why a reply cannot be answered from here, in a sentence for the founder; null when it can. */
export async function whyNoAnswer(
  sql: Sql,
  sealing: Keyring,
  reply: StoredReply,
  now: Date,
): Promise<string | null> {
  if (reply.from === 'unknown') {
    return 'We don’t know this address, and from here we write only to people who left us theirs. Answer from your own mailbox.';
  }
  // By what they wrote, whatever the clocks of two servers make of when they wrote it.
  const words = wordsOf(sealing, reply);
  const stop =
    reply.label === 'unsubscribe' ||
    reply.classification?.category === 'unsubscribe' ||
    (words !== null && stopRequest({ ...words, automatic: false }) !== null);
  if (stop) return NO_MAIL.unsubscribed;
  const state = await recipientState(sql, reply.sender, now);
  const decision = sendPolicy('answer', state, reply.receivedAt);
  return decision.send ? null : NO_MAIL[decision.reason];
}

function wordsOf(sealing: Keyring, reply: StoredReply): ReplyWords | null {
  try {
    return openReplyWords(sealing, reply);
  } catch {
    return null;
  }
}

/** The first name that a founder last signed an email with. */
async function lastSignature(sql: Sql, founderId: string): Promise<string> {
  const [row] = await sql<{ signature: string }[]>`
    SELECT signature FROM (
      SELECT signature, created_at AS at FROM reply_answers WHERE sent_by = ${founderId}
      UNION ALL
      SELECT signature, approved_at FROM message_variants
      WHERE approved_by = ${founderId} AND signature IS NOT NULL
    ) signed ORDER BY at DESC LIMIT 1
  `;
  return row?.signature ?? '';
}

/** What a founder starts an answer from; null when the reply is gone. */
export async function answerStart(
  { sql, sealing }: DetailSources,
  replyId: string,
  founder: { id: string; now: Date },
): Promise<LetterStart | null> {
  const reply = await getReply(sql, replyId);
  if (!reply) return null;
  const [blocked, draft, signature, formDate, figures] = await Promise.all([
    whyNoAnswer(sql, sealing, reply, founder.now),
    replyDraft(sql, sealing, replyId),
    lastSignature(sql, founder.id),
    reply.leadId ? leadFormDate(sql, reply.leadId) : null,
    reply.creatorId ? creatorLedgerFigures(sql, reply.creatorId, founder.now) : null,
  ]);
  const used = draft?.outcome === 'drafted' ? (draft.words?.text ?? '') : '';
  return {
    to: reply.answerTo,
    subject: answerSubject(wordsOf(sealing, reply)?.subject ?? ''),
    text: used,
    signature,
    notes: draftNotes(draft),
    rejected:
      draft?.outcome === 'rejected' && draft.words
        ? { text: draft.words.text, problems: draft.words.problems }
        : null,
    waiting: draft?.outcome === 'waiting',
    blocked,
    facts: { formDate: formDate ?? null, figures },
  };
}

/**
 * Sends a founder's answer, in the transaction that records their decision: the message and its
 * job, the words as they go out, and the reply as dealt with. What may be sent is asked again here,
 * since they may have told us to stop while the founder was writing.
 */
export async function sendAnswer(
  tx: postgres.TransactionSql,
  replyId: string,
  letter: LetterToSend,
  decision: { itemId: string; founderId: string; now: Date },
): Promise<{ message: string }> {
  const reply = await lockReply(tx, replyId);
  if (!reply) throw new DecisionRefused('This reply is no longer here.');
  const why = await whyNoAnswer(tx, letter.sealing, reply, decision.now);
  if (why) throw new DecisionRefused(why);
  const message = await queueMessage(tx, letter.queue, {
    kind: 'answer',
    recipient: reply.answerTo,
    templateId: ANSWER_TEMPLATE_ID,
    idempotencyKey: answerKey(reply.id),
    leadId: reply.leadId,
    creatorId: reply.creatorId,
    requestId: letter.requestId,
    now: decision.now,
  });
  if (!message.queued) throw new DecisionRefused('This reply has been answered already.');
  const { subject, text, signature } = letter;
  const words: Letter = { subject, text, signature };
  const sealed = seal(letter.sealing, JSON.stringify(words), answerContext(reply.id));
  await tx`
    INSERT INTO reply_answers (reply_id, queue_item_id, message_id, body_encrypted,
                               body_key_version, signature, sent_by, created_at)
    VALUES (${reply.id}, ${decision.itemId}, ${message.id}, ${sealed.ciphertext},
            ${sealed.keyVersion}, ${signature}, ${decision.founderId}, ${decision.now})
  `;
  await closeReply(tx, reply.id, decision.now);
  return { message: message.id };
}

/** An answer as the send job renders it, with when the person wrote what it answers. */
export async function answerMail(
  sql: Sql,
  sealing: Keyring,
  messageId: string,
): Promise<Letter | null> {
  const [row] = await sql<{ reply_id: string; body_encrypted: Buffer; body_key_version: number }[]>`
    SELECT reply_id, body_encrypted, body_key_version FROM reply_answers
    WHERE message_id = ${messageId}
  `;
  if (!row) return null;
  const sealed = { ciphertext: row.body_encrypted, keyVersion: row.body_key_version };
  return openJson(sealing, sealed, answerContext(row.reply_id)) as Letter;
}

/** When the person wrote what a message answers; null for a message that answers nothing. */
export async function answerAskedAt(sql: Sql, messageId: string): Promise<Date | null> {
  const [row] = await sql<{ received_at: Date }[]>`
    SELECT r.received_at FROM reply_answers a JOIN inbound_replies r ON r.id = a.reply_id
    WHERE a.message_id = ${messageId}
  `;
  return row?.received_at ?? null;
}

const NOT_SENT: Readonly<Partial<Record<MessageCancelReason, string>>> = {
  unsubscribed: 'Not sent: they asked us to stop first',
  bounce: 'Not sent: their address does not work',
  complaint: 'Not sent: they marked an email of ours as spam',
  manual: 'Not sent: a founder stopped our emails to them',
};

/** The answer that went to a reply, for whoever opens its queue item later. */
export async function answerEvidence(
  sql: Sql,
  sealing: Keyring,
  replyId: string,
): Promise<EvidenceSection[]> {
  const [row] = await sql<
    { message_id: string; sentAt: Date | null; cancelReason: MessageCancelReason | null }[]
  >`
    SELECT a.message_id, m.sent_at AS "sentAt", m.cancel_reason AS "cancelReason"
    FROM reply_answers a JOIN messages m ON m.id = a.message_id WHERE a.reply_id = ${replyId}
  `;
  if (!row) return [];
  const letter = await answerMail(sql, sealing, row.message_id).catch(() => null);
  return [
    {
      heading: 'What we answered',
      text: letter
        ? `${letter.text}\n\n${letter.signature}`
        : 'It cannot be opened with the keys we have.',
      rows: [
        ...(letter ? [{ label: 'Subject', value: { text: letter.subject } }] : []),
        {
          label: 'Sent',
          value: row.sentAt
            ? { at: row.sentAt.toISOString() }
            : {
                text: row.cancelReason
                  ? (NOT_SENT[row.cancelReason] ?? 'Not sent: it failed on our side')
                  : 'On its way',
              },
        },
      ],
    },
  ];
}
