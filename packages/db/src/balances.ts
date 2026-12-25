import {
  BUYERS_BY_HAND_AFTER_DAYS,
  EARLIER_PAYOUT_MINIMUMS,
  type EarlierPayoutMinimums,
  terms,
} from '@sp/config';
import { type BuyerTraits, differentBuyers } from '@sp/domain';
import type postgres from 'postgres';

import { simplifiedAddress } from './accounts';
import { BUYERS_BY_HAND, type HoldReason } from './schema/ledger';

/**
 * What a streamer's money is doing (plan 5.6, 7.1; Creator Terms 13 and 14): every line on their
 * account is in exactly one state, read from the ledger, the holds and the payouts at a moment.
 * The dashboard's figures and what a payout takes come from the same query, so they cannot
 * disagree. What a streamer reads goes through `shown-money.ts`, which leaves out what is not
 * theirs to see.
 *
 * A reversal stands with the line that it takes back, for as long as that line was not paid out: a
 * sale refunded in time is two lines that come to nothing, and neither is ever paid. Once the line
 * went out with a payout, its reversal stands alone, clears at once, and comes off what clears next.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

const DAY_MS = 86_400_000;

export const LINE_STATES = [
  /** In the refund window. */
  'pending',
  /** Theirs. The next payout takes it, once there is enough. */
  'cleared',
  /** Waits for a check. */
  'held',
  /** Cleared, but the first payout cannot take it yet (T25). */
  'reserved',
  /** In a payout that a founder approved. */
  'in_payout',
  /** The bank confirmed the transfer. */
  'paid',
  /** Taken back before it was paid out, or what took it back. */
  'reversed',
] as const;

export type LineState = (typeof LINE_STATES)[number];

/** Why a line is held. A referral share is, until the two streamers are known to be two people. */
export type HeldReason = HoldReason | 'referral_check';

/** The first payout's own rules (T25): how far a streamer who was never paid has come. */
export interface FirstPayout {
  /** Different buyers of their sales that are old enough, counted up to as many as it takes. */
  buyers: number;
  /** A founder checked the sales by hand, so fewer buyers will do. */
  byHand: boolean;
}

export interface LineStates {
  /**
   * `WITH ${lines} SELECT … FROM line_states`: one row for each line on the account.
   *
   * - `id`, `line`, `amount_cents`, `order_id`, `available_at`, `reverses_entry_id`, `created_at`:
   *   as in the ledger;
   * - `root_id`: the line it stands with, which is itself unless it is a reversal;
   * - `state`: one of `LINE_STATES`, the same for all lines that stand together;
   * - `held_for`, `held_since`: a `HeldReason` and when that hold began, for a held line.
   */
  lines: Fragment;
  /** Null once a payout reached them: from then on every cleared line counts (T26). */
  firstPayout: FirstPayout | null;
}

/** How much a streamer may see of what those they invited bring them (`shown-money.ts`). */
export interface ShownShares {
  /** It is shown as it stood then; null when it is up to date. */
  asOf: Date | null;
  /** Looks ahead: what shows of it by then, judged by the moment asked about like all the rest. */
  ahead?: boolean;
}

/**
 * The states of a streamer's lines at a moment, to read as SQL. `asIfByHand` tells what they would be
 * if a founder had checked the sales by hand (`acceptFewBuyers`). With `shares` they are what that
 * streamer may see, and not what a payout takes.
 */
