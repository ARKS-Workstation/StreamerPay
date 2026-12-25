import { isUuid, type DisputeAnswer, type DisputeEvidence, type DisputeStage } from '@sp/domain';
import type postgres from 'postgres';

/**
 * The disputes as the founders see them in the console (plan 6.7, 14.2): how each stands, what we
 * answered and what it cost. There is nothing to decide about one; the worker answers by itself.
 */

/** Disputes that are not decided, and those that are. */
export const DISPUTE_VIEWS = ['open', 'decided'] as const;
export type DisputeView = (typeof DISPUTE_VIEWS)[number];

/** What we answered a bank at one point. */
export interface GivenAnswer extends DisputeAnswer {
  stage: DisputeStage;
  decidedAt: Date;
  /** Null while it is on its way, and for one that Stripe did not take (`refusal`). */
  sentAt: Date | null;
  refusal: string | null;
}

export interface ListedDispute {
  id: string;
  game: string;
  /** What the buyer disputes. */
  amountCents: bigint;
  /** Stripe's words: how it stands, and why the buyer disputes it. */
  status: string;
  reason: string | null;
  outcome: 'won' | 'lost' | null;
  openedAt: Date;
  /** Until when the bank takes an answer; a day before `openedAt` if it takes none. */
  answerBy: Date | null;
  /** Since when it stands as it does. */
  changedAt: Date;
  /** Our latest answer. */
  answer: GivenAnswer | null;
  /** All that Stripe took for it, what of that was for our answer, and what it gave back. */
  feeCents: bigint;
  counterFeeCents: bigint;
  feeReturnedCents: bigint;
}

export interface DisputeDetail extends ListedDispute {
  stripeDisputeId: string;
  orderId: string;
  /** It is about another payment than the one that the order's sale is of. */
  second: boolean;
  paidAt: Date;
  totalCents: bigint;
  /** What the bank has of it now. */
  takenCents: bigint;
  /** Everything we answered, the latest first, with the evidence as the bank reads it. */
  answers: (GivenAnswer & { evidence: DisputeEvidence | null })[];
}

type Sql = postgres.Sql | postgres.TransactionSql;
type Amount = 'amountCents' | 'feeCents' | 'counterFeeCents' | 'feeReturnedCents';
/** As the driver gives it: cents as text. */
type Row = Omit<ListedDispute, 'answer' | Amount> & Record<Amount, string>;

const DECIDED = ['won', 'lost', 'prevented', 'warning_closed'];

const listed = (sql: Sql) => sql`
  d.id, g.title AS game, d.amount_cents AS "amountCents", d.status, d.reason, d.outcome,
  d.created_at AS "openedAt", d.answer_by AS "answerBy", d.updated_at AS "changedAt",
  coalesce(d.fee_cents, 0) AS "feeCents",
  d.counter_fee_cents AS "counterFeeCents", d.fee_returned_cents AS "feeReturnedCents"
`;

const answersOf = (sql: Sql, disputeIds: readonly string[]) => sql<
  (GivenAnswer & { disputeId: string; evidence: DisputeEvidence | null })[]
>`
  SELECT dispute_id AS "disputeId", stage, answer, why, evidence, decided_at AS "decidedAt",
    sent_at AS "sentAt", refusal
  FROM dispute_answers WHERE dispute_id = ANY (${[...disputeIds]}::uuid[])
  ORDER BY decided_at DESC, stage
`;

const inCents = (row: Record<Amount, string>): Record<Amount, bigint> => ({
  amountCents: BigInt(row.amountCents),
  feeCents: BigInt(row.feeCents),
  counterFeeCents: BigInt(row.counterFeeCents),
  feeReturnedCents: BigInt(row.feeReturnedCents),
});

/**
 * The open ones, whose answer is due first; or the decided ones, the latest first, before the one with
 * the ID `before`.
 */
export async function listDisputes(
  sql: postgres.Sql,
  { view, before = null, limit }: { view: DisputeView; before?: string | null; limit: number },
): Promise<ListedDispute[]> {
  const older =
    before !== null && isUuid(before)
      ? sql`AND (d.updated_at, d.id) < (SELECT updated_at, id FROM disputes WHERE id = ${before})`
      : sql``;
  const rows =
    view === 'open'
      ? await sql<Row[]>`
          SELECT ${listed(sql)}
          FROM disputes d JOIN orders o ON o.id = d.order_id JOIN games g ON g.id = o.game_id
          WHERE d.status <> ALL (${DECIDED})
          ORDER BY d.status NOT LIKE '%needs_response', d.answer_by NULLS LAST, d.id LIMIT ${limit}
        `
      : await sql<Row[]>`
          SELECT ${listed(sql)}
          FROM disputes d JOIN orders o ON o.id = d.order_id JOIN games g ON g.id = o.game_id
          WHERE d.status = ANY (${DECIDED}) ${older}
          ORDER BY d.updated_at DESC, d.id DESC LIMIT ${limit}
        `;
  const answers = await answersOf(
    sql,
    rows.map(({ id }) => id),
  );
  return rows.map((row) => {
    const latest = answers.find(({ disputeId }) => disputeId === row.id);
    return { ...row, ...inCents(row), answer: latest ? given(latest) : null };
  });
}

const given = ({ stage, answer, why, decidedAt, sentAt, refusal }: GivenAnswer): GivenAnswer => ({
  ...{ stage, answer, why, decidedAt, sentAt, refusal },
});

/** How many there are of each. */
export async function countDisputes(sql: postgres.Sql): Promise<Record<DisputeView, number>> {
  const [count] = await sql<{ open: number; decided: number }[]>`
    SELECT count(*) FILTER (WHERE status <> ALL (${DECIDED}))::int AS open,
      count(*) FILTER (WHERE status = ANY (${DECIDED}))::int AS decided
    FROM disputes
  `;
  return { open: count?.open ?? 0, decided: count?.decided ?? 0 };
}

export async function getDispute(sql: postgres.Sql, id: string): Promise<DisputeDetail | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<
    (Row & {
      stripeDisputeId: string;
      orderId: string;
      second: boolean;
      paidAt: Date;
      totalCents: string;
      takenCents: string;
    })[]
  >`
    SELECT ${listed(sql)}, d.stripe_dispute_id AS "stripeDisputeId", d.order_id AS "orderId",
      d.second_payment_id IS NOT NULL AS second, coalesce(p.paid_at, o.paid_at) AS "paidAt",
      coalesce(p.total_cents, o.total_cents) AS "totalCents", d.taken_cents AS "takenCents"
    FROM disputes d JOIN orders o ON o.id = d.order_id JOIN games g ON g.id = o.game_id
    LEFT JOIN second_payments p ON p.payment_intent_id = d.second_payment_id
    WHERE d.id = ${id}
  `;
  if (!row) return null;
  const answers = (await answersOf(sql, [id])).map((one) => ({
    ...given(one),
    evidence: one.evidence,
  }));
  return {
    ...row,
    ...inCents(row),
    totalCents: BigInt(row.totalCents),
    takenCents: BigInt(row.takenCents),
    answer: answers[0] ? given(answers[0]) : null,
    answers,
  };
}
