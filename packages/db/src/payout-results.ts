import { NO_PAYOUT_COUNTRIES } from '@sp/config';
import { nextPayoutDay, type NoticeText, type PayoutStatus } from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { insertEntryGroup } from './ledger';
import { queueMessage, type TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { askForExport, lockBatch, sameMoment, standingHolds } from './payout-batches';
import type { FindPayoutProvider } from './payout-export';

/**
 * What became of each transfer of a batch (plan 7.2 step 5, 7.3; Creator Terms 15.1 (d) and 17). A
 * founder says so for our own bank, and a payout company would by itself (`takeProviderStatuses`):
 * both end up in `paid` and `failed` below, so nothing after them knows who paid.
 */

/** The template of "Paid $X". */
export const PAYOUT_PAID_TEMPLATE_ID = 'payout.paid';

export interface PayoutResultContext {
  queue: TransactionalQueue;
  /** Who says it: `founder:<user id>`, or `system:<provider>`. */
  actor: string;
  requestId: string;
  now: Date;
}

/** Why a payout failed, and what follows from it. */
export interface PayoutFailure {
  /** The bank refused the transfer or sent it back, or we did not send it. */
  failure: 'returned' | 'not_sent';
  /** In the bank's words, or ours. The streamer reads them. */
  reason: string;
  /** Whether they have to enter their bank details again first. After `returned`, always. */
  newDetails: boolean;
  /** What our bank charged us for it, which is ours to pay (P9; Creator Terms 17.2). */
  feeCents: bigint;
}

/** What the streamer is told of a payout that failed. */
export type PayoutFailedNotice = (
  payout: {
    /** The month of its batch: '2027-02-01'. */
    period: string;
    failure: PayoutFailure['failure'];
    reason: string;
    /** When the next batch is prepared, which can pay it. */
    next: Date;
  } & WaitsFor,
) => NoticeText;

/** What the money of a payout that failed waits for, besides the next batch. */
export interface WaitsFor {
  /**
   * `needed` from them first, or `newer` ones are there already, which the money goes to. `blocked`
   * while the law forbids us to send money to the country in the newest ones.
   */
  details: 'needed' | 'newer' | 'blocked' | null;
  /** A hold on all of their payouts, or on some of the sales in this one. */
  held: 'all' | 'some' | null;
  /** A closed account has no dashboard to enter anything in (Creator Terms 30.5 (d)). */
  closed: boolean;
}

interface PayoutRow {
  id: string;
  creatorId: string;
  profileId: string;
  status: 'included' | 'exported' | 'paid' | 'failed';
  leftAt: Date | null;
  cents: string;
}

/** The payouts of a batch, in the order in which their streamers' rows are taken. */
const payoutRows = (tx: postgres.TransactionSql, batchId: string, payoutId: string | null) =>
  tx<PayoutRow[]>`
    SELECT id, creator_id AS "creatorId", payout_profile_id AS "profileId", status,
      left_at AS "leftAt", amount_cents::text AS cents
    FROM payouts WHERE batch_id = ${batchId} AND id = coalesce(${payoutId}::uuid, id)
    ORDER BY creator_id FOR UPDATE
  `;

/** The money left our account: its lines are Paid, and the streamer hears so by email. */
async function paid(
  tx: postgres.TransactionSql,
  { queue, requestId, now }: PayoutResultContext,
  payout: PayoutRow,
  reference: string,
): Promise<void> {
  const { id, creatorId } = payout;
  await tx`
    UPDATE payouts SET status = 'paid', paid_at = ${now}, bank_reference = ${reference} WHERE id = ${id}
  `;
  await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    VALUES (${creatorId}, 'creator.first_payout_paid', ${now}, 'mark_paid')
    ON CONFLICT DO NOTHING
  `;
  const [payee] = await tx<{ email: string | null }[]>`
    SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${creatorId}
  `;
  if (!payee?.email) return;
  await queueMessage(tx, queue, {
    kind: 'payout_notice',
    recipient: payee.email,
    creatorId,
    payoutId: id,
    templateId: PAYOUT_PAID_TEMPLATE_ID,
    idempotencyKey: `payout_paid:${id}`,
    requestId,
    now,
  });
}

/** It did not arrive: its lines are Cleared again, and the streamer hears why, and what to do. */
async function failed(
  tx: postgres.TransactionSql,
  { queue, requestId, now }: PayoutResultContext,
  payout: PayoutRow & { period: string },
  { failure, reason, newDetails, feeCents }: PayoutFailure,
  notice: PayoutFailedNotice,
): Promise<void> {
  const { id, creatorId, profileId, period } = payout;
  const asksForDetails = newDetails || failure === 'returned';
  await tx`
    UPDATE payouts SET status = 'failed', failure = ${failure}, failed_at = ${now},
      failure_reason = ${reason}
    WHERE id = ${id}
  `;
  await tx`UPDATE payout_items SET released_at = ${now} WHERE payout_id = ${id}`;
  if (asksForDetails) {
    await tx`
      UPDATE payout_profiles SET needs_update_at = ${now}
      WHERE id = ${profileId} AND needs_update_at IS NULL
    `;
  }
  if (feeCents > 0n) {
    await insertEntryGroup(tx, {
      key: `payout_return:${id}`,
      kind: 'cost',
      lines: [
        {
          accountType: 'company_cost',
          line: 'bank_return_fee',
          amountCents: -feeCents,
          availableAt: now,
        },
      ],
    });
  }
  const [last] = await tx<{ period: string }[]>`
    SELECT max(period)::text AS period FROM payout_batches
  `;
  const next = nextPayoutDay(now, last?.period);
  await tellCreator(tx, queue, {
    creatorId,
    notice: notice({ period, failure, reason, next, ...(await waitsFor(tx, payout)) }),
    key: `payout_failed:${id}`,
    requestId,
    now,
  });
}

/** What a payout that just failed waits for, by how its streamer stands now and not by what was typed. */
async function waitsFor(
  tx: postgres.TransactionSql,
  { id, creatorId, profileId }: PayoutRow,
): Promise<WaitsFor> {
  const [now] = await tx<
    {
      closed: boolean;
      newest: string;
      country: string;
      refused: boolean;
      held: WaitsFor['held'];
    }[]
  >`
    SELECT c.status = 'closed' AS closed, newest.id AS newest, newest.country,
      newest.needs_update_at IS NOT NULL AS refused,
      (SELECT CASE WHEN bool_or(hold.whole) THEN 'all' WHEN count(*) > 0 THEN 'some' END
       FROM payouts p, LATERAL (${standingHolds(tx)}) AS hold WHERE p.id = ${id}) AS held
    FROM creators c, LATERAL (
      SELECT d.id, d.country, d.needs_update_at FROM payout_profiles d WHERE d.creator_id = c.id
      ORDER BY d.version DESC LIMIT 1
    ) AS newest
    WHERE c.id = ${creatorId}
  `;
  if (!now) throw new Error('a payout without a payee');
  const { closed, held, newest, country, refused } = now;
  const details = (): WaitsFor['details'] => {
    if (NO_PAYOUT_COUNTRIES.has(country)) return 'blocked';
    if (refused) return 'needed';
    return newest === profileId ? null : 'newer';
  };
  return { closed, held, details: details() };
}

/**
 * After any mark. A bank file that still waits has somebody in it who is not to be paid by it any more
 * (`fileToTake`), so it goes. A batch is `closed` once every payout in it is paid or failed. And once it
 * is `at_the_bank` for sure, nobody waits for another file of it, which would pay twice.
 */
async function settleBatch(
  tx: postgres.TransactionSql,
  batchId: string,
  now: Date,
): Promise<'open' | 'at_the_bank' | 'closed'> {
  await tx`DELETE FROM payout_files WHERE batch_id = ${batchId}`;
  const { count } = await tx`
    UPDATE payout_batches
    SET status = 'closed', closed_at = ${now}, export_asked_at = NULL, export_error = NULL
    WHERE id = ${batchId} AND status IN ('approved', 'exported') AND NOT EXISTS (
      SELECT FROM payouts WHERE batch_id = ${batchId} AND status IN ('included', 'exported')
    )
  `;
  if (count > 0) return 'closed';
  const there = await tx`
    UPDATE payout_batches SET export_asked_at = NULL, export_error = NULL
    WHERE id = ${batchId} AND status = 'exported' AND payouts_at_the_bank(id)
  `;
  return there.count > 0 ? 'at_the_bank' : 'open';
}

/**
 * A founder marks the transfers of a batch as made, under the bank's reference (7.2 step 5): all that
 * are still open, or one. `seen` is what they read and confirmed. When that is not what is open by
 * now, because somebody else marked one meanwhile, nothing is marked. Nor is it before anybody has taken
 * the batch's file along (`not_left`): the bank cannot have made a transfer that it never heard of, and
 * the mark would throw the file away that still waits.
 */
export async function markPayoutsPaid(
  sql: postgres.Sql,
  context: PayoutResultContext,
  input: {
    batchId: string;
    payoutId: string | null;
    reference: string;
    seen: { transfers: number; cents: bigint };
  },
): Promise<'marked' | 'changed' | 'not_left'> {
  const { batchId, payoutId, reference, seen } = input;
  const { actor, now } = context;
  return sql.begin(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (batch?.status === 'draft' || batch?.status === 'approved') return 'not_left';
    const open = (await payoutRows(tx, batchId, payoutId)).filter((p) => p.status === 'exported');
    const cents = open.reduce((sum, payout) => sum + BigInt(payout.cents), 0n);
    if (open.length === 0 || open.length !== seen.transfers || cents !== seen.cents)
      return 'changed';
    if (open.some(({ leftAt }) => leftAt === null)) return 'not_left';
    for (const payout of open) await paid(tx, context, payout, reference);
    const closed = (await settleBatch(tx, batchId, now)) === 'closed';
    await writeAudit(
      tx,
      {
        actor,
        action: payoutId ? 'payout.paid' : 'payout_batch.paid',
        entity: payoutId ? `payout:${payoutId}` : `payout_batch:${batchId}`,
        before: null,
        after: { reference, transfers: open.length, cents: cents.toString(), closed },
      },
      now,
    );
    return 'marked';
  });
}

/** A payout as a founder saw it when they decided about it. */
export interface SeenPayout {
  status: 'included' | 'exported' | 'paid';
  /** When its transfer had last left in a bank file, as far as they know. */
  leftAt: Date | null;
}

/**
 * A founder marks a payout as failed (7.3): its bank refused it or sent it back, or it was not sent. One
 * whose transfer never left is taken out of its batch with this, before the bank ever hears of it, and
 * the others go on without it: their file is made anew by itself.
 *
 * One that is marked paid can turn out not to have been sent, when it was marked by mistake. `seen` is
 * what the founder decided by. When another founder took the file along meanwhile, the transfer may be
 * on its way, and what is marked 'not sent' is paid again by the next batch: so nothing is marked.
 */
export async function markPayoutFailed(
  sql: postgres.Sql,
  context: PayoutResultContext,
  input: PayoutFailure & { payoutId: string; seen: SeenPayout; notice: PayoutFailedNotice },
): Promise<'marked' | 'changed' | 'not_left'> {
  const { payoutId, notice, seen, ...failure } = input;
  const { actor, queue, requestId, now } = context;
  return sql.begin(async (tx) => {
    const [of] = await tx<{ batchId: string; period: string }[]>`
      SELECT p.batch_id AS "batchId", b.period::text
      FROM payouts p JOIN payout_batches b ON b.id = p.batch_id WHERE p.id = ${payoutId}
    `;
    const batch = of && (await lockBatch(tx, of.batchId));
    if (!of || !batch || batch.status === 'draft') return 'changed';
    const { batchId } = of;
    const [payout] = await payoutRows(tx, batchId, payoutId);
    if (payout?.status !== seen.status || !sameMoment(payout.leftAt, seen.leftAt)) return 'changed';
    // One that never went to the bank cannot come back from it.
    if (failure.failure === 'returned' && !payout.leftAt) return 'not_left';
    await failed(tx, context, { ...payout, period: of.period }, failure, notice);
    const state = await settleBatch(tx, batchId, now);
    // Whoever waits for the file still does, and one that nobody took along yet had this payout in it.
    const waited = batch.exportAskedAt !== null || batch.fileTakenAt === null;
    if (state === 'open' && waited) await askForExport(tx, queue, { batchId, requestId, now });
    await writeAudit(
      tx,
      {
        actor,
        action: 'payout.failed',
        entity: `payout:${payoutId}`,
        before: { status: payout.status, leftAt: payout.leftAt?.toISOString() ?? null },
        after: { ...failure, feeCents: failure.feeCents.toString(), closed: state === 'closed' },
      },
      now,
    );
    return 'marked';
  });
}

/**
 * Takes over what whoever pays an exported batch says of its transfers (7.5). For our own bank that is
 * what the founders have marked, so there is nothing new. True if there was.
 */
export async function takeProviderStatuses(
  sql: postgres.Sql,
  find: FindPayoutProvider,
  context: Omit<PayoutResultContext, 'actor'>,
  { batchId, notice }: { batchId: string; notice: PayoutFailedNotice },
): Promise<boolean> {
  const [batch] = await sql<
    { period: string; provider: string; reference: string; fileFormat: string | null }[]
  >`
    SELECT period::text, provider, provider_reference AS reference, file_format AS "fileFormat"
    FROM payout_batches WHERE id = ${batchId} AND status = 'exported'
  `;
  if (!batch) return false;
  const provider = find(batch.fileFormat);
  if (provider.name !== batch.provider) return false;
  const statuses = new Map<string, PayoutStatus>();
  for (const status of await provider.getStatus({ batchId, reference: batch.reference })) {
    statuses.set(status.payoutId, status);
  }

  const actor = `system:${provider.name}`;
  return sql.begin(async (tx) => {
    if ((await lockBatch(tx, batchId))?.status !== 'exported') return false;
    const said: PayoutStatus[] = [];
    for (const payout of await payoutRows(tx, batchId, null)) {
      const status = statuses.get(payout.id);
      if (status?.state === 'paid' && payout.status === 'exported') {
        await paid(tx, { ...context, actor }, payout, status.reference);
      } else if (status?.state === 'failed' && payout.status !== 'failed' && payout.leftAt) {
        await failed(
          tx,
          { ...context, actor },
          { ...payout, period: batch.period },
          { failure: 'returned', reason: status.reason, newDetails: true, feeCents: 0n },
          notice,
        );
      } else continue;
      said.push(status);
    }
    if (said.length === 0) return false;
    const closed = (await settleBatch(tx, batchId, context.now)) === 'closed';
    await writeAudit(
      tx,
      {
        actor,
        action: 'payout_batch.statuses',
        entity: `payout_batch:${batchId}`,
        before: null,
        after: { statuses: said, closed },
      },
      context.now,
    );
    return true;
  });
}

/** One payout as "Paid $X" tells of it. */
export interface PaidPayout {
  /** The month of its batch: '2027-02-01'. */
  period: string;
  amountCents: bigint;
  reference: string;
  paidAt: Date;
  /** How many sales it pays their own commission for. */
  sales: number;
  commissionCents: bigint;
  boostCents: bigint;
  referralCents: bigint;
  /**
   * What refunds and chargebacks took back, below zero; above it when more was given back than taken,
   * because a dispute was won or a refund failed after an earlier payout had paid for it.
   */
  takenBackCents: bigint;
  /** The first that arrived. */
  first: boolean;
}

/** What a payout paid; null unless it is paid, and stayed so. */
export async function paidPayout(
  sql: postgres.Sql | postgres.TransactionSql,
  payoutId: string,
): Promise<PaidPayout | null> {
  const [row] = await sql<
    (Pick<PaidPayout, 'period' | 'reference' | 'paidAt' | 'sales' | 'first'> &
      Record<'cents' | 'commission' | 'boost' | 'referral', string>)[]
  >`
    SELECT b.period::text, p.amount_cents::text AS cents, p.bank_reference AS reference,
      p.paid_at AS "paidAt", c.first_payout_at = p.paid_at AS first, count(*) FILTER (WHERE e.line = 'commission')::int AS sales,
      coalesce(sum(e.amount_cents) FILTER (WHERE e.line = 'commission'), 0)::text AS commission,
      coalesce(sum(e.amount_cents) FILTER (WHERE e.line = 'boost'), 0)::text AS boost,
      coalesce(sum(e.amount_cents) FILTER (WHERE e.line = 'referral'), 0)::text AS referral
    FROM payouts p JOIN payout_batches b ON b.id = p.batch_id JOIN creators c ON c.id = p.creator_id
    JOIN payout_items i ON i.payout_id = p.id JOIN ledger_entries e ON e.id = i.ledger_entry_id
    WHERE p.id = ${payoutId} AND p.status = 'paid'
    GROUP BY p.id, b.id, c.id
  `;
  if (!row) return null;
  const { cents, commission, boost, referral, ...rest } = row;
  const [amountCents, commissionCents, boostCents, referralCents] = [
    BigInt(cents),
    BigInt(commission),
    BigInt(boost),
    BigInt(referral),
  ];
  return {
    ...rest,
    ...{ amountCents, commissionCents, boostCents, referralCents },
    takenBackCents: amountCents - commissionCents - boostCents - referralCents,
  };
}