export async function lineStates(
  sql: Sql,
  creatorId: string,
  at: Date,
  { asIfByHand = false, shares }: { asIfByHand?: boolean; shares?: ShownShares } = {},
): Promise<LineStates> {
  const [payee] = await sql<{ paid: boolean; byHand: boolean }[]>`
    SELECT first_payout_at IS NOT NULL AS paid, EXISTS (
      SELECT FROM hold_events WHERE creator_id = c.id AND reason = ${BUYERS_BY_HAND}
    ) AS "byHand"
    FROM creators c WHERE id = ${creatorId}
  `;
  if (!payee) throw new Error('no such creator');
  if (payee.paid) {
    return { lines: linesAt(sql, creatorId, at, 'any age', shares), firstPayout: null };
  }

  // The sales that only the rule about buyers can still keep back.
  const buyers = await sql<BuyerTraits[]>`
    WITH ${linesAt(sql, creatorId, at, 'old enough', shares)}
    SELECT DISTINCT o.buyer_user_id AS "accountId", ${simplifiedAddress(sql, 'u')} AS email,
      o.card_fingerprint AS "cardFingerprint", o.device_id AS "deviceHash"
    FROM alone JOIN orders o ON o.id = alone.order_id JOIN users u ON u.id = o.buyer_user_id
    WHERE alone.state = 'cleared' AND alone.cents > 0
  `;
  const firstPayout = {
    buyers: differentBuyers(buyers, terms.first_payout_min_buyers),
    byHand: payee.byHand,
  };
  const enough =
    asIfByHand || firstPayout.byHand || firstPayout.buyers >= terms.first_payout_min_buyers;
  return {
    lines: linesAt(sql, creatorId, at, enough ? 'old enough' : 'none', shares),
    firstPayout,
  };
}

/** Whether a line of a streamer's account is about their share in somebody else's sale. */
export const isShare = (sql: Sql, row: string): Fragment =>
  sql`(${sql(row)}.line IN ('referral', 'referral_reversal', 'void_transfer'))`;

