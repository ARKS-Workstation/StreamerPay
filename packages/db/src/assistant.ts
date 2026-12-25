import { AI_PRICES, ASSISTANT } from '@sp/config';
import {
  asksForPerson,
  isUuid,
  refundEligibility,
  type AssistantFlow,
  type HandOverReason,
  type Keyring,
  type SupportTopic,
} from '@sp/domain';
import type postgres from 'postgres';

import { refundOrder } from './refund-order';
import {
  beginThread,
  getSupportThread,
  lockAccount,
  lockSupportThread,
  openSupportWords,
  writeSupportMessage,
  type SealedSupportMessage,
} from './support';

/**
 * What the AI assistant (plan 14.1, T66) keeps and may read. A conversation with it is a support
 * thread that nobody waits for yet: handing over carries on in it (`sendSupportRequest`). Each
 * question is counted before the model hears it, so no number of them at once gets past the limits.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** What became of a question. */
export type AssistantTurn = {
  /** What they asked; null when it cannot be opened any more. */
  question: string | null;
} & (
  | { state: 'waiting' }
  | {
      state: 'answered';
      answer: string | null;
      /** The help sections it relies on. */
      sections: string[];
      flow: AssistantFlow | null;
    }
  | { state: 'handed_over'; reason: HandOverReason }
);

/** A conversation as far as it goes. */
export interface AssistantTalk {
  threadId: string;
  turns: AssistantTurn[];
  /** What the assistant took it to be about, for the form; null when it cannot say. */
  topic: SupportTopic | null;
  /** The order it is about, or the copy, as `supportGames` calls it. */
  about: string | null;
}

export type AskedAssistant =
  /** The model answers this one: `endAssistantQuestion` says what it came to. */
  | { status: 'ask'; questionId: string; talk: AssistantTalk }
  /** There is nothing to ask the model: it was answered before, or a person has to. */
  | { status: 'ended'; talk: AssistantTalk }
  /** The account is closed, or that conversation is not theirs, or it went to a person. */
  | { status: 'refused' };

/** A question without an answer for longer than this was left behind by a server that stopped. */
const LOST_AFTER_MS = 2 * ASSISTANT.seconds * 1000;
const DAY_MS = 86_400_000;
const MICROCENTS = 1_000_000n;
/** What one answer costs, as a guess on the high side, until we know. */
const RESERVED = 5n * MICROCENTS;

/** What the model's calls cost, in millionths of a cent. */
export const assistantCost = (used: {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
}): bigint =>
  BigInt(
    used.input_tokens * AI_PRICES.input +
      used.cache_creation_input_tokens * AI_PRICES.cacheWrite +
      used.cache_read_input_tokens * AI_PRICES.cacheRead +
      used.output_tokens * AI_PRICES.output,
  );

/** What everybody's answers have cost within the last day, in cents, rounded up. */
export async function assistantSpent(sql: Sql, now: Date): Promise<number> {
  const [row] = await sql<{ cost: string }[]>`
    SELECT coalesce(sum(cost_microcents), 0)::text AS cost FROM assistant_questions
    WHERE asked_at > ${new Date(now.getTime() - DAY_MS)}
  `;
  return Number((BigInt(row?.cost ?? 0) + MICROCENTS - 1n) / MICROCENTS);
}

/** Whether another question would go past a limit. */
async function pastLimit(
  tx: postgres.TransactionSql,
  { userId, threadId, now }: { userId: string; threadId: string; now: Date },
): Promise<boolean> {
  const since = new Date(now.getTime() - DAY_MS);
  const [count] = await tx<{ inThread: number; theirs: number; cost: string }[]>`
    SELECT (SELECT count(*)::int FROM assistant_questions WHERE thread_id = ${threadId})
             AS "inThread",
           count(*)::int AS theirs, coalesce(sum(q.cost_microcents), 0)::text AS cost
    FROM assistant_questions q JOIN support_threads t ON t.id = q.thread_id
    WHERE t.buyer_user_id = ${userId} AND q.asked_at > ${since}
  `;
  const { person, everybody } = ASSISTANT.centsADay;
  return (
    !count ||
    count.inThread >= ASSISTANT.questions ||
    count.theirs >= ASSISTANT.questionsADay ||
    BigInt(count.cost) >= BigInt(person) * MICROCENTS ||
    (await assistantSpent(tx, now)) >= everybody
  );
}

/**
 * Takes a question, and says whether the model is to answer it. One that a person has to answer, or
 * that is past a limit, is written down all the same: the form then has it.
 */
