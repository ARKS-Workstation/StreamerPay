import { disputeAnswer, disputeEvidence, stageOf, type DisputeEvidence } from '@sp/domain';
import type { DisputeAnswer, DisputeStage } from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { disputedOrder } from './dispute-records';
import type { PaymentDeps } from './payments';
import { followPayment } from './settlement';

/**
 * Answers the banks (plan 6.7, P36 part 2): with the evidence when somebody activated or played the
 * game, or has their money back from us, and otherwise by letting the buyer keep the money. No founder
 * is asked. What we say is written down first and sent after that, so that whoever sends it again,
 * after a crash or beside another worker, sends the same, and Stripe takes it once.
 */

/** What is asked of Stripe here, besides how a payment stands. */
export interface DisputeDesk {
  /** Sends the evidence to the bank. Null once Stripe has it, or its word for why it does not take it. */
  answerDispute(answer: {
    disputeId: string;
    stage: DisputeStage;
    evidence: DisputeEvidence;
  }): Promise<string | null>;
  /** Lets the buyer keep the money, for good. The same answers. */
  acceptDispute(disputeId: string): Promise<string | null>;
}

export type DisputeDeps = Omit<PaymentDeps, 'stripe'> & {
  stripe: PaymentDeps['stripe'] & DisputeDesk;
};

const ACTOR = 'system:dispute-answers';

interface Waiting {
  id: string;
  stripeId: string;
  paymentIntentId: string;
}

/** Disputes whose banks wait for our answer, as far as we know: it can still be given. */
const waitingDisputes = (sql: postgres.Sql, now: Date) => sql<Waiting[]>`
  SELECT d.id, d.stripe_dispute_id AS "stripeId",
    coalesce(d.second_payment_id, o.stripe_payment_intent_id) AS "paymentIntentId"
  FROM disputes d JOIN orders o ON o.id = d.order_id
  WHERE d.status IN ('needs_response', 'warning_needs_response')
    AND (d.answer_by IS NULL OR d.answer_by > ${now})
  ORDER BY d.answer_by NULLS LAST, d.id
`;

/** An answer as it is written down. */
interface Written extends DisputeAnswer {
  stage: DisputeStage;
  evidence: DisputeEvidence | null;
  sentAt: Date | null;
  refusal: string | null;
}

/**
 * What we answer about a dispute as it stands now: what is written down for this time that the bank
 * waits, or else what the records say, which it then writes down. In the caller's transaction, and
 * null when there is nothing to answer.
 */
export async function writtenAnswer(
  tx: postgres.TransactionSql,
  disputeId: string,
  now: Date,
): Promise<Written | null> {
  // Whatever happens to the order meanwhile, such as a refund, waits until this is written down.
  await tx`
    SELECT FROM orders WHERE id = (SELECT order_id FROM disputes WHERE id = ${disputeId})
    FOR NO KEY UPDATE
  `;
  const [dispute] = await tx<{ status: string; stripeId: string }[]>`
    SELECT status, stripe_dispute_id AS "stripeId" FROM disputes WHERE id = ${disputeId}
  `;
  const stage = stageOf(dispute?.status ?? '');
  if (!dispute || !stage) return null;
  const [before] = await tx<Written[]>`
    SELECT stage, answer, why, evidence, sent_at AS "sentAt", refusal FROM dispute_answers
    WHERE dispute_id = ${disputeId} AND stage = ${stage}
  `;
  if (before) return { ...before };
  const order = await disputedOrder(tx, disputeId);
  const decided = order && disputeAnswer(order.payment);
  if (!decided) return null;
  const evidence = decided.answer === 'evidence' ? disputeEvidence(order.records) : null;
  await tx`
    INSERT INTO dispute_answers (dispute_id, stage, answer, why, evidence, decided_at)
    VALUES (${disputeId}, ${stage}, ${decided.answer}, ${decided.why},
            ${evidence && tx.json(evidence as unknown as postgres.JSONValue)}, ${now})
  `;
  const after = { stage, ...decided };
  await writeAudit(
    tx,
    { actor: ACTOR, action: 'dispute.answer', entity: `dispute:${disputeId}`, after },
    now,
  );
  return { stage, ...decided, evidence, sentAt: null, refusal: null };
}

export interface AnsweredDisputes {
  /** Answered with evidence. */
  evidence: number;
  /** Accepted. */
  accepted: number;
  /** Not taken by Stripe, which says why: a founder answers there. */
  refused: number;
  failed: { disputeId: string; error: unknown }[];
}