/** `usable`: which cleared sales can be paid out. */
function linesAt(
  sql: Sql,
  creatorId: string,
  at: Date,
  usable: 'any age' | 'old enough' | 'none',
  shares?: ShownShares,
): Fragment {
  /** Null unless shares are to be read as of an earlier moment than the rest. */
  const asOf = shares?.asOf ?? null;
  /** The moment, or so many days before it, to judge a line `root` by. */
  const moment = (daysBefore = 0): Fragment => {
    const before = (day: Date) =>
      sql`${new Date(day.getTime() - daysBefore * DAY_MS)}::timestamptz`;
    return asOf && !shares?.ahead
      ? sql`CASE WHEN root.line = 'referral' THEN ${before(asOf)} ELSE ${before(at)} END`
      : before(at);
  };
  const paidBy = {
    'any age': sql`'infinity'::timestamptz`,
    'old enough': moment(terms.first_payout_min_age_days),
    none: sql`'-infinity'::timestamptz`,
  }[usable];
  /** Why a share is held, and since when, tells of the sale that it comes from. */
  const hidden = shares ? isShare(sql, 'l') : sql`false`;
  return sql`
    account AS (
      SELECT e.id, e.line, e.amount_cents, e.order_id, e.available_at, e.reverses_entry_id,
        e.source_entry_id, e.created_at,
        -- A payout in a draft batch can still change, so its lines are where they were.
        CASE WHEN p.status = 'paid' THEN 'paid'
             WHEN p.status = 'exported' OR b.status = 'approved' THEN 'in_payout' END AS payout
      FROM ledger_entries e
      LEFT JOIN payout_items i ON i.ledger_entry_id = e.id AND i.released_at IS NULL
      LEFT JOIN payouts p ON p.id = i.payout_id
      LEFT JOIN payout_batches b ON b.id = p.batch_id
      WHERE e.account_type = 'creator' AND e.account_id = ${creatorId}
    ),
    unpaid AS (
      SELECT a.*, coalesce(above.id, taken_back.id, a.id) AS root_id
      FROM account a
      LEFT JOIN account taken_back ON taken_back.id = a.reverses_entry_id AND taken_back.payout IS NULL
      -- A refund that failed is a reversal of a reversal. The ledger allows no third.
      LEFT JOIN account above ON above.id = taken_back.reverses_entry_id AND above.payout IS NULL
      WHERE a.payout IS NULL
        ${asOf ? sql`AND NOT (${isShare(sql, 'a')} AND a.created_at > ${asOf})` : sql``}
    ),
    holds AS (
      SELECT * FROM (
        SELECT DISTINCT ON (h.ledger_entry_id, h.order_id, h.creator_id, h.reason)
          h.ledger_entry_id, h.order_id, h.creator_id, h.reason, h.action, h.created_at
        FROM hold_events h
        WHERE (h.creator_id = ${creatorId} OR (h.creator_id IS NULL AND (
          h.order_id IN (SELECT order_id FROM unpaid) OR h.ledger_entry_id IN (SELECT id FROM unpaid))))
          ${
            asOf
              ? sql`AND (h.created_at <= ${asOf} OR NOT EXISTS (
                      SELECT FROM unpaid u WHERE ${isShare(sql, 'u')}
                        AND (u.order_id = h.order_id OR u.id = h.ledger_entry_id)))`
              : sql``
          }
        ORDER BY h.ledger_entry_id, h.order_id, h.creator_id, h.reason, h.created_at DESC, h.id DESC
      ) AS last WHERE action = 'place'
    ),
    checks AS (
      SELECT DISTINCT ON (referred_creator_id) referred_creator_id, result
      FROM referral_checks WHERE referrer_creator_id = ${creatorId}
        ${asOf ? sql`AND created_at <= ${asOf}` : sql``}
      ORDER BY referred_creator_id, created_at DESC, id DESC
    ),
    -- Each line that stands by itself with its reversals, before a hold on all payouts.
    alone AS (
      SELECT root.id, root.order_id, stands.cents, hold.reason, hold.since,
        CASE
          WHEN stands.lines > 1 AND stands.cents = 0 THEN 'reversed'
          WHEN root.available_at > ${moment()} THEN 'pending'
          -- Taken back after it was paid out. It comes off what clears next, whatever is held.
          WHEN stands.cents < 0 THEN 'cleared'
          WHEN hold.reason IS NOT NULL THEN 'held'
          WHEN sale.paid_at <= ${paidBy} THEN 'cleared'
          ELSE 'reserved'
        END AS state
      FROM (
        SELECT root_id, sum(amount_cents) AS cents, count(*) AS lines FROM unpaid GROUP BY root_id
      ) AS stands
      JOIN unpaid root ON root.id = stands.root_id
      JOIN orders sale ON sale.id = root.order_id
      -- A referral share is computed from the recruit's commission.
      LEFT JOIN ledger_entries recruit ON recruit.id = root.source_entry_id
      LEFT JOIN checks ON checks.referred_creator_id = recruit.account_id
      LEFT JOIN LATERAL (
        SELECT reason, created_at AS since FROM holds
        WHERE holds.ledger_entry_id = root.id OR holds.order_id = root.order_id
        UNION ALL
        SELECT 'referral_check', root.available_at
        WHERE root.line = 'referral' AND (checks.result IS DISTINCT FROM 'passed'
          -- One that a founder voided goes to the platform within the hour, and to nobody meanwhile.
          OR EXISTS (SELECT FROM referral_voids v WHERE v.referred_creator_id = recruit.account_id
                       ${asOf ? sql`AND v.at <= ${asOf}` : sql``}))
        ORDER BY since, reason LIMIT 1
      ) AS hold ON true
    ),
    -- A hold on a streamer's payouts holds what the next one would come to, pluses and minuses
    -- together. When that is nothing, or below zero, there is nothing to hold.
    payouts_held AS (
      SELECT reason, created_at AS since FROM holds
      WHERE ledger_entry_id IS NULL AND order_id IS NULL
        AND (SELECT sum(cents) FROM alone WHERE state IN ('cleared', 'reserved')) > 0
      ORDER BY created_at, reason LIMIT 1
    ),
    line_states AS (
      SELECT id, line, amount_cents, order_id, available_at, reverses_entry_id, created_at,
        id AS root_id, payout AS state, NULL::text AS held_for, NULL::timestamptz AS held_since
      FROM account WHERE payout IS NOT NULL
      UNION ALL
      SELECT l.id, l.line, l.amount_cents, l.order_id, l.available_at, l.reverses_entry_id,
        l.created_at, l.root_id,
        CASE WHEN payouts_held.reason IS NOT NULL THEN 'held' ELSE alone.state END,
        CASE WHEN alone.state <> 'held' THEN payouts_held.reason
             WHEN ${hidden} THEN 'referral_check' ELSE alone.reason END,
        CASE WHEN alone.state <> 'held' THEN payouts_held.since
             WHEN ${hidden} THEN NULL ELSE alone.since END
      FROM unpaid l
      JOIN alone ON alone.id = l.root_id
      LEFT JOIN payouts_held ON alone.state IN ('cleared', 'reserved')
    )
  `;
}