export async function askAssistant(
  sql: postgres.Sql,
  sealing: Keyring,
  asked: {
    userId: string;
    /** The conversation it goes on; null for a new one. */
    threadId: string | null;
    /** Made by the page for this question: sent twice, it is one. */
    key: string;
    text: string;
  },
  now: Date,
): Promise<AskedAssistant> {
  const { userId, threadId, key, text } = asked;
  return sql.begin(async (tx): Promise<AskedAssistant> => {
    // One question at a time is counted, whoever asks. The model hears it only after this is over.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('assistant_questions', 0))`;
    if (!(await lockAccount(tx, userId))) return { status: 'refused' };
    const [before] = await tx<{ threadId: string; userId: string; id: string; askedAt: Date }[]>`
      SELECT q.message_id AS id, q.thread_id AS "threadId", q.asked_at AS "askedAt",
             t.buyer_user_id AS "userId"
      FROM support_messages m JOIN assistant_questions q ON q.message_id = m.id
      JOIN support_threads t ON t.id = q.thread_id
      WHERE m.form_key = ${key}
    `;
    if (before) {
      if (before.userId !== userId) return { status: 'refused' };
      if (now.getTime() - before.askedAt.getTime() > LOST_AFTER_MS) {
        await endQuestion(tx, before.id, { reason: 'no_answer', now });
      }
      return { status: 'ended', talk: await talkOf(tx, sealing, before.threadId) };
    }

    const thread = threadId
      ? await lockSupportThread(tx, threadId)
      : await beginThread(tx, {
          ...{ userId, topic: 'other', began: 'assistant' },
          game: null,
          now,
        });
    if (thread?.userId !== userId || thread.began !== 'assistant' || thread.status !== 'open') {
      return { status: 'refused' };
    }
    const limited = await pastLimit(tx, { userId, threadId: thread.id, now });
    const id = await writeSupportMessage(tx, sealing, {
      ...{ threadId: thread.id, author: 'buyer', formKey: key, now },
      words: { subject: null, text, attachments: 0 },
    });
    if (!id) throw new Error('the question was not written');
    await tx`UPDATE support_threads SET updated_at = ${now} WHERE id = ${thread.id}`;
    await tx`
      INSERT INTO assistant_questions (message_id, thread_id, asked_at, cost_microcents)
      VALUES (${id}, ${thread.id}, ${now}, ${String(RESERVED)})
    `;
    const reason = asksForPerson(text) ?? (limited ? 'limit' : null);
    if (reason) await endQuestion(tx, id, { reason, now });
    const talk = await talkOf(tx, sealing, thread.id);
    return reason ? { status: 'ended', talk } : { status: 'ask', questionId: id, talk };
  }) as Promise<AskedAssistant>;
}

/** What came of a question: an answer, or why a person has to, with what the form then knows. */
export type AssistantEnd =
  | { answer: string; sections: readonly string[]; flow: AssistantFlow | null }
  | { reason: HandOverReason; topic?: SupportTopic | null; orderId?: string | null };

/** Records how a question ended; false when it had ended already, or its account was closed. */
async function endQuestion(
  tx: postgres.TransactionSql,
  questionId: string,
  end: {
    reason?: HandOverReason;
    answer?: { id: string; sections: readonly string[]; flow: AssistantFlow | null };
    requests?: number;
    cost?: bigint;
    now: Date;
  },
): Promise<boolean> {
  const { reason = null, answer, requests = 0, cost = 0n, now } = end;
  const ended = await tx`
    UPDATE assistant_questions
    SET outcome = ${reason ? 'handed_over' : 'answered'}, reason = ${reason},
        answer_id = ${answer?.id ?? null}, sections = ${[...(answer?.sections ?? [])]}::text[],
        flow = ${answer?.flow ?? null}, requests = ${requests}, cost_microcents = ${String(cost)},
        ended_at = ${now}
    WHERE message_id = ${questionId} AND outcome IS NULL
  `;
  return ended.count > 0;
}

/**
 * Writes down what the model answered, or why a person has to, with what it cost; and says how the
 * conversation stands. An answer that comes after its question was given up changes nothing.
 */
