import { NOTICE_DAYS } from '@sp/config';
import {
  BREACH_CLAUSES,
  isUuid,
  refundEligibility,
  sendPolicy,
  supportReferenceIn,
  supportSubject,
  type Keyring,
  type LicenceOutcome,
  type SendDecision,
} from '@sp/domain';
import type postgres from 'postgres';

import { copyDetails, copyDetailSections } from './copy-details';
import { DecisionRefused } from './decision-refused';
import { keptEvidence } from './kept-accounts';
import { licenceOfThread, openLicenceCases, type PersonLicence } from './licence-record';
import { queueMessage } from './messages';
import type {
  DetailSources,
  EvidenceRow,
  EvidenceSection,
  Letter,
  LetterStart,
  LetterToSend,
} from './queue-kinds';
import { refundOrder } from './refund-order';
import { creatorLedgerFigures } from './shown-money';
import { lastSignature } from './signatures';
import {
  countSupportMessages,
  getSupportThread,
  lockSupportThread,
  supportMessages,
  writeSupportMessage,
  type SupportMessage,
  type SupportThread,
} from './support';
import { recipientState } from './suppressions';

/**
 * The founders' side of buyer support (plan 14.1, 14.2): what they read as they open a conversation
 * and the answer they send. An answer goes out with the founder's decision on its queue item and in
 * no other way: migration 0200 refuses any other email about a conversation.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The template that renders an answer. */
export const SUPPORT_TEMPLATE_ID = 'support.answer';

/** How much of a conversation a founder is shown: the last of it. */
const MESSAGES_SHOWN = 30;
/** For how long the crash logs and system details that went along may be looked at (policy 8.6). */
const DETAILS_DAYS = 90;

const row = (label: string, text: string): EvidenceRow => ({ label, value: { text } });
const at = (label: string, when: Date): EvidenceRow => ({
  label,
  value: { at: when.toISOString() },
});

// ---------------------------------------------------------------------------------------------
// What a founder reads
// ---------------------------------------------------------------------------------------------

const GONE: EvidenceSection = {
  heading: 'What they wrote',
  text: 'This conversation is no longer here: whoever wrote it has deleted their account.',
};
const SEALED = 'It cannot be opened with the keys we have.';

const CHECKED = {
  pass: 'Passed',
  fail: 'Failed: someone else may have written from this address',
  none: 'None: their mail provider says nothing about it',
} as const;

/** One message of a conversation. */
function messageSection({ author, words, at: when, senderCheck, signature }: SupportMessage) {
  return {
    heading:
      author === 'buyer'
        ? 'What they wrote'
        : author === 'assistant'
          ? 'What the assistant answered'
          : 'What we answered',
    text: words ? `${words.text || 'Nothing: the email has no text.'}` : SEALED,
    rows: [
      at('Written', when),
      ...(words?.subject ? [row('Subject', words.subject)] : []),
      ...(senderCheck ? [row('Address check', CHECKED[senderCheck])] : []),
      ...(words && words.attachments > 0
        ? [row('Files', `${words.attachments}, which we do not keep`)]
        : []),
      ...(signature ? [row('Signed', signature)] : []),
    ],
  };
}

/** What a founder reads about a conversation, as they open it: it is never copied into the queue. */
export async function supportEvidence(
  { sql, sealing, crashLogs = null, now = new Date() }: DetailSources,
  threadId: string,
): Promise<EvidenceSection[]> {
  const thread = await getSupportThread(sql, threadId);
  if (!thread) return [GONE];
  const { messages, total } = await supportMessages(sql, sealing, threadId, MESSAGES_SHOWN);
  // What waits for an answer comes first: everything after a founder's last word.
  const last = messages.findLastIndex(({ author }) => author === 'founder');
  const waiting = messages.slice(last + 1);
  const answered = messages.slice(0, last + 1);
  const from = await writerSection(sql, thread, now);
  const about = thread.orderId
    ? await orderSection(sql, thread.orderId, now)
    : thread.entitlementId
      ? await copySection(sql, thread.entitlementId)
      : [];
  const decides = await licenceOfThread(sql, threadId);
  const others = (await openLicenceCases(sql, thread.userId)).filter(
    (one) => one.id !== decides?.id,
  );
  return [
    ...waiting.map(messageSection),
    from,
    ...licenceSection(decides, 'here'),
    ...others.flatMap((licence) => licenceSection(licence, 'elsewhere')),
    ...about,
    ...(await ownPurchaseSection(sql, thread.userId)),
    ...(thread.email ? await keptEvidence(sql, thread.email, now) : []),
    ...answered.map(messageSection),
    ...(total > messages.length
      ? [{ heading: 'Before that', text: `${total - messages.length} older messages.` }]
      : []),
    ...(await detailSections(sql, thread, messages, { crashLogs, now })),
  ];
}

