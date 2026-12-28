import type postgres from 'postgres';

import { unpostedFees } from './disputes';
import {
  insertEntryGroup,
  unusedKey,
  type LedgerAccountType,
  type LedgerGroupKind,
  type LedgerLineName,
  type NewLedgerLine,
} from './ledger';
import { saleMoney, type MoneyOut } from './refunds';
import { orderToShare, recordFirstSale, shareOut } from './sale';

/** What the ledger did because the money of a sale went somewhere else. */
export type SaleMove =
  /** Its buyer has all of it again, so nobody earned anything. */
  | 'taken_back'
  /** The money is with us again after all: everybody has what they had. */
  | 'put_back';

/** A line that was posted for an order, with what is left of it. */
interface Standing {
  id: string;
  /** The kind of posting it came with. */
  kind: LedgerGroupKind;
  line: LedgerLineName;
  accountType: LedgerAccountType;
  accountId: string | null;
  cents: string;
  availableAt: Date;
}

/** How a sale is taken back, and put back, by what the money went with: the kinds and their keys. */
const BY = {
  refund: {
    takes: { kind: 'refund', key: (id: string) => `refund:${id}` },
    puts: { kind: 'refund_failed', key: (id: string) => `refund:${id}:failed` },
  },
  dispute: {
    takes: { kind: 'dispute_withdrawn', key: (id: string) => `dispute:${id}:withdrawn` },
    puts: { kind: 'dispute_reinstated', key: (id: string) => `dispute:${id}:reinstated` },
  },
} as const;

/** The refund or the dispute that a posting is about, by its ID at Stripe. */
type Cause = Pick<MoneyOut, 'by' | 'id'>;

/**
 * Brings the sale of an order to where its money is (plan 5.5). Once all of it is back with the
 * buyer, by refunds or since the bank took it for a dispute, every line that still stands gets a
 * reversal that points at it, and the card fee, which Stripe keeps, is the company's. Nobody else pays
 * for it (AT-15). If the money comes back to us, the same is put back line for line (AT-07, AT-08). A
 * part that went back changes nothing here (P4).
 *
 * In the caller's transaction, which holds the order; its sale is posted, or there was nothing to
 * share. What there is to do follows from our rows and from the ledger, so a repeat does nothing.
 */