export async function endAssistantQuestion(
  sql: postgres.Sql,
  sealing: Keyring,
  questionId: string,
  end: AssistantEnd & { requests: number; cost: bigint; now: Date },
): Promise<AssistantTalk | null> {
  const { requests, cost, now } = end;
  return sql.begin(async (tx) => {
    const [question] = await tx<{ threadId: string; open: boolean }[]>`
      SELECT thread_id AS "threadId", outcome IS NULL AS open FROM assistant_questions
      WHERE message_id = ${questionId} FOR UPDATE
    `;
    if (!question) return null;
    const { threadId } = question;
    if (question.open && 'reason' in end) {
      await endQuestion(tx, questionId, { reason: end.reason, requests, cost, now });
      const { topic = null, orderId = null } = end;
      await tx`
        UPDATE support_threads t
        SET topic = coalesce(${topic}, topic), order_id = coalesce(o.id, t.order_id),
            entitlement_id = CASE WHEN o.id IS NULL THEN t.entitlement_id ELSE e.id END
        FROM (SELECT 1) one
        LEFT JOIN orders o ON o.id = ${orderId}::uuid
        LEFT JOIN entitlements e ON e.order_id = o.id
        WHERE t.id = ${threadId} AND (o.id IS NULL OR o.buyer_user_id = t.buyer_user_id)
      `;
    } else if (question.open && 'answer' in end) {
      const id = await writeSupportMessage(tx, sealing, {
        ...{ threadId, author: 'assistant', now },
        words: { subject: null, text: end.answer, attachments: 0 },
      });
      if (!id) throw new Error('the answer was not written');
      const { sections, flow } = end;
      const answer = { id, sections, flow };
      await endQuestion(tx, questionId, { answer, requests, cost, now });
      await tx`
        UPDATE support_threads SET updated_at = ${now}, answered_by = 'assistant'
        WHERE id = ${threadId}
      `;
    }
    return talkOf(tx, sealing, threadId);
  }) as Promise<AssistantTalk | null>;
}

/** Somebody's conversation with the assistant; null for one that is not theirs. */
export async function assistantTalk(
  sql: Sql,
  sealing: Keyring,
  { userId, threadId }: { userId: string; threadId: string },
): Promise<AssistantTalk | null> {
  const thread = await getSupportThread(sql, threadId);
  if (thread?.userId !== userId || thread.began !== 'assistant') return null;
  return talkOf(sql, sealing, threadId);
}