const STOPPED = {
  unsubscribe: 'They still get answers and receipts: they turned the rest off',
  bounce: 'Stopped: the address does not work',
  complaint: 'Stopped: they reported one as spam',
  manual: 'Stopped by a founder',
} as const;

async function writerSection(sql: Sql, thread: SupportThread, now: Date): Promise<EvidenceSection> {
  const [who] = await sql<
    {
      since: Date;
      handle: string | null;
      creatorStatus: string | null;
      orders: number;
      refunds: number;
      conversations: number;
    }[]
  >`
    SELECT u.created_at AS since, c.handle, c.status AS "creatorStatus",
           (SELECT count(*)::int FROM orders o WHERE o.buyer_user_id = u.id AND o.paid_at IS NOT NULL)
             AS orders,
           (SELECT count(*)::int FROM refunds r JOIN orders o ON o.id = r.order_id
            WHERE o.buyer_user_id = u.id AND r.status = 'succeeded') AS refunds,
           (SELECT count(*)::int FROM support_threads t WHERE t.buyer_user_id = u.id)
             AS conversations
    FROM users u LEFT JOIN creators c ON c.user_id = u.id
    WHERE u.id = ${thread.userId}
  `;
  const suppression = thread.email
    ? (await recipientState(sql, thread.email, now)).suppression
    : null;
  return {
    heading: 'Who wrote it',
    rows: [
      thread.email
        ? { label: 'Address', value: { person: thread.userId, text: thread.email } }
        : row('Address', 'None: the account was deleted'),
      ...(suppression ? [row('Our emails', STOPPED[suppression])] : []),
      ...(who
        ? [
            at('Account since', who.since),
            ...(who.handle ? [row('Streamer', `${who.handle}, ${who.creatorStatus ?? ''}`)] : []),
            row('Orders', String(who.orders)),
            row('Refunds before', String(who.refunds)),
            row('Conversations', String(who.conversations)),
          ]
        : []),
      { label: 'Reference', value: { code: thread.reference } },
    ],
  };
}

const ORDER_STATES: Readonly<Record<string, string>> = {
  paid: 'Paid',
  partially_refunded: 'Partly refunded',
  refunded: 'Refunded',
  disputed: 'In dispute at their bank',
  dispute_lost: 'Paid back by their bank',
};
const LICENCES: Readonly<Record<string, string>> = {
  active: 'Active',
  suspended: 'Paused',
  revoked: 'Ended',
};

/** What the refund rules say about an order at this moment, for a founder. */
const BY_THE_RULES = {
  withdrawal: 'Yes: they can still withdraw by law',
  never_activated: 'Yes: in time, and never activated',
  little_played: 'Yes: in time, and played for less than the limit',
  sync: 'Not yet: the game has to go online once, so that we see how long it was played',
  no_playtime: 'A person decides: we have no playtime for it',
  not_synced: 'A person decides: a device has not told us how long it was played',
  unclear_playtime: 'A person decides: a device told us of play that we could not count',
  too_late: 'No: too late',
  played_too_long: 'No: played for too long',
} as const;

