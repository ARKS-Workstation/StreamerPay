import { createHash } from 'node:crypto';

import { NO_PAYOUT_COUNTRIES, terms } from '@sp/config';
import { payoutPeriod } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import { acceptFewBuyers, isShare, mayGoByHand, payableLines, type HeldReason } from './balances';
import type { TransactionalQueue } from './messages';
import { matchIsOpen, openMatches, PAYEE_HOLDS } from './payee-record';
import { BUYERS_BY_HAND } from './schema/ledger';

/**
 * The monthly payout batch (plan 7.2; Creator Terms 15): drafted on the first working day of the
 * month, looked through and approved by a founder, then handed over (`payout-export.ts`) and marked
 * as the bank goes (`payout-results.ts`).
 *
 * A draft is only ever a proposal. What each payout takes is worked out again at the moment a founder
 * approves it, and they approve exactly the figures that they saw, or none.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export type PayoutBatchStatus = 'draft' | 'approved' | 'exported' | 'closed';

/** The job that hands an approved batch over (plan 7.2 step 3), and that makes its file again. */
export const PAYOUT_EXPORT_JOB = 'payout-export';

/** A batch that failed to go out is tried again by a founder, who sees why. */
export const PAYOUT_EXPORT_POLICY = {
  retryLimit: 2,
  retryDelaySeconds: 15,
  retryDelayMaxSeconds: 60,
  expireInSeconds: 300,
} as const;

/** What a batch pays one streamer, and by which bank details. */
interface Share {
  profileId: string;
  amountCents: bigint;
  lineIds: string[];
}

interface OpenBatch {
  id: string;
  cutoffAt: Date;
}

/**
 * The profiles that can be paid: confirmed, screened, not refused by a bank, the newest, not of a country
 * that we may send nothing to by now, and of nobody who gave a name that is still to be compared with
 * one on a sanctions list.
 */
const usableProfile = (sql: Sql) => sql`
  p.verified_at IS NOT NULL AND p.sanctions_checked_at IS NOT NULL AND p.needs_update_at IS NULL
  AND p.country <> ALL(${[...NO_PAYOUT_COUNTRIES]})
  AND NOT EXISTS (
    SELECT FROM payout_profiles newer WHERE newer.creator_id = p.creator_id AND newer.version > p.version
  )
  AND NOT ${matchIsOpen(sql, sql`p.creator_id`)}
`;