/** A streamer's money by state. Together the states come to the balance of their account. */
export interface MoneyByState {
  pendingCents: bigint;
  /**
   * What the next payout comes to so far. Below zero after refunds of sales they were already paid
   * for: the next sales make up for it, and nothing is ever debited (T23).
   */
  clearedCents: bigint;
  heldCents: bigint;
  /** Always none once a payout reached them. */
  reservedCents: bigint;
  inPayoutCents: bigint;
  paidCents: bigint;
  /** What was taken back before it was paid out. Not part of the balance: it comes to nothing. */
  reversedCents: bigint;
}

export interface Balances extends MoneyByState {
  /** What `heldCents` waits for, the longest wait first. */
  holds: { reason: HeldReason; since: Date; cents: bigint }[];
  firstPayout: FirstPayout | null;
}

/** What some lines of `line_states` in one state come to: for the reversed ones, what they were. */
export const centsOf = (sql: Sql): Fragment => sql`
  coalesce(sum(amount_cents) FILTER (WHERE state <> 'reversed' OR (id = root_id AND amount_cents > 0)), 0)::text
`;

/** Sorts sums into the states that they are in. */
export function byState(rows: readonly { state: LineState; cents: string }[]): MoneyByState {
  const total = (state: LineState) =>
    rows.reduce((sum, row) => (row.state === state ? sum + BigInt(row.cents) : sum), 0n);
  return {
    pendingCents: total('pending'),
    clearedCents: total('cleared'),
    heldCents: total('held'),
    reservedCents: total('reserved'),
    inPayoutCents: total('in_payout'),
    paidCents: total('paid'),
    reversedCents: total('reversed'),
  };
}

export async function balances(sql: Sql, creatorId: string, now: Date): Promise<Balances> {
  const { lines, firstPayout } = await lineStates(sql, creatorId, now);
  const rows = await sql<
    { state: LineState; reason: HeldReason | null; since: Date | null; cents: string }[]
  >`
    WITH ${lines}
    SELECT state, held_for AS reason, min(held_since) AS since, ${centsOf(sql)} AS cents
    FROM line_states GROUP BY state, held_for ORDER BY since, reason
  `;
  return {
    ...byState(rows),
    holds: rows.flatMap(({ reason, since, cents }) =>
      reason && since ? [{ reason, since, cents: BigInt(cents) }] : [],
    ),
    firstPayout,
  };
}

/** What a payout at a cutoff would take (M2b.5). */
export interface PayableLines {
  /** The payout's amount, which its lines come to. 0n: there is no payout, and the balance stays. */
  amountCents: bigint;
  /** What the payout takes, reversals of earlier payouts included. None without a payout. */
  lines: { id: string; amountCents: bigint }[];
  /** Null once a payout reached them: T26 applies instead of T25. */
  firstPayout: FirstPayout | null;
  /** What has cleared, and what it takes. */
  clearedCents: bigint;
  minimumCents: bigint;
}