async function orderSection(sql: Sql, orderId: string, now: Date): Promise<EvidenceSection[]> {
  const [order] = await sql<
    {
      game: string;
      paidAt: Date;
      totalCents: string;
      status: string;
      licence: string | null;
      flagged: boolean;
    }[]
  >`
    SELECT g.title AS game, o.paid_at AS "paidAt", o.total_cents::text AS "totalCents", o.status,
           e.status AS licence,
           EXISTS (SELECT 1 FROM founder_queue_items q WHERE q.kind = 'fraud_flag'
                     AND q.subject = 'order:' || o.id::text
                     AND (q.status = 'open' OR q.resolution = 'confirm')) AS flagged
    FROM orders o JOIN games g ON g.id = o.game_id LEFT JOIN entitlements e ON e.order_id = o.id
    WHERE o.id = ${orderId} AND o.paid_at IS NOT NULL
  `;
  if (!order) return [];
  // Without the buyer's own time zone the last day may end some hours later than this says.
  const asked = await refundOrder(sql, orderId, { timeZone: null, now });
  const rule = asked ? refundEligibility(asked, now) : null;
  const says = rule && (rule.answer === 'sync' ? rule.answer : rule.reason);
  const played = asked?.played;
  return [
    {
      heading: 'The order',
      rows: [
        row('Game', order.game),
        at('Bought', order.paidAt),
        { label: 'Paid', value: { cents: Number(order.totalCents) } },
        row('State', ORDER_STATES[order.status] ?? order.status),
        row('Licence', order.licence ? (LICENCES[order.licence] ?? order.licence) : 'None yet'),
        ...(asked
          ? [
              row(
                'Played',
                played ? `${played.before + played.since} minutes` : 'We have no playtime for it',
              ),
              ...(asked.refusedMinutes > 0
                ? [row('Not counted', `${asked.refusedMinutes} minutes, by a clock that was wrong`)]
                : []),
            ]
          : []),
        ...(says ? [row('Refund by the rules', BY_THE_RULES[says])] : []),
        ...(order.flagged ? [row('Fraud flag', 'Yes')] : []),
        { label: 'Order', value: { code: orderId } },
      ],
    },
  ];
}

const COPIES: Readonly<Record<string, string>> = {
  creator: 'Creator copy',
  playtest: 'Playtest build',
  review: 'Review copy',
};

async function copySection(sql: Sql, entitlementId: string): Promise<EvidenceSection[]> {
  const [copy] = await sql<{ game: string; kind: string; status: string; since: Date }[]>`
    SELECT g.title AS game, e.kind, e.status, e.created_at AS since
    FROM entitlements e JOIN games g ON g.id = e.game_id WHERE e.id = ${entitlementId}
  `;
  if (!copy) return [];
  return [
    {
      heading: 'The copy',
      rows: [
        row('Game', copy.game),
        row('Kind', COPIES[copy.kind] ?? copy.kind),
        at('Given', copy.since),
        row('Licence', LICENCES[copy.status] ?? copy.status),
      ],
    },
  ];
}

/**
 * A licence that is to end: where it stands, and that it is decided elsewhere. `here` is the
 * conversation about it. In any other of theirs what they wrote may still be their objection.
 */
function licenceSection(
  licence: PersonLicence | null,
  where: 'here' | 'elsewhere',
): EvidenceSection[] {
  const about = licence?.case;
  if (!licence || !about) return [];
  const decide = `with our reasons, within ${NOTICE_DAYS.objection} days (Game Licence 14.3). Keep the licence or end it on their page, and they read that in an email. An answer from here decides nothing.`;
  return [
    {
      heading: where === 'here' ? 'Their licence' : 'We plan to end a licence of theirs',
      text: about.ended
        ? 'This is decided. If they are right after all, give the licence back on their page.'
        : where === 'here'
          ? `We owe them an answer, ${decide}`
          : `This may be what they say to that. If it is, we owe them an answer, ${decide}`,
      rows: [
        ...(where === 'here' ? [] : [row('Game', licence.game)]),
        row('Clause', BREACH_CLAUSES[about.breach]),
        ...(about.openedBy ? [row('Opened by', about.openedBy)] : []),
        at('We wrote to them', about.openedAt),
        at('Our email named', about.endsOn),
        ...(about.pausedAt ? [at('Paused', about.pausedAt)] : []),
        ...(about.ended ? [at(OUTCOMES[about.ended.outcome], about.ended.at)] : []),
      ],
    },
  ];
}

const OUTCOMES: Readonly<Record<LicenceOutcome, string>> = {
  ended: 'Ended',
  kept: 'Kept',
  given_up: 'Given up',
  gone: 'Gone another way',
};

const SIGNS: Readonly<Record<string, string>> = {
  account: 'bought from the streamer’s own account',
  card: 'paid with a card that the streamer uses',
  device: 'bought on a device that opened their dashboard',
  ip: 'bought from a network that opened their dashboard',
  payout_name: 'their payout name is on the payment',
  founder: 'a founder found it out',
};

/** Orders of a streamer's code that are shown with the reason why they earned nothing. */
const OWN_PURCHASES_SHOWN = 10;

/**
 * Of a streamer, the orders that counted as their own purchase and by what signs, for an objection
 * to one (Creator Terms 8.4, plan 13). The signs say something about a buyer, so the streamer never
 * hears them.
 */