/** Everybody a batch might pay: money that had cleared at its cutoff, and bank details to use. */
async function payees(tx: Sql, batch: OpenBatch): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT p.creator_id AS id FROM payout_profiles p
    WHERE ${usableProfile(tx)} AND EXISTS (
      SELECT FROM ledger_entries e
      WHERE e.account_type = 'creator' AND e.account_id = p.creator_id
        AND e.available_at <= ${batch.cutoffAt}
        AND NOT EXISTS (
          SELECT FROM payout_items i JOIN payouts o ON o.id = i.payout_id
          WHERE i.ledger_entry_id = e.id AND i.released_at IS NULL AND o.batch_id <> ${batch.id}
        )
    )
  `;
  return rows.map(({ id }) => id);
}

async function shareOf(tx: Sql, creatorId: string, cutoff: Date): Promise<Share | null> {
  const [profile] = await tx<{ id: string }[]>`
    SELECT p.id FROM payout_profiles p WHERE p.creator_id = ${creatorId} AND ${usableProfile(tx)}
  `;
  if (!profile) return null;
  const { amountCents, lines } = await payableLines(tx, creatorId, cutoff);
  return amountCents > 0n
    ? { profileId: profile.id, amountCents, lineIds: lines.map(({ id }) => id).sort() }
    : null;
}

const same = (a: Share | undefined, b: Share | null): boolean =>
  a === undefined || b === null
    ? a === undefined && b === null
    : a.profileId === b.profileId &&
      a.amountCents === b.amountCents &&
      a.lineIds.join() === b.lineIds.join();

/**
 * Brings a draft to what it should pay now: money of its cutoff that is still there to pay. With
 * `everybody` it also takes up whoever has become payable since. True if anything changed. The caller
 * holds the batch's row.
 */
async function redraft(
  tx: postgres.TransactionSql,
  batch: OpenBatch,
  whom: 'everybody' | 'those in it',
): Promise<boolean> {
  const rows = await tx<(Omit<Share, 'amountCents'> & { id: string; by: string; cents: string })[]>`
    SELECT p.id, p.creator_id AS by, p.payout_profile_id AS "profileId", p.amount_cents::text AS cents,
      ARRAY(SELECT i.ledger_entry_id FROM payout_items i WHERE i.payout_id = p.id
            ORDER BY i.ledger_entry_id) AS "lineIds"
    FROM payouts p WHERE p.batch_id = ${batch.id}
  `;
  const drafted = new Map(
    rows.map(({ by, cents, ...row }) => [by, { ...row, amountCents: BigInt(cents) }]),
  );
  const creators = new Set(drafted.keys());
  if (whom === 'everybody') for (const id of await payees(tx, batch)) creators.add(id);

  let changed = false;
  for (const creatorId of [...creators].sort()) {
    const was = drafted.get(creatorId);
    const share = await shareOf(tx, creatorId, batch.cutoffAt);
    if (same(was, share)) continue;
    changed = true;
    if (was) await tx`DELETE FROM payouts WHERE id = ${was.id}`;
    if (share) await addPayout(tx, batch, creatorId, share);
  }
  return changed;
}

async function addPayout(
  tx: postgres.TransactionSql,
  batch: OpenBatch,
  creatorId: string,
  share: Share,
): Promise<void> {
  const [payout] = await tx<{ id: string }[]>`
    INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
    VALUES (${batch.id}, ${creatorId}, ${share.profileId}, ${share.amountCents.toString()})
    RETURNING id
  `;
  await tx`
    INSERT INTO payout_items (payout_id, ledger_entry_id)
    SELECT ${payout?.id ?? ''}, unnest(${share.lineIds}::uuid[])
  `;
}

/** One draft is made at a time, and nobody changes what its lines are meanwhile. */
const holdDrafts = (tx: postgres.TransactionSql) =>
  tx`SELECT pg_advisory_xact_lock(hashtextextended('payout_batches:draft', 0))`;

/**
 * Takes a streamer out of the draft while `change` changes what became of their lines, and puts them back
 * with what it should pay them then. An approval that is under way comes first; once a batch is
 * approved, nobody leaves it like this.
 */
export async function outOfDraft<T>(
  tx: postgres.TransactionSql,
  creatorId: string,
  change: () => Promise<T>,
): Promise<T> {
  await holdDrafts(tx);
  const [draft] = await tx<OpenBatch[]>`
    SELECT id, cutoff_at AS "cutoffAt" FROM payout_batches WHERE status = 'draft' FOR UPDATE
  `;
  const taken =
    draft &&
    (await tx`DELETE FROM payouts WHERE batch_id = ${draft.id} AND creator_id = ${creatorId}`);
  const result = await change();
  if (draft && taken && taken.count > 0) {
    const share = await shareOf(tx, creatorId, draft.cutoffAt);
    if (share) await addPayout(tx, draft, creatorId, share);
  }
  return result;
}

/**
 * Every hold that stands by now on what a payout `p` pays: on all payouts of its streamer (`whole`), or
 * on one of its sales or lines. A sale that was taken back takes something off the payout, whatever is
 * held (`balances.ts`). The hold for new bank details counts only while the batch is a draft: once
 * approved it pays by those it was approved with, and that hold is about the others (Creator Terms 16.7).
 *
 * A share in somebody else's sale is held by the newest check of the two, as in `balances.ts`: a match
 * can be found after the approval, or a founder voids the invitation (36.20). Not once the transfer has
 * left, since the share stays paid then (36.26), unless it came back.
 *
 * So is all of it from the moment that a name of the streamer is like one on a sanctions list, until a
 * founder has decided about it (16.5), and also if it is another name than the one the batch pays.
 */
export const standingHolds = (sql: Sql, { draft = false }: { draft?: boolean } = {}) => sql`
  SELECT reason, order_id IS NULL AND ledger_entry_id IS NULL AS whole, created_at AS since FROM (
    SELECT DISTINCT ON (h.ledger_entry_id, h.order_id, h.creator_id, h.reason)
      h.ledger_entry_id, h.order_id, h.reason, h.action, h.created_at
    FROM hold_events h
    WHERE (h.creator_id = p.creator_id OR h.creator_id IS NULL) AND (
      (h.order_id IS NULL AND h.ledger_entry_id IS NULL)
      OR h.order_id IN (
        SELECT e.order_id FROM payout_items i JOIN ledger_entries e ON e.id = i.ledger_entry_id
        WHERE i.payout_id = p.id GROUP BY e.order_id HAVING sum(e.amount_cents) > 0)
      OR h.ledger_entry_id IN (SELECT i.ledger_entry_id FROM payout_items i WHERE i.payout_id = p.id)
    )
    ORDER BY h.ledger_entry_id, h.order_id, h.creator_id, h.reason, h.created_at DESC, h.id DESC
  ) AS last
  WHERE action = 'place' AND (${draft} OR reason <> 'bank_change')
  UNION ALL
  SELECT 'referral_check', false, coalesce(voided.at, newest.created_at, share.available_at)
  FROM payout_items i
  JOIN ledger_entries share ON share.id = i.ledger_entry_id AND share.line = 'referral'
  JOIN ledger_entries recruit ON recruit.id = share.source_entry_id
  LEFT JOIN referral_voids voided ON voided.referred_creator_id = recruit.account_id
  LEFT JOIN LATERAL (
    SELECT k.result, k.created_at FROM referral_checks k
    WHERE k.referrer_creator_id = share.account_id AND k.referred_creator_id = recruit.account_id
    ORDER BY k.created_at DESC, k.id DESC LIMIT 1
  ) newest ON true
  WHERE i.payout_id = p.id AND (p.left_at IS NULL OR p.status = 'failed')
    AND (voided.at IS NOT NULL OR newest.result IS DISTINCT FROM 'passed')
  UNION ALL
  SELECT 'sanctions_match', true, found.since
  FROM (SELECT min(match.created_at) AS since ${openMatches(sql, sql`p.creator_id`)}) found
  WHERE found.since IS NOT NULL AND (p.left_at IS NULL OR p.status = 'failed')