export async function followMoneyBack(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<SaleMove | null> {
  const { state, out } = await saleMoney(tx, orderId);
  const taken = await takenBack(tx, orderId);
  // Named after what brought the last of it there.
  const last = out.at(-1);
  if (state === 'back' && last && !taken) {
    await takeBack(tx, orderId, last, now);
    return 'taken_back';
  }
  if (state !== 'back' && taken) {
    await putBack(tx, orderId, taken, now);
    return 'put_back';
  }
  return null;
}

/** The posting that took an order's sale back, unless that was put back since. */
async function takenBack(
  tx: postgres.TransactionSql,
  orderId: string,
): Promise<(Cause & { groupId: string }) | null> {
  // Each of them has the card fee, if only of 0 cents, and whatever puts one back has its negation.
  const [group] = await tx<{ groupId: string; key: string; kind: string }[]>`
    SELECT g.id AS "groupId", g.idempotency_key AS key, g.kind
    FROM ledger_entry_groups g
    JOIN ledger_entries fee ON fee.entry_group_id = g.id AND fee.line = 'unreturned_fee'
    WHERE g.order_id = ${orderId} AND g.kind IN ('refund', 'dispute_withdrawn')
      AND NOT EXISTS (SELECT 1 FROM ledger_entries back WHERE back.reverses_entry_id = fee.id)
  `;
  if (!group) return null;
  const [, id = ''] = group.key.split(':');
  return { groupId: group.groupId, by: group.kind === 'refund' ? 'refund' : 'dispute', id };
}

async function takeBack(
  tx: postgres.TransactionSql,
  orderId: string,
  { by, id }: Cause,
  now: Date,
): Promise<void> {
  const lines: NewLedgerLine[] = [];
  for (const standing of await standingLines(tx, orderId)) {
    lines.push(await reversalOf(tx, standing, now));
  }
  const [order] = await tx<{ fee: string }[]>`
    SELECT fee_cents AS fee FROM orders WHERE id = ${orderId}
  `;
  lines.push({
    accountType: 'company_cost',
    line: 'unreturned_fee',
    amountCents: -BigInt(order?.fee ?? 0),
    availableAt: now,
  });
  // What Stripe took for the dispute itself comes with it.
  if (by === 'dispute') lines.push(...(await unpostedFees(tx, orderId, id, now)));
  const { kind, key } = BY[by].takes;
  await insertEntryGroup(tx, { key: await unusedKey(tx, key(id)), kind, orderId, lines });
}

/**
 * Puts back what `taken` took, each line on the account it left: the company gets back an inviter's
 * share that it had borne, and what Stripe gives back of its own fees. Then the sale is as it was,
 * except for what a founder or a check has found out about it since.
 */
async function putBack(
  tx: postgres.TransactionSql,
  orderId: string,
  { by, id, groupId }: Cause & { groupId: string },
  now: Date,
): Promise<void> {
  const taken = await tx<Omit<Standing, 'kind'>[]>`
    SELECT id, line, account_type AS "accountType", account_id AS "accountId",
      ledger_line_remaining(id) AS cents, available_at AS "availableAt"
    FROM ledger_entries
    WHERE entry_group_id = ${groupId} AND line NOT IN ('dispute_fee', 'dispute_fee_returned')
    ORDER BY position
  `;
  const lines = taken.map((line) => ({ ...negationOf(line, now), line: line.line }));
  if (by === 'dispute') lines.push(...(await unpostedFees(tx, orderId, id, now)));
  const { kind, key } = BY[by].puts;
  await insertEntryGroup(tx, { key: await unusedKey(tx, key(id)), kind, orderId, lines });
  if (!(await shareAnew(tx, orderId, now))) await moveOwnPurchase(tx, orderId, now);
  await moveVoidedShare(tx, orderId, now);
}

/**
 * Shares the money of an order out anew, once a founder has corrected whose sale it is (Creator Terms
 * 8.4, 8.6, 28.4): whatever stands of it is reversed, and everybody gets what is theirs by the order's
 * attribution. The streamer's part counts from now on, or from when the sale would have cleared.
 *
 * A launch boost that the sale had comes back with it, since its slot was never given to another one.
 * And an inviter who was paid their share, and kept it when the sale was taken from the streamer, has it
 * already: the company, which bore that, gets it back.
 *
 * In the caller's transaction, which holds the order. False when there is nothing to do: no founder has
 * said anything, the ledger says the same as they do, or the money is with the buyer. When it comes
 * back from there, this is asked again.
 */
export async function shareAnew(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<boolean> {
  const [corrected] = await tx`SELECT 1 FROM order_corrections WHERE order_id = ${orderId} LIMIT 1`;
  if (!corrected) return false;
  const standing = await standingLines(tx, orderId);
  const order = await orderToShare(tx, orderId);
  const credited = order.attribution === 'credited';
  const earned = standing.some(({ line }) => line === 'commission');
  if (standing.length === 0 || order.nCents === null || earned === credited) return false;
  const lines: NewLedgerLine[] = [];
  for (const line of standing) lines.push(await reversalOf(tx, line, now));

  const shared = await shareOut(tx, order, BigInt(order.nCents));
  if (!shared) throw new Error(`nothing to share of order ${orderId}`);
  const [boost] = await tx<{ cents: string }[]>`
    SELECT l.amount_cents AS cents
    FROM creator_boosts b JOIN ledger_entries l ON l.entry_group_id = b.entry_group_id
    WHERE b.order_id = ${orderId} AND l.line = 'boost'
  `;
  const boosted = credited ? BigInt(boost?.cents ?? 0) : 0n;
  const reversals = lines.length;
  const kept = await borneShare(tx, orderId);
  for (const { sourceIndex, ...share } of shared.lines) {
    if (kept && share.line === 'referral' && share.accountId === kept.inviterId) {
      lines.push({ ...negationOf(kept, now), line: 'referrer_absorbed' });
      continue;
    }
    const taken = share.line === 'publisher_share' ? boosted : 0n;
    lines.push({
      ...share,
      amountCents: share.amountCents - taken,
      availableAt: later(share.availableAt, now),
      ...(sourceIndex === undefined ? {} : { sourceIndex: reversals + sourceIndex }),
    });
  }
  if (boosted > 0n && shared.creatorId) {
    lines.push({
      ...{ accountType: 'creator', accountId: shared.creatorId, line: 'boost' },
      ...{ amountCents: boosted, availableAt: now },
    });
  }
  const key = await unusedKey(tx, `correction:${orderId}`);
  await insertEntryGroup(tx, { key, kind: 'correction', orderId, lines });
  if (shared.creatorId) await recordFirstSale(tx, shared.creatorId, order.paidAt);
  return true;
}

/** A line with which the company bears an inviter's share in an order, or what is left of it. */
interface Borne extends Omit<Standing, 'kind' | 'line'> {
  groupId: string;
  shareId: string;
  inviterId: string;
}

/** What the company bears of an inviter's share in an order; null for nothing. */
async function borneShare(tx: postgres.TransactionSql, orderId: string): Promise<Borne | null> {
  const [borne] = await tx<Borne[]>`
    SELECT borne.id, borne.account_type AS "accountType", borne.account_id AS "accountId",
      ledger_line_remaining(borne.id) AS cents, borne.available_at AS "availableAt",
      borne.entry_group_id AS "groupId", share.id AS "shareId", share.account_id AS "inviterId"
    FROM ledger_entries share JOIN ledger_entries borne ON borne.reverses_entry_id = share.id
    WHERE share.order_id = ${orderId} AND share.line = 'referral'
      AND borne.line = 'referrer_absorbed' AND ledger_line_remaining(borne.id) <> 0
  `;
  return borne ?? null;
}

/**
 * Moves what a streamer and their inviter earned on an order that turned out to be the streamer's
 * own purchase: the commission to the publisher, the share to the platform, and the boost back where
 * it came from (plan 13, 5.2). In the caller's transaction, which holds the order. False when nobody
 * earns anything on it.
 */
export async function moveOwnPurchase(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<boolean> {
  const [order] = await tx<{ attribution: string; publisherId: string }[]>`
    SELECT o.attribution, g.publisher_id AS "publisherId"
    FROM orders o JOIN games g ON g.id = o.game_id WHERE o.id = ${orderId}
  `;
  if (order?.attribution !== 'self_purchase') return false;
  const earned = (await standingLines(tx, orderId)).filter(
    ({ kind, line }) => kind === 'boost' || line === 'commission' || line === 'referral',
  );
  if (earned.length === 0) return false;
  const lines: NewLedgerLine[] = [];
  for (const line of earned) lines.push(await reversalOf(tx, line, now));
  const gets = {
    commission: { accountType: 'publisher', accountId: order.publisherId, line: 'publisher_share' },
    referral: { accountType: 'platform', line: 'platform_share' },
  } as const;
  for (const { line, cents, availableAt } of earned) {
    if (line !== 'commission' && line !== 'referral') continue;
    lines.push({
      ...gets[line],
      amountCents: BigInt(cents),
      availableAt: later(availableAt, now),
    });
  }
  await insertEntryGroup(tx, {
    key: `reattribution:${orderId}`,
    kind: 'reattribution',
    orderId,
    lines,
  });
  return true;
}

/**
 * Moves an inviter's share of an order to the platform once a founder has voided the invitation, as
 * long as it was not paid out (12.3, P33). In the caller's transaction, which holds the order. False
 * when there is nothing to move.
 */
export async function moveVoidedShare(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<boolean> {
  const share = (await standingLines(tx, orderId)).find(({ line }) => line === 'referral');
  if (!share || (await wasPaid(tx, share.id)) || !(await isVoided(tx, share.id))) return false;
  await insertEntryGroup(tx, {
    key: `void:${orderId}`,
    kind: 'void',
    orderId,
    lines: [
      { ...negationOf(share, now), line: 'void_transfer' },
      {
        ...{ accountType: 'platform', line: 'void_transfer' },
        ...{ amountCents: BigInt(share.cents), availableAt: later(share.availableAt, now) },
      },
    ],
  });
  return true;
}

/** Whether a founder has voided the invitation that a share comes from. Till we end, nobody else does. */
async function isVoided(tx: postgres.TransactionSql, shareId: string): Promise<boolean> {
  const [sale] = await tx<{ recruit: string }[]>`
    SELECT s.account_id AS recruit
    FROM ledger_entries e JOIN ledger_entries s ON s.id = e.source_entry_id WHERE e.id = ${shareId}
  `;
  const recruit = sale?.recruit ?? '';
  // A founder may be voiding it at this moment, under the same lock.
  await tx`SELECT pg_advisory_xact_lock(hashtextextended('referral:' || ${recruit}::text, 0))`;
  const [voided] = await tx`SELECT 1 FROM referral_voids WHERE referred_creator_id = ${recruit}`;
  return voided !== undefined;
}

/**
 * Takes a share from an inviter whose invitation a founder has voided, though the company bears it: its
 * sale was taken back while the payout with it was at the bank, and that payout came back since. So the
 * share is on their account, not paid, and nothing is left of its line for `moveVoidedShare`. It is not
 * theirs any more (36.24), and the company gets back what it bore.
 *
 * A sale whose money went back is entered anew for that. What a founder or a check took back stays so, and
 * the void has both lines (0290). In the caller's transaction, which holds the order. False when there is
 * nothing to do.
 */
export async function takeBorneShare(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<boolean> {
  const borne = await borneShare(tx, orderId);
  if (!borne || (await wasPaid(tx, borne.shareId)) || !(await isVoided(tx, borne.shareId))) {
    return false;
  }
  const taken = await takenBack(tx, orderId);
  if (taken?.groupId === borne.groupId) {
    await enterAnew(tx, orderId, taken, now);
    return true;
  }
  const given = { ...negationOf(borne, now), line: 'referrer_absorbed' } as const;
  const { shareId: reversesEntryId, inviterId: accountId, availableAt } = borne;
  await insertEntryGroup(tx, {
    key: `void:${orderId}`,
    kind: 'void',
    orderId,
    lines: [
      given,
      {
        ...{ accountType: 'creator', accountId, line: 'void_transfer', reversesEntryId },
        ...{ amountCents: -given.amountCents, availableAt: later(availableAt, now) },
      },
    ],
  });
  return true;
}

/**
 * An inviter was paid their share of a sale after all, though the books said that the payout with it had
 * failed (`markPayoutArrived`). If the sale was refunded or disputed after the bank's file was made, the
 * share was taken from them. It is theirs to keep, and the company bears it (T23, P4; Creator Terms 36.26):
 * so the sale is entered anew. One that was taken back before that was not paid yet, and stays theirs to
 * bear. In the caller's transaction, which holds the order. False when there is nothing to do.
 */
export async function bearPaidShare(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<boolean> {
  const taken = await takenBack(tx, orderId);
  if (!taken) return false;
  // `takeBack` dates the card fee by the clock that the file goes by, and `created_at` is the database's.
  const [share] = await tx`
    SELECT 1 FROM ledger_entries line
    JOIN ledger_entries fee ON fee.entry_group_id = line.entry_group_id AND fee.line = 'unreturned_fee'
    JOIN payout_items i ON i.ledger_entry_id = line.reverses_entry_id AND i.released_at IS NULL
    JOIN payouts p ON p.id = i.payout_id AND p.status IN ('exported', 'paid')
    WHERE line.entry_group_id = ${taken.groupId} AND line.line = 'referral_reversal'
      AND line.amount_cents <> 0 AND fee.available_at >= p.exported_at
  `;
  if (!share) return false;
  await enterAnew(tx, orderId, taken, now);
  return true;
}

/**
 * Puts a sale back and takes it back again at once, with its money where it was: each of its lines falls to
 * whoever has to bear it by now. No refund failed and no dispute was won, and whoever reads of it is told
 * neither (`enteredAnew`).
 */
async function enterAnew(
  tx: postgres.TransactionSql,
  orderId: string,
  taken: Cause & { groupId: string },
  now: Date,
): Promise<void> {
  await putBack(tx, orderId, taken, now);
  await followMoneyBack(tx, orderId, now);
}

/** What is left of an order's sale and all that was posted on top of it, in the order it came. */
const standingLines = (tx: postgres.TransactionSql, orderId: string) => tx<Standing[]>`
  SELECT e.id, g.kind, e.line, e.account_type AS "accountType", e.account_id AS "accountId",
    left_over.remaining AS cents, e.available_at AS "availableAt"
  FROM ledger_order_originals(${orderId}) left_over
  JOIN ledger_entries e ON e.id = left_over.entry_id
  JOIN ledger_entry_groups g ON g.id = e.entry_group_id
  WHERE left_over.remaining <> 0
  ORDER BY e.entry_group_id, e.position
`;

const later = (a: Date, b: Date) => (a > b ? a : b);

/**
 * What takes away what is left of a line, on the same account. It counts from now on, or from when
 * the line itself would have: a refund within the window comes to nothing while both still wait (5.5).
 */
const negationOf = (
  { id, accountType, accountId, cents, availableAt }: Omit<Standing, 'kind' | 'line'>,
  now: Date,
): Omit<NewLedgerLine, 'line'> => ({
  accountType,
  ...(accountId === null ? {} : { accountId }),
  amountCents: -BigInt(cents),
  availableAt: later(availableAt, now),
  reversesEntryId: id,
});

/** The line that takes back what is left of another, from whoever has to bear it. */
async function reversalOf(
  tx: postgres.TransactionSql,
  standing: Standing,
  now: Date,
): Promise<NewLedgerLine> {
  const negation = negationOf(standing, now);
  if (standing.line !== 'referral') return { ...negation, line: 'reversal' };
  if (!(await wasPaid(tx, standing.id))) return { ...negation, line: 'referral_reversal' };
  // The inviter keeps what they were paid, and the company bears it (T23, P4).
  const { accountId: _inviter, ...rest } = negation;
  return { ...rest, accountType: 'company_cost', line: 'referrer_absorbed' };
}

/** Whether a line went out with a payout, or is in a file that the bank has. That stays so till we end. */
async function wasPaid(tx: postgres.TransactionSql, entryId: string): Promise<boolean> {
  const [payout] = await tx<{ status: string }[]>`
    SELECT p.status FROM payout_items i JOIN payouts p ON p.id = i.payout_id
    WHERE i.ledger_entry_id = ${entryId} AND i.released_at IS NULL FOR SHARE OF p
  `;
  return payout?.status === 'exported' || payout?.status === 'paid';
}
