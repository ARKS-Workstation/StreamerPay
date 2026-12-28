import type postgres from 'postgres';

import {
  byState,
  centsOf,
  isShare,
  lineStates,
  type FirstPayout,
  type HeldReason,
  type LineState,
  type LineStates,
  type MoneyByState,
} from './balances';
import { ofItsOwner } from './codes';
import { creditedSales, enteredAnew, type LedgerGroupKind } from './ledger';

/**
 * What a streamer may see of their money (plan 9.4, 12.6; Creator Terms 13): the one place that
 * the dashboard, the emails and the recaps ask. It tells nothing about a buyer, and of the streamers
 * they invited nothing but what all of those bring them together.
 *
 * While only one of those has sales, that total is as it stood when the last monthly batch was
 * prepared (36.18, 36.37). Otherwise it would show the sales of somebody else one by one.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export interface ShownBalances extends MoneyByState {
  /** What `heldCents` waits for, the longest wait first. Of shares in others' sales it has no day. */
  holds: { reason: HeldReason; since: Date | null; cents: bigint }[];
  firstPayout: FirstPayout | null;
  /**
   * What of all this came from streamers they invited; null while there is nothing of it to show.
   * With `asOf` it is as it stood then, and up to date without.
   */
  shares: (MoneyByState & { asOf: Date | null }) | null;
}

/** Up to when a streamer may see their shares in others' sales; null when that is until now. */
export async function sharesAsOf(sql: Sql, creatorId: string, now: Date): Promise<Date | null> {
  const [row] = await sql<{ several: boolean; prepared: Date | null }[]>`
    SELECT count(DISTINCT recruit.account_id) > 1 AS several,
      (SELECT max(cutoff_at) FROM payout_batches WHERE cutoff_at <= ${now}) AS prepared
    FROM ledger_entries share JOIN ledger_entries recruit ON recruit.id = share.source_entry_id
    WHERE share.account_type = 'creator' AND share.account_id = ${creatorId}
      AND share.line = 'referral'
  `;
  return row?.several ? null : (row?.prepared ?? new Date(0));
}

/**
 * The states of a streamer's lines as they may see them (`lineStates`): for whatever is about their own
 * sales and says that one is on hold. A hold on their payouts reaches as far as the money that shows,
 * so that nothing they read moves with a share that does not.
 */
export async function shownLineStates(sql: Sql, creatorId: string, now: Date): Promise<LineStates> {
  const asOf = await sharesAsOf(sql, creatorId, now);
  return lineStates(sql, creatorId, now, { shares: { asOf } });
}

/** A streamer's money by state, as they may see it. */
export async function shownBalances(
  sql: Sql,
  creatorId: string,
  now: Date,
): Promise<ShownBalances> {
  const asOf = await sharesAsOf(sql, creatorId, now);
  const { lines, firstPayout } = await lineStates(sql, creatorId, now, { shares: { asOf } });
  const rows = await sql<
    {
      state: LineState;
      share: boolean;
      reason: HeldReason | null;
      since: Date | null;
      cents: string;
    }[]
  >`
    WITH ${lines}
    SELECT state, ${isShare(sql, 'l')} AS share, held_for AS reason, min(held_since) AS since,
      ${centsOf(sql)} AS cents
    FROM line_states l GROUP BY state, share, held_for ORDER BY since, reason
  `;
  const holds: ShownBalances['holds'] = [];
  for (const { reason, since, cents } of rows) {
    if (!reason) continue;
    // A hold on their payouts holds their own sales and their shares alike.
    const same = holds.find((hold) => hold.reason === reason);
    if (same) same.cents += BigInt(cents);
    else holds.push({ reason, since, cents: BigInt(cents) });
  }
  const shares = rows.filter(({ share }) => share);
  return {
    ...byState(rows),
    holds,
    firstPayout,
    shares: shares.length > 0 ? { ...byState(shares), asOf } : null,
  };
}

/**
 * Whether a streamer can see that they have earned anything yet: only then do we ask for their bank
 * details (T27, 16.1). Their share in a sale of the only streamer they invited shows with the month's
 * batch, here as everywhere.
 */