`;

/**
 * Of a payout `p`: the details that it goes to did not work since it was drafted, as when an earlier
 * transfer to them came back, and its streamer was asked for others (7.3). No draft pays to them.
 */
export const detailsFailed = (sql: Sql) => sql`(
  p.status IN ('included', 'exported') AND EXISTS (
    SELECT FROM payout_profiles d WHERE d.id = p.payout_profile_id AND d.needs_update_at IS NOT NULL
  )
)`;

/**
 * Of a payout `p` that was approved: it pays its streamer for a sale that a founder has taken back since,
 * as fraud or as their own purchase (Creator Terms 27.10, 27.13). The hold on that sale ended with it, and
 * the money stays with us all the same. What a payout pays is fixed, so it leaves the batch as a whole, and
 * the next one pays what is left.
 *
 * A refund stops nothing, nor does an own purchase that software alone found: both come off the next
 * payout (12.1, 12.3). So does the share of whoever invited them, who has no part in it.
 */
export const paysTakenBack = (sql: Sql) => sql`(
  p.status IN ('included', 'exported') AND EXISTS (
    SELECT FROM payout_items i
    JOIN ledger_entries e ON e.id = i.ledger_entry_id AND NOT ${isShare(sql, 'e')}
    JOIN orders o ON o.id = e.order_id AND o.attribution <> 'credited'
    WHERE i.payout_id = p.id AND EXISTS (SELECT FROM order_corrections c WHERE c.order_id = o.id)
    -- One that was paid out before, and that this payout takes off, is as it should be.
    GROUP BY o.id HAVING sum(e.amount_cents) > 0
  )
)`;

/** Has the job hand a batch over, or make its bank file again, for the founder who waits for it. */
export async function askForExport(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  { batchId, requestId, now }: { batchId: string; requestId: string; now: Date },
): Promise<void> {
  await tx`
    UPDATE payout_batches SET export_asked_at = ${now}, export_error = NULL WHERE id = ${batchId}
  `;
  await queue.send(PAYOUT_EXPORT_JOB, { requestId, payload: { batchId } }, tx, 1);
}

/** What the audit log says of a draft. */
interface DraftTotals {
  period: string;
  payouts: number;
  cents: string;
}

async function draftTotals(tx: Sql, batchId: string): Promise<DraftTotals> {
  const [row] = await tx<DraftTotals[]>`
    SELECT b.period::text, count(p.id)::int AS payouts, coalesce(sum(p.amount_cents), 0)::text AS cents
    FROM payout_batches b LEFT JOIN payouts p ON p.batch_id = b.id
    WHERE b.id = ${batchId} GROUP BY b.id
  `;
  if (!row) throw new Error('no such batch');
  return { ...row };
}

/** Whether this month still has no batch. */
export async function batchIsDue(sql: Sql, now: Date): Promise<boolean> {
  const there = await sql`SELECT 1 FROM payout_batches WHERE period = ${payoutPeriod(now)}`;
  return there.length === 0;
}

/**
 * Prepares this month's batch, if there is none yet (plan 7.2 step 1): everybody whose cleared money
 * can be paid at `now` goes into it, with a checked bank account and nothing on hold (`payableLines`).
 * A month in which nobody can be paid has a batch too, an empty one.
 *
 * A draft that nobody approved becomes this month's: its lines would otherwise wait in it. Null when
 * the month has its batch.
 */
export async function draftPayouts(
  sql: postgres.Sql,
  now: Date,
): Promise<{ batchId: string; payouts: number } | null> {
  const period = payoutPeriod(now);
  return sql.begin(async (tx) => {
    await holdDrafts(tx);
    const there = await tx`SELECT 1 FROM payout_batches WHERE period = ${period}`;
    if (there.length > 0) return null;
    const [waiting] = await tx<{ id: string }[]>`
      SELECT id FROM payout_batches WHERE status = 'draft' ORDER BY period LIMIT 1 FOR UPDATE
    `;
    const before = waiting ? await draftTotals(tx, waiting.id) : null;
    const [batch] = waiting
      ? await tx<{ id: string }[]>`
          UPDATE payout_batches SET period = ${period}, cutoff_at = ${now} WHERE id = ${waiting.id}
          RETURNING id
        `
      : await tx<{ id: string }[]>`
          INSERT INTO payout_batches (period, cutoff_at, created_at) VALUES (${period}, ${now}, ${now})
          RETURNING id
        `;
    if (!batch) throw new Error('the batch was not made');
    await redraft(tx, { id: batch.id, cutoffAt: now }, 'everybody');
    const after = await draftTotals(tx, batch.id);
    await writeAudit(
      tx,
      {
        actor: 'system:payout-draft',
        action: 'payout_batch.draft',
        entity: `payout_batch:${batch.id}`,
        before,
        after,
      },
      now,
    );
    return { batchId: batch.id, payouts: after.payouts };
  });
}

interface LockedBatch extends OpenBatch {
  status: PayoutBatchStatus;
  /** Somebody waits for it to be handed over, or for its file. */
  exportAskedAt: Date | null;
  /** When a founder last took a bank file of it along. */
  fileTakenAt: Date | null;
}

/** Holds a batch for the rest of the transaction, so that nobody else changes it meanwhile. */
export async function lockBatch(
  tx: postgres.TransactionSql,
  batchId: string,
): Promise<LockedBatch | null> {
  const [batch] = await tx<LockedBatch[]>`
    SELECT id, status, cutoff_at AS "cutoffAt", export_asked_at AS "exportAskedAt",
      file_taken_at AS "fileTakenAt"
    FROM payout_batches WHERE id = ${batchId} FOR UPDATE
  `;
  return batch ? { ...batch } : null;
}

/** Whether two moments are the same one, or neither is any. */
export const sameMoment = (a: Date | null, b: Date | null): boolean =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * The bank file `f` of a batch `b` that a founder can download: the one that the batch was handed over
 * with, while it holds exactly the transfers that are still to be made. One that has somebody in it
 * who is marked paid or failed by now would pay them again. While another is asked for, there is none.
 */
export const fileToTake = (sql: Sql, now: Date) => sql`(
  f.batch_id = b.id AND b.status = 'exported' AND b.export_asked_at IS NULL
  AND f.reference = b.provider_reference AND f.expires_at > ${now}
  AND f.transfers = (SELECT count(*) FROM payouts p WHERE p.batch_id = b.id AND p.status = 'exported')
)`;

/**
 * Whether a bank file can be made for a batch `b`: for the first time, or again while the bank has not
 * made any of its transfers, as far as we know.
 */
export const fileToMake = (sql: Sql) => sql`(
  b.status = 'approved'
  OR (b.status = 'exported' AND b.file_format IS NOT NULL AND NOT payouts_at_the_bank(b.id))
)`;

/** Works a draft out again, for whoever has become payable since it was made. */
export function refreshDraft(
  sql: postgres.Sql,
  { batchId, founderId, now }: { batchId: string; founderId: string; now: Date },
): Promise<'changed' | 'unchanged' | 'not_a_draft'> {
  return withAudit(
    sql,
    {
      actor: `founder:${founderId}`,
      action: 'payout_batch.refresh',
      entity: `payout_batch:${batchId}`,
      now,
    },
    async (tx) => {
      const nothing = { before: null, after: null, unchanged: true } as const;
      const batch = await lockBatch(tx, batchId);
      if (batch?.status !== 'draft') return { ...nothing, result: 'not_a_draft' };
      const before = await draftTotals(tx, batchId);
      if (!(await redraft(tx, batch, 'everybody'))) return { ...nothing, result: 'unchanged' };
      return { before, after: await draftTotals(tx, batchId), result: 'changed' };
    },
  );
}

/**
 * A founder approves a draft (plan 7.2 step 2). `digest` is that of the batch they looked at
 * (`payoutBatch`). Each payout is worked out once more first: when a sale was refunded or a hold was
 * placed since, or the founder saw other figures than these, the draft is brought up to date and not
 * approved. With the approval the job that hands the batch over is queued, or neither happens.
 */
export function approveBatch(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: { batchId: string; digest: string; founderId: string; requestId: string; now: Date },
): Promise<'approved' | 'changed' | 'empty' | 'not_a_draft'> {
  const { batchId, digest, founderId, requestId, now } = input;
  return sql.begin(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (batch?.status !== 'draft') return 'not_a_draft';
    // Whoever changes something about one of them waits, and then finds the batch approved; or came
    // first, and then it is another batch than the founder saw.
    await tx`
      SELECT FROM creators WHERE id IN (SELECT creator_id FROM payouts WHERE batch_id = ${batchId})
      ORDER BY id FOR NO KEY UPDATE
    `;
    const audit = (action: string, before: DraftTotals | null, after: object) =>
      writeAudit(
        tx,
        {
          actor: `founder:${founderId}`,
          action: `payout_batch.${action}`,
          entity: `payout_batch:${batchId}`,
          before,
          after,
        },
        now,
      );
    const before = await draftTotals(tx, batchId);
    if (await redraft(tx, batch, 'those in it')) {
      await audit('refresh', before, await draftTotals(tx, batchId));
      return 'changed';
    }
    if (digestOf(batch, await sharesOf(tx, batchId)) !== digest) return 'changed';
    if (before.payouts === 0) return 'empty';
    await tx`
      UPDATE payout_batches SET status = 'approved', approved_by = ${founderId}, approved_at = ${now}
      WHERE id = ${batchId}
    `;
    await audit('approve', null, before);
    await askForExport(tx, queue, { batchId, requestId, now });
    return 'approved';
  });
}

interface DigestedShare {
  creatorId: string;
  profileId: string;
  cents: string;
}

const sharesOf = (sql: Sql, batchId: string) =>
  sql<DigestedShare[]>`
    SELECT creator_id AS "creatorId", payout_profile_id AS "profileId", amount_cents::text AS cents
    FROM payouts WHERE batch_id = ${batchId}
  `;

/** What a founder approves: whom a batch pays, to which bank details and how much, by its cutoff. */
const digestOf = (batch: OpenBatch, shares: readonly DigestedShare[]): string =>
  createHash('sha256')
    .update(
      [
        batch.id,
        batch.cutoffAt.toISOString(),
        ...shares
          .map(({ creatorId, profileId, cents }) => `${creatorId} ${profileId} ${cents}`)
          .sort(),
      ].join('\n'),
    )
    .digest('hex');

/** One payout as a founder looks at it. */
export interface BatchPayout {
  id: string;
  creatorId: string;
  handle: string;
  /** The legal name and the country that the transfer goes to. */
  payee: string;
  country: string;
  amountCents: bigint;
  /** How many sales it pays the streamer's own commission for. */
  sales: number;
  /** Nothing was ever paid to them before. */
  first: boolean;
  /** A founder let their first payout go with fewer than 3 different buyers (Creator Terms 14.7). */
  byHand: boolean;
  /** They gave other bank details than the last payout went to, or changed them before their first. */
  newDetails: boolean;
  /** They have given other details since this was approved. It still goes to these (16.7). */
  olderDetails: boolean;
  /** These details did not work since, so it cannot go to them (`detailsFailed`). */
  failedDetails: boolean;
  /** A founder took back sales in it after the approval, so it cannot go as it is (`paysTakenBack`). */
  takenBack: boolean;
  /** A closed account gets one last payout (30.5), a suspended one what it honestly earned (27.10). */
  account: 'active' | 'paused' | 'suspended' | 'closed';
  /** Why it, or a sale in it, is on hold by now, though it was drafted before. */
  heldFor: HeldReason | null;
  /**
   * What of it went to the bank before: marked as paid and then as failed, or taken out of a batch as
   * 'not sent' after a founder had taken its file along. If the bank did make that transfer, this pays
   * it again.
   */
  sentBeforeCents: bigint;
  /**
   * What of it went out before and was marked as sent back by the bank, without having been marked paid.
   * That is how it goes when an account is closed, and also when somebody marked the wrong payout.
   */
  sentBackCents: bigint;
  /** What waits for a founder about them in the queue, or about any details that they gave. */
  openItems: number;
  status: 'included' | 'exported' | 'paid' | 'failed';
  exportedAt: Date | null;
  /** When its transfer last left in a bank file that a founder took along. */
  leftAt: Date | null;
  paidAt: Date | null;
  bankReference: string | null;
  failedAt: Date | null;
  failure: 'returned' | 'not_sent' | null;
  failureReason: string | null;
}

export interface PayoutBatch {
  id: string;
  /** The month it pays, as its first day: '2027-02-01'. */
  period: string;
  status: PayoutBatchStatus;
  /** When it was prepared: it pays what had cleared by then. */
  cutoffAt: Date;
  approvedAt: Date | null;
  /** The address of the founder who did. */
  approvedBy: string | null;
  exportedAt: Date | null;
  provider: string | null;
  providerReference: string | null;
  fileFormat: string | null;
  /** Since when somebody waits for it to be handed over, or for its bank file once more. */
  exportAskedAt: Date | null;
  /** Why the last try to hand it over failed. */
  exportError: string | null;
  closedAt: Date | null;
  /** When a bank file of it was last downloaded, and the address of the founder who did. */
  fileTakenAt: Date | null;
  fileTakenBy: string | null;
  /** Until when its bank file can be downloaded; null when it has none waiting. */
  fileUntil: Date | null;
  /** Whether it can be handed over (again): `exportAgain`. */
  exportable: boolean;
  /** The largest first. */
  payouts: BatchPayout[];
  /**
   * Of a draft: how many streamers can be paid by now and are not in it, since a founder checked their
   * name or ended a hold after it was made.
   */
  readySince: number;
  /** What a founder approves with it (`approveBatch`). */
  digest: string;
}

/** A batch with everything that a founder looks at before the money goes, and after. */
export async function payoutBatch(
  sql: Sql,
  batchId: string,
  now: Date,
): Promise<PayoutBatch | null> {
  const [batch] = await sql<Omit<PayoutBatch, 'payouts' | 'readySince' | 'digest'>[]>`
    SELECT b.id, b.period::text, b.status, b.cutoff_at AS "cutoffAt", b.approved_at AS "approvedAt",
      u.email AS "approvedBy", b.exported_at AS "exportedAt", b.provider,
      b.provider_reference AS "providerReference", b.file_format AS "fileFormat",
      b.export_asked_at AS "exportAskedAt", b.export_error AS "exportError",
      b.closed_at AS "closedAt", b.file_taken_at AS "fileTakenAt", taker.email AS "fileTakenBy",
      (SELECT f.expires_at FROM payout_files f WHERE ${fileToTake(sql, now)}) AS "fileUntil",
      ${fileToMake(sql)} AS exportable
    FROM payout_batches b LEFT JOIN users u ON u.id = b.approved_by
    LEFT JOIN users taker ON taker.id = b.file_taken_by
    WHERE b.id = ${batchId}
  `;
  if (!batch) return null;
  /** What of a payout `p` was in another one, `o`, of which `such` is so. */
  const alsoIn = (such: postgres.PendingQuery<postgres.Row[]>) => sql`(
    SELECT coalesce(sum(e.amount_cents), 0)::text
    FROM payout_items i JOIN ledger_entries e ON e.id = i.ledger_entry_id
    WHERE i.payout_id = p.id AND EXISTS (
      SELECT FROM payout_items was JOIN payouts o ON o.id = was.payout_id
      WHERE was.ledger_entry_id = i.ledger_entry_id AND was.payout_id <> p.id AND ${such}
    )
  )`;
  const payouts = await sql<
    (Omit<BatchPayout, 'amountCents' | 'sentBeforeCents' | 'sentBackCents'> &
      DigestedShare & { sentBefore: string; sentBack: string })[]
  >`
    SELECT p.id, p.creator_id AS "creatorId", p.payout_profile_id AS "profileId", c.handle,
      d.payout_name AS payee, d.country, p.amount_cents::text AS cents,
      (SELECT count(*)::int FROM payout_items i JOIN ledger_entries e ON e.id = i.ledger_entry_id
       WHERE i.payout_id = p.id AND e.line = 'commission') AS sales,
      earlier.details IS NULL AS first,
      earlier.details IS NULL AND EXISTS (
        SELECT FROM hold_events h WHERE h.creator_id = c.id AND h.reason = ${BUYERS_BY_HAND}
      ) AS "byHand",
      coalesce(earlier.details <> p.payout_profile_id, d.version > 1) AS "newDetails",
      b.status <> 'draft' AND EXISTS (
        SELECT FROM payout_profiles n WHERE n.creator_id = c.id AND n.version > d.version
      ) AS "olderDetails",
      ${detailsFailed(sql)} AS "failedDetails",
      -- A draft is worked out again before it is approved.
      b.status <> 'draft' AND ${paysTakenBack(sql)} AS "takenBack",
      c.status AS account, hold.reason AS "heldFor",
      ${alsoIn(
        sql`(o.paid_at IS NOT NULL OR (o.failure = 'not_sent' AND o.left_at IS NOT NULL))`,
      )} AS "sentBefore",
      ${alsoIn(sql`o.failure = 'returned' AND o.paid_at IS NULL`)} AS "sentBack",
      (SELECT count(*)::int FROM founder_queue_items q
       WHERE q.status = 'open' AND (q.subject = 'creator:' || c.id OR q.subject IN (
         SELECT 'payout_profile:' || theirs.id FROM payout_profiles theirs WHERE theirs.creator_id = c.id
       ))) AS "openItems",
      p.status, p.exported_at AS "exportedAt", p.left_at AS "leftAt", p.paid_at AS "paidAt",
      p.bank_reference AS "bankReference", p.failed_at AS "failedAt", p.failure,
      p.failure_reason AS "failureReason"
    FROM payouts p
    JOIN payout_batches b ON b.id = p.batch_id
    JOIN creators c ON c.id = p.creator_id
    JOIN payout_profiles d ON d.id = p.payout_profile_id
    LEFT JOIN LATERAL (
      SELECT e.payout_profile_id AS details FROM payouts e JOIN payout_batches b ON b.id = e.batch_id
      WHERE e.creator_id = c.id AND e.status = 'paid' AND b.period < ${batch.period}
      ORDER BY b.period DESC LIMIT 1
    ) AS earlier ON true
    LEFT JOIN LATERAL (
      ${standingHolds(sql, { draft: batch.status === 'draft' })}
      ORDER BY whole DESC, since, reason LIMIT 1
    ) AS hold ON true
    WHERE p.batch_id = ${batchId}
    ORDER BY p.amount_cents DESC, p.id
  `;
  return {
    ...batch,
    readySince: batch.status === 'draft' ? await readySince(sql, batch) : 0,
    payouts: payouts.map(({ cents, sentBefore, sentBack, profileId: _, ...payout }) => ({
      ...payout,
      amountCents: BigInt(cents),
      sentBeforeCents: BigInt(sentBefore),
      sentBackCents: BigInt(sentBack),
    })),
    // Of these very payouts: a founder approves what the page showed them, and nothing newer.
    digest: digestOf(batch, payouts),
  };
}

/**
 * How many could be paid by now who could not be when the draft was made, and are not in it: a founder
 * has checked their name since, or ended a hold on their payouts.
 */
async function readySince(
  sql: Sql,
  { id, cutoffAt }: Pick<PayoutBatch, 'id' | 'cutoffAt'>,
): Promise<number> {
  const since = await sql<{ creatorId: string }[]>`
    SELECT "creatorId" FROM (
      SELECT creator_id AS "creatorId" FROM payout_profiles WHERE sanctions_checked_at > ${cutoffAt}
      UNION
      SELECT creator_id FROM hold_events
      WHERE creator_id IS NOT NULL AND order_id IS NULL AND action = 'release'
        AND reason IN ${sql(PAYEE_HOLDS)} AND created_at > ${cutoffAt}
    ) AS changed
    WHERE NOT EXISTS (
      SELECT FROM payouts p WHERE p.batch_id = ${id} AND p.creator_id = changed."creatorId"
    )
  `;
  let ready = 0;
  for (const { creatorId } of since) if (await shareOf(sql, creatorId, cutoffAt)) ready += 1;
  return ready;
}

/** A batch in the list of all of them. */
export interface PayoutBatchSummary {
  id: string;
  period: string;
  status: PayoutBatchStatus;
  payouts: number;
  totalCents: bigint;
  /** Transfers that did not go through, and what they came to. */
  failed: number;
  failedCents: bigint;
  /** Transfers that the bank has not confirmed yet. */
  unconfirmed: number;
}

/** Every batch, the newest month first. */
export async function payoutBatches(sql: Sql): Promise<PayoutBatchSummary[]> {
  const rows = await sql<
    (Omit<PayoutBatchSummary, 'totalCents' | 'failedCents'> & { total: string; lost: string })[]
  >`
    SELECT b.id, b.period::text, b.status, count(p.id)::int AS payouts,
      coalesce(sum(p.amount_cents), 0)::text AS total,
      count(p.id) FILTER (WHERE p.status = 'failed')::int AS failed,
      coalesce(sum(p.amount_cents) FILTER (WHERE p.status = 'failed'), 0)::text AS lost,
      count(p.id) FILTER (WHERE p.status = 'exported')::int AS unconfirmed
    FROM payout_batches b LEFT JOIN payouts p ON p.batch_id = b.id
    GROUP BY b.id ORDER BY b.period DESC
  `;
  return rows.map(({ total, lost, ...row }) => ({
    ...row,
    totalCents: BigInt(total),
    failedCents: BigInt(lost),
  }));
}

/** A first payout that only waits for a founder to check its sales by hand. */
export interface FirstPayoutToCheck {
  creatorId: string;
  handle: string;
  /** 1 or 2: with 3 different buyers it goes out by itself. */
  buyers: number;
  /** What it would come to today. */
  amountCents: bigint;
}

/**
 * Streamers whose first payout meets everything but its 3 different buyers, once a founder may let it
 * go without them (Creator Terms 14.7). `letFirstPayoutGo` does; the next draft then takes it.
 */
export async function firstPayoutsToCheck(sql: Sql, now: Date): Promise<FirstPayoutToCheck[]> {
  const creators = await sql<{ id: string; handle: string }[]>`
    SELECT c.id, c.handle FROM creators c JOIN payout_profiles p ON p.creator_id = c.id
    WHERE c.first_payout_at IS NULL AND ${usableProfile(sql)} AND ${mayGoByHand(sql, now)}
      AND NOT EXISTS (
        SELECT FROM hold_events h WHERE h.creator_id = c.id AND h.reason = ${BUYERS_BY_HAND}
      )
    ORDER BY c.handle
  `;
  const waiting: FirstPayoutToCheck[] = [];
  for (const { id, handle } of creators) {
    const { amountCents, firstPayout } = await payableLines(sql, id, now, { asIfByHand: true });
    if (amountCents === 0n || !firstPayout) continue;
    if (firstPayout.buyers >= terms.first_payout_min_buyers) continue;
    waiting.push({ creatorId: id, handle, buyers: firstPayout.buyers, amountCents });
  }
  return waiting;
}

/** A founder has checked those sales by hand, and says in the audit log what they found (14.7). */
export function letFirstPayoutGo(
  sql: postgres.Sql,
  input: { creatorId: string; founderId: string; reason: string; now: Date },
): Promise<'accepted' | 'accepted_before' | 'too_early' | 'not_found'> {
  const { creatorId, founderId, reason, now } = input;
  return withAudit(
    sql,
    {
      actor: `founder:${founderId}`,
      action: 'creator.first_payout_by_hand',
      entity: `creator:${creatorId}`,
      reason,
      now,
    },
    async (tx) => {
      const there = await tx`SELECT 1 FROM creators WHERE id = ${creatorId}`;
      const result = there.length
        ? await acceptFewBuyers(tx, { creatorId, founderId, now })
        : 'not_found';
      return { before: null, after: null, result, unchanged: result !== 'accepted' };
    },
  );
}