/** Answers every bank that waits. It can be run at any time, also by two at once. */
export async function answerDisputes(
  deps: DisputeDeps,
  requestId: string,
): Promise<AnsweredDisputes> {
  const { sql, clock = () => new Date() } = deps;
  const run: AnsweredDisputes = { evidence: 0, accepted: 0, refused: 0, failed: [] };
  for (const waiting of await waitingDisputes(sql, clock())) {
    try {
      const done = await answerOne(deps, waiting, requestId);
      if (done) run[done] += 1;
    } catch (error) {
      run.failed.push({ disputeId: waiting.id, error });
    }
  }
  return run;
}

async function answerOne(
  deps: DisputeDeps,
  { id, stripeId, paymentIntentId }: Waiting,
  requestId: string,
): Promise<'evidence' | 'accepted' | 'refused' | null> {
  const { sql, stripe, clock = () => new Date() } = deps;
  // How it stands now: somebody may have answered at Stripe, or the buyer has thought better of it.
  await followPayment(deps, { paymentIntentId }, requestId);
  const written = await sql.begin((tx) => writtenAnswer(tx, id, clock()));
  if (!written) {
    // Nobody waits any more. If something of ours was on its way, it arrived, and we died too soon.
    await sql.begin((tx) => markSent(tx, id, null, clock()));
    return null;
  }
  if (written.sentAt || written.refusal) return null;
  const { stage, evidence } = written;
  const refusal = evidence
    ? await stripe.answerDispute({ disputeId: stripeId, stage, evidence })
    : await stripe.acceptDispute(stripeId);
  await sql.begin((tx) => markSent(tx, id, refusal, clock()));
  // What that made of it: with the bank now, or lost.
  await followPayment(deps, { paymentIntentId }, requestId);
  return refusal !== null ? 'refused' : evidence ? 'evidence' : 'accepted';
}

/** Writes down that Stripe has our answer, or why it did not take it. */
async function markSent(
  tx: postgres.TransactionSql,
  disputeId: string,
  refusal: string | null,
  now: Date,
): Promise<void> {
  const sent = await tx<{ answer: DisputeAnswer['answer'] }[]>`
    UPDATE dispute_answers
    SET sent_at = ${refusal === null ? now : null}::timestamptz, refusal = ${refusal}
    WHERE dispute_id = ${disputeId} AND sent_at IS NULL AND refusal IS NULL
    RETURNING answer
  `;
  if (refusal === null && sent.some(({ answer }) => answer === 'evidence')) {
    await tx`UPDATE disputes SET evidence_submitted_at = ${now} WHERE id = ${disputeId}`;
  }
}

/**
 * The payments with a dispute that is not over: it is not decided yet, or we won it and the bank still
 * has the money, which comes back some time after its word.
 */
export async function openDisputes(sql: postgres.Sql): Promise<{ paymentIntentId: string }[]> {
  return sql<{ paymentIntentId: string }[]>`
    SELECT DISTINCT coalesce(d.second_payment_id, o.stripe_payment_intent_id) AS "paymentIntentId"
    FROM disputes d JOIN orders o ON o.id = d.order_id
    WHERE d.status NOT IN ('won', 'lost', 'prevented', 'warning_closed')
      OR (d.status = 'won' AND d.taken_cents > 0)
  `;
}

/** After so many hours an answer that has not gone does not go by itself. */
export const LATE_AFTER_HOURS = 24;

/**
 * How many disputes a founder has to answer at Stripe, and until when the first of them: Stripe did not
 * take our answer, the bank asks a second time (an appeal), or nothing went for a day. Null for none.
 */
export async function unansweredDisputes(
  sql: postgres.Sql,
  now: Date,
): Promise<{ disputes: number; answerBy: Date | null } | null> {
  const [found] = await sql<{ disputes: number; answerBy: Date | null }[]>`
    SELECT count(*)::int AS disputes, min(d.answer_by) AS "answerBy"
    FROM disputes d
    LEFT JOIN dispute_answers a ON a.dispute_id = d.id
      AND a.stage = CASE d.status WHEN 'needs_response' THEN 'dispute' ELSE 'inquiry' END
    WHERE (
        d.status = 'appeal_needs_response'
        OR (d.status IN ('needs_response', 'warning_needs_response') AND (
          a.refusal IS NOT NULL
          OR d.updated_at < ${now}::timestamptz - make_interval(hours => ${LATE_AFTER_HOURS})
        ))
      )
      -- Of some disputes the bank takes no answer at all: Stripe then names a day long gone.
      AND (d.answer_by IS NULL OR d.answer_by > d.created_at)
  `;
  return found && found.disputes > 0 ? { ...found } : null;
}