export async function hasShownMoney(sql: Sql, creatorId: string, now: Date): Promise<boolean> {
  const asOf = await sharesAsOf(sql, creatorId, now);
  const lines = await sql`
    SELECT 1 FROM ledger_entries l
    WHERE l.account_type = 'creator' AND l.account_id = ${creatorId}
      ${asOf ? sql`AND NOT (${isShare(sql, 'l')} AND l.created_at > ${asOf})` : sql``}
    LIMIT 1
  `;
  return lines.length > 0;
}

/** What of somebody's money no payout has taken along yet, on hold or not. */
export const stillWithUs = (money: MoneyByState): bigint =>
  money.pendingCents + money.heldCents + money.reservedCents + money.clearedCents;

/** A streamer's figures for message slots (`{{pending_total}}`, `{{sales_count}}`; plan 11.5). */
export interface CreatorLedgerFigures {
  /** What their own pages show as pending. */
  pendingCents: bigint;
  /** Their credited sales, less those whose commission was reversed in full. */
  salesCount: number;
}

/**
 * The figures that a founder can put into an answer. They are what the streamer's own pages show at
 * that moment, and never more: the total of the ledger would tell them what the only one they
 * invited has just sold (36.18, 36.37).
 */
export async function creatorLedgerFigures(
  sql: Sql,
  creatorId: string,
  now: Date,
): Promise<CreatorLedgerFigures> {
  const { pendingCents } = await shownBalances(sql, creatorId, now);
  return { pendingCents, salesCount: await creditedSales(sql, creatorId) };
}

/**
 * What wrote a line of the sale list: the sale itself, its launch boost, or what became of them. One that
 * was `entered_anew` cancels a reversal which another row has again: nothing happened to the sale by it.
 */
export type SaleRowKind = Exclude<LedgerGroupKind, 'void' | 'cost'> | 'entered_anew';

/**
 * What takes back what a sale brought: a refund, a dispute, that it was their own purchase, or a founder
 * who found that it was no real sale.
 */
export type TakenBackBy = Extract<
  SaleRowKind,
  'refund' | 'dispute_withdrawn' | 'reattribution' | 'correction'
>;
/** What gives it back: the refund did not go through, or we won the dispute. */
export type GivenBackBy = Extract<SaleRowKind, 'refund_failed' | 'dispute_reinstated'>;

/** A row of the sale list (plan 9.4): a line of the ledger about a sale with their code. */
export interface SaleRow {
  kind: SaleRowKind;
  /** What it is about: what they get for the sale, or the launch boost on top of that. */
  about: 'sale' | 'boost';
  /** What took back a sale or a boost that came to nothing; null for any other row. */
  takenBackBy: TakenBackBy | null;
  /**
   * Of a sale that they had been paid for: what gave back what was taken off again. This is one of
   * the two rows of that, which come to nothing. Null for any other row.
   */
  givenBackBy: GivenBackBy | null;
  /** Of those two rows: the sale was taken back once more since, so it does not stand after all. */
  takenAgain: boolean;
  game: { slug: string; title: string };
  /** When the sale was paid, and of any other row when it was written. */
  at: Date;
  /** Below zero where something was taken back. */
  cents: bigint;
  state: LineState;
  /** When a pending one clears, and how many days its game gives a buyer for a refund. */
  clears: { at: Date; windowDays: number } | null;
  held: { reason: HeldReason; since: Date } | null;
  /** The payout that it went out with, or goes out with. */
  payout: {
    /** The month that the batch pays, as its first day: '2027-02-01'. */
    period: string;
    paidAt: Date | null;
    bankReference: string | null;
  } | null;
}

/**
 * The sales with a streamer's code, the newest first: `limit` rows after the first `skip`. A sale
 * that was taken back stays, and what took it back is a row of its own (Creator Terms 12.8). The
 * rows are the very lines that `shownBalances` adds up, less their shares in others' sales.
 *
 * No row says which order it is: an ID would tell to the millisecond when somebody bought.
 */