/**
 * The lines that a payout to a streamer takes at `cutoff` (plan 7.1): everything that has cleared,
 * pluses and minuses, if it comes to the minimum. Otherwise nothing, and the balance waits for the
 * next batch. So a payout is never negative, and a balance below zero is never collected.
 *
 * - The first one takes only sales that are 30 days old at the cutoff, from 3 different buyers (T25).
 *   A referral share counts with the sale that it comes from (Creator Terms 14.4).
 * - A closed account gets one last payout, however small, once its last sale has cleared and is 30 days
 *   old (30.5). What a hold keeps by then does not keep the rest back: it follows once it is let go. The
 *   same goes for one whose owner signed in again and has not agreed to the terms: they are not back
 *   (30.7).
 * - Nothing goes to an account whose suspension is under review, since that is a hold on all of it.
 *   Once the review is over it is paid like any other, whether it works again or not (27.10).
 *
 * Whether there are bank details to pay to is for the caller (`payout-batches.ts`). `asIfByHand`
 * tells what they would take if a founder had checked the sales by hand; `earlier` is for tests.
 */
export async function payableLines(
  sql: Sql,
  creatorId: string,
  cutoff: Date,
  options: { asIfByHand?: boolean; earlier?: readonly EarlierPayoutMinimums[] } = {},
): Promise<PayableLines> {
  const { asIfByHand = false, earlier = EARLIER_PAYOUT_MINIMUMS } = options;
  const { lines: states, firstPayout } = await lineStates(sql, creatorId, cutoff, { asIfByHand });
  const cleared = await sql<{ id: string; cents: string }[]>`
    WITH ${states} SELECT id, amount_cents::text AS cents FROM line_states
    WHERE state = 'cleared' ORDER BY id
  `;
  const lines = cleared.map(({ id, cents }) => ({ id, amountCents: BigInt(cents) }));
  const first = firstPayout !== null;
  const clearedCents = lines.reduce((sum, { amountCents }) => sum + amountCents, 0n);
  const [payee] = await sql<{ left: boolean }[]>`
    SELECT ${hasLeft(sql)} AS left FROM creators c WHERE c.id = ${creatorId}
  `;

  let minimumCents = BigInt(first ? terms.first_payout_min_cents : terms.payout_min_cents);
  let ready = true;
  if (payee?.left) {
    minimumCents = 1n;
    ready = !(await waitsForSales(sql, states, cutoff));
  }
  for (const { until, ...was } of earlier) {
    const old = BigInt(first ? was.firstPayoutMinCents : was.payoutMinCents);
    if (clearedCents < old || old >= minimumCents) continue;
    if (await hadReached(sql, creatorId, old, until)) minimumCents = old;
  }

  const pays = ready && clearedCents >= minimumCents;
  return {
    amountCents: pays ? clearedCents : 0n,
    lines: pays ? lines : [],
    firstPayout,
    clearedCents,
    minimumCents,
  };
}

/**
 * Whether a creator `c` has left, as far as their money goes: their account is closed, or they signed in
 * to it again and have not agreed to the terms since, without which nobody is back (Creator Terms 30.7).
 */
const hasLeft = (sql: Sql): Fragment => sql`(
  c.status = 'closed' OR (
    EXISTS (SELECT FROM creator_closures x WHERE x.creator_id = c.id AND x.reopened_at IS NOT NULL)
    AND NOT EXISTS (
      SELECT FROM terms_acceptances t WHERE t.user_id = c.user_id AND t.document = 'creator')
  )
)`;

/** Whether a closed account's last payout has to wait: for a sale to clear, or to be 30 days old. */
async function waitsForSales(sql: Sql, states: Fragment, cutoff: Date): Promise<boolean> {
  const oldEnough = new Date(cutoff.getTime() - terms.first_payout_min_age_days * DAY_MS);
  const waiting = await sql`
    WITH ${states} SELECT FROM line_states s JOIN orders o ON o.id = s.order_id
    WHERE s.state IN ('pending', 'reserved')
      OR (s.state = 'cleared' AND s.amount_cents > 0 AND o.paid_at > ${oldEnough})
    LIMIT 1
  `;
  return waiting.length > 0;
}