async function talkOf(sql: Sql, sealing: Keyring, threadId: string): Promise<AssistantTalk> {
  const rows = await sql<
    (SealedSupportMessage & {
      answerId: string | null;
      answerBody: Buffer | null;
      answerKey: number | null;
      outcome: 'answered' | 'handed_over' | null;
      reason: HandOverReason | null;
      sections: string[];
      flow: AssistantFlow | null;
    })[]
  >`
    SELECT m.id, m.body_encrypted, m.body_key_version, a.id AS "answerId",
           a.body_encrypted AS "answerBody", a.body_key_version AS "answerKey",
           q.outcome, q.reason, q.sections, q.flow
    FROM assistant_questions q JOIN support_messages m ON m.id = q.message_id
    LEFT JOIN support_messages a ON a.id = q.answer_id
    WHERE q.thread_id = ${threadId} ORDER BY q.asked_at, q.message_id
  `;
  const [thread] = await sql<{ topic: SupportTopic; about: string | null }[]>`
    SELECT topic, coalesce(order_id, entitlement_id) AS about FROM support_threads
    WHERE id = ${threadId}
  `;
  const text = (sealed: SealedSupportMessage) => openSupportWords(sealing, sealed)?.text ?? null;
  return {
    threadId,
    topic: thread && thread.topic !== 'other' ? thread.topic : null,
    about: thread?.about ?? null,
    turns: rows.map((row): AssistantTurn => {
      const { outcome, reason, sections, flow, answerId, answerBody, answerKey } = row;
      const question = text(row);
      if (outcome === null) return { question, state: 'waiting' };
      if (reason) return { question, state: 'handed_over', reason };
      const answer =
        answerId && answerBody && answerKey
          ? text({ id: answerId, body_encrypted: answerBody, body_key_version: answerKey })
          : null;
      return { question, state: 'answered', answer, sections, flow };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// What it may look up, of the person who asks and nobody else
// ---------------------------------------------------------------------------------------------

/** An order as the assistant is told about it: never its ID, its price or anything about the buyer. */
export interface AssistantOrder {
  id: string;
  game: string;
  at: Date;
  /** What became of it, in words. */
  state: string;
  /** Money of it went back to them, or is on its way. */
  refunded: boolean;
}

/** What became of an order, as the assistant is told. */
export const ASSISTANT_ORDER = {
  created: 'not paid yet: the checkout is open',
  paid: 'paid',
  partially_refunded: 'paid, and a part of it was refunded',
  refunded: 'refunded in full',
  disputed: 'paid, and in dispute with the bank: the game is on hold until the bank decides',
  dispute_lost: 'the bank gave the money back, so the game left the library',
  expired: 'not paid: the checkout ended, and nothing was charged',
  failed: 'not paid: the payment failed, and nothing was charged',
} as const;
/** What became of a refund that is not over yet. */
export const ASSISTANT_REFUND_STATES = {
  requested: 'a refund was asked for, and is not decided yet',
  pending: 'a refund was approved, and is on its way to the bank',
  failed: 'a refund was tried, and the bank did not accept it',
} as const;

/** The states in which money of an order has gone back. */
const REFUNDED: ReadonlySet<string> = new Set(['partially_refunded', 'refunded', 'dispute_lost']);

/** Orders it is told about, the newest. */
const ORDERS_TOLD = 10;

/** What somebody bought, or tried to within the last day, the newest first. */
export async function assistantOrders(
  sql: Sql,
  userId: string,
  now: Date,
): Promise<AssistantOrder[]> {
  const rows = await sql<
    {
      id: string;
      game: string;
      at: Date;
      status: keyof typeof ASSISTANT_ORDER;
      refund: string | null;
    }[]
  >`
    SELECT o.id, g.title AS game, coalesce(o.paid_at, o.created_at) AS at, o.status,
           (SELECT r.status FROM refunds r WHERE r.order_id = o.id
            ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS refund
    FROM orders o JOIN games g ON g.id = o.game_id
    WHERE o.buyer_user_id = ${userId}
      AND (o.paid_at IS NOT NULL OR o.created_at > ${new Date(now.getTime() - DAY_MS)})
    ORDER BY coalesce(o.paid_at, o.created_at) DESC, o.id DESC LIMIT ${ORDERS_TOLD}
  `;
  return rows.map(({ status, refund, ...order }) => {
    const waits = status === 'paid' && refund && refund in ASSISTANT_REFUND_STATES;
    const also = waits
      ? `, and ${ASSISTANT_REFUND_STATES[refund as keyof typeof ASSISTANT_REFUND_STATES]}`
      : '';
    const refunded = REFUNDED.has(status) || Boolean(also && refund === 'pending');
    return { ...order, state: `${ASSISTANT_ORDER[status]}${also}`, refunded };
  });
}

/** A game somebody has, as the assistant is told about it. */
export interface AssistantGame {
  game: string;
  kind: 'purchase' | 'creator' | 'playtest' | 'review';
  /** On hold, for example while a payment is in dispute. */
  onHold: boolean;
  /** How many devices it is active on. */
  devices: number;
}

/** The games that somebody has now. */
export const assistantGames = (sql: Sql, userId: string): Promise<AssistantGame[]> => sql<
  AssistantGame[]
>`
  SELECT g.title AS game, e.kind, e.status = 'suspended' AS "onHold",
         (SELECT count(*)::int FROM devices d WHERE d.entitlement_id = e.id) AS devices
  FROM entitlements e JOIN games g ON g.id = e.game_id
  WHERE e.user_id = ${userId} AND e.status <> 'revoked'
  ORDER BY e.created_at DESC, e.id DESC LIMIT 20
`;

/** What the assistant is told of the refund rules, by what they say of an order. */
export const ASSISTANT_REFUND = {
  refund: 'Within the limits now. They still have to ask for the refund themselves.',
  sync: 'Not clear yet, because a computer with the game has not been online. They ask for the refund, open the game online there once, and ask again; if they cannot, a person looks at it.',
  review: 'A person looks at it once they ask for the refund.',
  too_late:
    'Past the limits: too long ago. They can still ask with "The game doesn\'t work" or "Legal rights", and a person decides.',
  played_too_long:
    'Past the limits: played for too long. They can still ask with "The game doesn\'t work" or "Legal rights", and a person decides.',
  none: 'This order is not paid, or it was refunded or is in dispute already.',
} as const;

/** What the refund rules say about an order, in words that give away nothing else. */
export async function assistantRefund(
  sql: Sql,
  orderId: string,
  { timeZone, now }: { timeZone: string | null; now: Date },
): Promise<{ refundable: boolean; said: string }> {
  const order = isUuid(orderId) ? await refundOrder(sql, orderId, { timeZone, now }) : null;
  if (!order) return { refundable: false, said: ASSISTANT_REFUND.none };
  const rule = refundEligibility(order, now);
  const says = rule.answer === 'decline' ? rule.reason : rule.answer;
  return { refundable: rule.answer === 'refund', said: ASSISTANT_REFUND[says] };
}