export async function saleRows(
  sql: Sql,
  given: { creatorId: string; now: Date; skip?: number; limit: number },
): Promise<{ rows: SaleRow[]; more: boolean }> {
  const { creatorId, now, skip = 0, limit } = given;
  const asOf = await sharesAsOf(sql, creatorId, now);
  const { lines } = await lineStates(sql, creatorId, now, { shares: { asOf } });
  const found = await sql<
    (Omit<SaleRow, 'cents' | 'clears' | 'held' | 'payout'> & {
      cents: string;
      clearsAt: Date;
      windowDays: number;
      reason: HeldReason | null;
      since: Date | null;
      period: string | null;
      paidAt: Date | null;
      bankReference: string | null;
    })[]
  >`
    WITH ${lines}
    SELECT CASE WHEN ${enteredAnew(sql, 'posted')} THEN 'entered_anew' ELSE posted.kind END AS kind,
      CASE WHEN coalesce(above.line, back.line, l.line) = 'boost' THEN 'boost' ELSE 'sale' END AS about,
      jsonb_build_object('slug', g.slug, 'title', g.title) AS game,
      CASE WHEN l.line = 'commission' THEN o.paid_at ELSE l.created_at END AS at,
      l.amount_cents::text AS cents, l.state,
      CASE WHEN l.id = l.root_id AND root.reverses_entry_id IS NULL THEN ended.kind END
        AS "takenBackBy",
      CASE WHEN root.reverses_entry_id IS NOT NULL THEN ended.kind END AS "givenBackBy",
      ended.kind IS NOT NULL AND root.reverses_entry_id IS NOT NULL
        AND ledger_line_remaining(root.reverses_entry_id) = 0 AS "takenAgain",
      root.available_at AS "clearsAt",
      (o.snapshot ->> 'refund_window_days')::int AS "windowDays",
      l.held_for AS reason, l.held_since AS since,
      b.period::text, p.paid_at AS "paidAt", p.bank_reference AS "bankReference"
    FROM line_states l
    JOIN orders o ON o.id = l.order_id
    JOIN games g ON g.id = o.game_id
    JOIN ledger_entries e ON e.id = l.id
    JOIN ledger_entry_groups posted ON posted.id = e.entry_group_id
    JOIN ledger_entries root ON root.id = l.root_id
    -- Of rows that came to nothing, what the last one is. When the first of them takes something back
    -- itself, that had been paid out.
    LEFT JOIN LATERAL (
      SELECT by.kind FROM ledger_entries last
      JOIN ledger_entry_groups by ON by.id = last.entry_group_id
      WHERE last.reverses_entry_id = l.root_id
      ORDER BY last.created_at DESC, last.id DESC LIMIT 1
    ) AS ended ON l.state = 'reversed'
    -- What a reversal takes back, and what a reversal of one gives back.
    LEFT JOIN ledger_entries back ON back.id = l.reverses_entry_id
    LEFT JOIN ledger_entries above ON above.id = back.reverses_entry_id
    LEFT JOIN payout_items i ON i.ledger_entry_id = l.id AND i.released_at IS NULL
      AND l.state IN ('in_payout', 'paid')
    LEFT JOIN payouts p ON p.id = i.payout_id
    LEFT JOIN payout_batches b ON b.id = p.batch_id
    WHERE NOT ${isShare(sql, 'l')}
    ORDER BY at DESC, l.id DESC
    LIMIT ${limit + 1} OFFSET ${skip}
  `;
  const rows = found
    .slice(0, limit)
    .map(
      ({ cents, clearsAt, windowDays, reason, since, period, paidAt, bankReference, ...row }) => ({
        ...row,
        cents: BigInt(cents),
        clears: row.state === 'pending' ? { at: clearsAt, windowDays } : null,
        held: reason && since ? { reason, since } : null,
        payout: period ? { period, paidAt, bankReference } : null,
      }),
    );
  return { rows, more: found.length > limit };
}

/**
 * The paid orders with a streamer's code that count as their own purchase (Creator Terms 8.2,
 * 13.1), the newest first. Nobody else hears why: a sign says something about whoever bought.
 */
export async function ownPurchases(
  sql: Sql,
  creatorId: string,
): Promise<{ game: SaleRow['game']; paidAt: Date }[]> {
  return sql<{ game: SaleRow['game']; paidAt: Date }[]>`
    SELECT jsonb_build_object('slug', g.slug, 'title', g.title) AS game, o.paid_at AS "paidAt"
    FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id
    JOIN games g ON g.id = o.game_id
    WHERE k.creator_id = ${creatorId} AND o.attribution = 'self_purchase' AND ${ofItsOwner(sql)}
    ORDER BY o.paid_at DESC, o.id DESC
  `;
}