async function ownPurchaseSection(sql: Sql, userId: string): Promise<EvidenceSection[]> {
  const orders = await sql<
    { id: string; game: string; paidAt: Date; reasons: string[]; total: number }[]
  >`
    SELECT o.id, g.title AS game, o.paid_at AS "paidAt", o.attribution_reasons AS reasons,
           count(*) OVER ()::int AS total
    FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id
    JOIN creators c ON c.id = k.creator_id
    JOIN games g ON g.id = o.game_id
    WHERE c.user_id = ${userId} AND o.attribution = 'self_purchase'
    ORDER BY o.paid_at DESC, o.id DESC LIMIT ${OWN_PURCHASES_SHOWN}
  `;
  const total = orders[0]?.total ?? 0;
  if (total === 0) return [];
  return [
    {
      heading: 'Orders that counted as their own purchase',
      text: 'For you alone: the reasons say something about a buyer. Tell the streamer whether the order counts, never why it did not. If one should count, credit it on the page of their sales.',
      rows: [
        ...orders.flatMap(({ id, game, paidAt, reasons }) => [
          at(game, paidAt),
          row('Because', reasons.map((reason) => SIGNS[reason] ?? reason).join(', ')),
          { label: 'Order', value: { code: id } },
        ]),
        ...(total > orders.length ? [row('Older', String(total - orders.length))] : []),
      ],
    },
  ];
}

/** The crash logs and system details, if they went along with a message, for as long as we may. */
async function detailSections(
  sql: Sql,
  thread: SupportThread,
  messages: readonly SupportMessage[],
  { crashLogs, now }: { crashLogs: DetailSources['crashLogs']; now: Date },
): Promise<EvidenceSection[]> {
  const theirs = messages.filter(({ author }) => author === 'buyer');
  const along = theirs.some(
    ({ withDetails, at: when }) =>
      withDetails && now.getTime() - when.getTime() < DETAILS_DAYS * 86_400_000,
  );
  const until = theirs.at(-1)?.at;
  if (!along || !until || !thread.entitlementId) {
    return thread.topic === 'not_working'
      ? [
          {
            heading: 'Crash logs and system details',
            text: thread.entitlementId
              ? 'None: they did not send any, or it was more than 90 days ago.'
              : 'None: they did not say which game it is about.',
          },
        ]
      : [];
  }
  return copyDetailSections(await copyDetails(sql, thread.entitlementId, until), crashLogs ?? null);
}

// ---------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------

const NO_MAIL: Readonly<Record<Extract<SendDecision, { send: false }>['reason'], string>> = {
  unsubscribed: 'They asked us to stop writing to them, so nothing can be sent.',
  opted_out: 'They asked us to stop writing to them, so nothing can be sent.',
  paused: 'They have paused our emails, so nothing can be sent.',
  bounce:
    'Email to their address bounces, so nothing can be sent. If they wrote from another address, answer them there from your own mailbox.',
  complaint: 'They marked an email of ours as spam, so nothing can be sent.',
  manual: 'A founder stopped our emails to them, so nothing can be sent.',
};

/** Why a conversation cannot be answered from here, for the founder; null when it can. */
export async function whyNoAnswer(
  sql: Sql,
  thread: SupportThread,
  now: Date,
): Promise<string | null> {
  if (!thread.email || thread.deleted) {
    return 'They have deleted their account, so there is nobody to write to.';
  }
  const decision = sendPolicy('support', await recipientState(sql, thread.email, now));
  return decision.send ? null : NO_MAIL[decision.reason];
}

/** What a founder starts an answer from; null when the conversation is gone. */
export async function supportStart(
  { sql }: DetailSources,
  threadId: string,
  founder: { id: string; now: Date },
): Promise<LetterStart | null> {
  const thread = await getSupportThread(sql, threadId);
  if (!thread) return null;
  const [blocked, signature, creator] = await Promise.all([
    whyNoAnswer(sql, thread, founder.now),
    lastSignature(sql, founder.id),
    sql<{ id: string }[]>`SELECT id FROM creators WHERE user_id = ${thread.userId}`,
  ]);
  const [streamer] = creator;
  return {
    to: thread.email ?? '',
    subject: supportSubject(thread.topic, thread.reference),
    text: '',
    signature,
    notes: [
      `Keep #${thread.reference} in the subject: by it, what they write back comes into this conversation.`,
      ...(thread.topic === 'refunds' || thread.topic === 'not_working'
        ? ['An email moves no money. A refund is a decision of its own in this queue.']
        : []),
    ],
    rejected: null,
    waiting: false,
    blocked,
    facts: {
      formDate: null,
      figures: streamer ? await creatorLedgerFigures(sql, streamer.id, founder.now) : null,
    },
  };
}