/**
 * Whether a streamer's cleared balance came to `cents` at `then`, when a minimum was raised, and no
 * payout was made since: then the old minimum still applies (Creator Terms 29.6). What was held or
 * reserved at the time counts too, so a doubt is decided in the streamer's favour. A payout is made
 * when a founder approves its batch.
 */
async function hadReached(
  sql: Sql,
  creatorId: string,
  cents: bigint,
  then: Date,
): Promise<boolean> {
  const [row] = await sql<{ reached: boolean }[]>`
    SELECT coalesce(sum(e.amount_cents), 0) >= ${cents.toString()}::bigint AND NOT EXISTS (
      SELECT FROM payouts p JOIN payout_batches b ON b.id = p.batch_id
      WHERE p.creator_id = ${creatorId} AND b.approved_at > ${then} AND p.status <> 'failed'
    ) AS reached
    FROM ledger_entries e
    WHERE e.account_type = 'creator' AND e.account_id = ${creatorId}
      AND e.available_at <= ${then} AND e.created_at <= ${then}
      AND NOT EXISTS (
        SELECT FROM payout_items i
        JOIN payouts p ON p.id = i.payout_id JOIN payout_batches b ON b.id = p.batch_id
        WHERE i.ledger_entry_id = e.id AND b.approved_at <= ${then}
          AND (i.released_at IS NULL OR i.released_at > ${then})
      )
  `;
  return row?.reached ?? false;
}

/**
 * Of the creators `c`, those whose first payout a founder may let go without 3 different buyers by
 * now: 90 days after their first sale cleared (Creator Terms 14.7), or once they have left (30.5).
 */
export const mayGoByHand = (sql: Sql, now: Date): Fragment => sql`(
  ${hasLeft(sql)} OR EXISTS (
    SELECT FROM ledger_entries e
    WHERE e.account_type = 'creator' AND e.account_id = c.id
      AND e.line IN ('commission', 'referral')
      AND e.available_at <= ${new Date(now.getTime() - BUYERS_BY_HAND_AFTER_DAYS * DAY_MS)}
      -- One that was refunded inside its window never cleared, unless the refund failed.
      AND NOT EXISTS (
        SELECT FROM ledger_entries r
        WHERE r.reverses_entry_id = e.id AND r.available_at <= e.available_at
          AND NOT EXISTS (SELECT FROM ledger_entries b WHERE b.reverses_entry_id = r.id)
      )
  )
)`;

/**
 * A founder checked a streamer's sales by hand and lets their first payout go without 3 different
 * buyers, once that is allowed (`mayGoByHand`). Everything else about the first payout still applies.
 */
export async function acceptFewBuyers(
  tx: postgres.TransactionSql,
  { creatorId, founderId, now }: { creatorId: string; founderId: string; now: Date },
): Promise<'accepted' | 'accepted_before' | 'too_early'> {
  const [payee] = await tx<{ before: boolean; ready: boolean }[]>`
    SELECT EXISTS (
        SELECT FROM hold_events WHERE creator_id = c.id AND reason = ${BUYERS_BY_HAND}
      ) AS before,
      ${mayGoByHand(tx, now)} AS ready
    FROM creators c WHERE c.id = ${creatorId} FOR UPDATE
  `;
  if (!payee) throw new Error('no such creator');
  if (payee.before) return 'accepted_before';
  if (!payee.ready) return 'too_early';
  await tx`
    INSERT INTO hold_events (creator_id, action, reason, actor, created_at)
    VALUES (${creatorId}, 'release', ${BUYERS_BY_HAND}, ${`founder:${founderId}`}, ${now})
  `;
  return 'accepted';
}