/**
 * Sends a founder's answer, in the transaction that records their decision: the message with its
 * words as they go out, the email and its job, and the conversation as answered.
 */
export async function sendSupportAnswer(
  tx: postgres.TransactionSql,
  threadId: string,
  letter: LetterToSend,
  decision: { itemId: string; founderId: string; now: Date },
): Promise<{ message: string }> {
  const { now } = decision;
  const thread = await lockSupportThread(tx, threadId);
  if (!thread?.email) throw new DecisionRefused('This conversation is no longer here.');
  const why = await whyNoAnswer(tx, thread, now);
  if (why) throw new DecisionRefused(why);
  if (supportReferenceIn(letter.subject) !== thread.reference) {
    throw new DecisionRefused(
      `Put (#${thread.reference}) back into the subject: without it, what they write back does not find this conversation.`,
    );
  }
  const { message } = await sayInThread(tx, thread, letter, decision);
  return { message };
}

/**
 * Writes what a founder says into a conversation that the caller holds, and queues the email that it goes
 * out in. `itemId` is the item that it decides, and null for a decision that is made elsewhere in
 * the console: the database sends neither without the record of who decided it (0200, 0202).
 */
export async function sayInThread(
  tx: postgres.TransactionSql,
  thread: SupportThread,
  letter: Omit<LetterToSend, 'accepted'>,
  { founderId, itemId, now }: { founderId: string; itemId: string | null; now: Date },
): Promise<{ said: string; message: string }> {
  const { subject, text, signature } = letter;
  if (!thread.email) throw new Error('there is nobody to write to');
  const said = await writeSupportMessage(tx, letter.sealing, {
    threadId: thread.id,
    author: 'founder',
    words: { subject, text, attachments: 0 },
    founder: { id: founderId, signature, queueItemId: itemId },
    now,
  });
  if (!said) throw new Error('the answer was not written');
  const message = await queueMessage(tx, letter.queue, {
    kind: 'support',
    recipient: thread.email,
    templateId: SUPPORT_TEMPLATE_ID,
    idempotencyKey: `support_answer:${said}`,
    supportMessageId: said,
    requestId: letter.requestId,
    now,
  });
  await tx`
    UPDATE support_threads
    SET status = 'answered', answered_by = 'founder', waiting_since = NULL, updated_at = ${now}
    WHERE id = ${thread.id}
  `;
  return { said, message: message.id };
}

/** A founder ends a conversation without an answer. Whoever writes again opens it again. */
export async function closeSupport(tx: postgres.TransactionSql, threadId: string): Promise<void> {
  await lockSupportThread(tx, threadId);
  await tx`
    UPDATE support_threads SET status = 'closed', waiting_since = NULL WHERE id = ${threadId}
  `;
}

/** How much of a conversation there is to have read, as a founder decides about it. */
export const supportReadUpTo = async (sql: Sql, threadId: string): Promise<string> =>
  isUuid(threadId) ? String(await countSupportMessages(sql, threadId)) : '';

/** An answer as the send job renders it, with what it answers. */
export interface SupportMail extends Letter {
  /** The last that they had written on our own pages, which nobody else can have written. */
  answers: string | null;
  /** It tells of a decision that was made elsewhere in the console, and is no answer from the inbox. */
  notice: boolean;
}

/** The answer that an email carries; null when no founder wrote one. */
export async function supportMail(
  sql: Sql,
  sealing: Keyring,
  supportMessageId: string,
): Promise<SupportMail | null> {
  if (!isUuid(supportMessageId)) return null;
  const [said] = await sql<{ threadId: string; notice: boolean }[]>`
    SELECT thread_id AS "threadId", queue_item_id IS NULL AS notice FROM support_messages
    WHERE id = ${supportMessageId} AND author = 'founder'
  `;
  if (!said) return null;
  const { messages } = await supportMessages(sql, sealing, said.threadId, MESSAGES_SHOWN);
  const place = messages.findIndex(({ id }) => id === supportMessageId);
  const letter = messages[place];
  if (!letter?.words) return null;
  const before = messages.slice(0, place).findLast(({ author }) => author === 'buyer');
  return {
    subject: letter.words.subject ?? '',
    text: letter.words.text,
    signature: letter.signature ?? '',
    answers: before?.senderCheck === null ? (before.words?.text ?? null) : null,
    notice: said.notice,
  };
}
