import { randomUUID } from 'node:crypto';

import { estimatedCardFee } from '@sp/config';
import { boostTopUp, type AllocationLine } from '@sp/ledger';
import type postgres from 'postgres';

import { lineStates } from './balances';
import { seedOrder, type OrderToSeed, type SeededOrder } from './fixtures';
import { insertEntryGroup, type NewLedgerLine, type StoredLedgerLine } from './ledger';
import { settleOrder } from './settlement';
import type { TakenBackBy } from './shown-money';

/**
 * A streamer's money for tests and local runs, of every package, at the times that the caller says.
 * A sale is settled by what settles every order. Nothing that runs in production imports this, and
 * it takes a superuser: only one can say when a line of the ledger was written.
 */

const DAY_MS = 86_400_000;

export interface SaleToSeed extends Omit<OrderToSeed, 'status' | 'attribution' | 'feeCents'> {
  /** The code of the streamer whose sale it is. */
  code: string;
  /** When it was paid. */
  at: Date;
  /** What Stripe took for the card; the plan's estimate (5.4) unless said. */
  feeCents?: bigint;
}

export interface SeededSale extends SeededOrder {
  at: Date;
}

/** A sale with a streamer's code, with its lines in the ledger from the moment it was paid. */
export async function seedSale(
  sql: postgres.Sql,
  { feeCents, ...order }: SaleToSeed,
): Promise<SeededSale> {
  const { at } = order;
  const seeded = await seedOrder(sql, { ...order, attribution: null });
  const [paid] = await sql<{ total: string }[]>`
    SELECT total_cents::text AS total FROM orders WHERE id = ${seeded.orderId}
  `;
  const amount = BigInt(paid?.total ?? '0');
  const fee = feeCents ?? estimatedCardFee(amount);
  const { sale } = await settleOrder({ sql, clock: () => at }, seeded.orderId, {
    ...{ id: seeded.chargeId ?? '', status: 'succeeded', amountCents: amount, currency: 'usd' },
    ...{ createdAt: at, riskLevel: 'normal', cardFingerprint: null },
    transaction: {
      ...{ id: `txn_of_${seeded.orderId}`, type: 'charge', reportingCategory: 'charge' },
      ...{ amount, fee, net: amount - fee, currency: 'usd', exchangeRate: null },
      fees: [{ type: 'stripe_fee', description: 'Stripe processing fees', amount: fee }],
      ...{ sourceId: seeded.chargeId, createdAt: at },
    },
  });
  if (sale !== 'posted') throw new Error('the sale was not posted');
  await written(sql, seeded.orderId, 'sale', at);
  return { ...seeded, at };
}

/** Says when the lines of an order's group were written. */
async function written(sql: postgres.Sql, orderId: string, kind: string, at: Date): Promise<void> {
  await sql.begin(async (tx) => {
    // The ledger's own rules hold for everybody else: its lines are never changed.
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      UPDATE ledger_entries SET created_at = ${at} WHERE entry_group_id IN (
        SELECT id FROM ledger_entry_groups WHERE order_id = ${orderId} AND kind = ${kind}
      )
    `;
  });
}

/** The launch boost of a sale that has cleared (plan 5.3), `at` the end of its refund window. */
export async function seedBoost(sql: postgres.Sql, sale: SeededSale): Promise<void> {
  const { orderId, snapshot } = sale;
  const at = new Date(sale.at.getTime() + snapshot.refundWindowDays * DAY_MS);
  await sql.begin(async (tx) => {
    const lines = await tx<(AllocationLine & { cents: string; accountId: string | null })[]>`
      SELECT e.account_type AS account, e.line, e.amount_cents::text AS cents,
        e.account_id AS "accountId"
      FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
      WHERE g.order_id = ${orderId} AND g.kind = 'sale' ORDER BY e.position
    `;
    const posted = lines.map((line) => ({
      ...line,
      amount: BigInt(line.cents),
      // An inviter's share is a line of a creator's account too.
      account: line.line === 'referral' ? ('referrer' as const) : line.account,
    }));
    const n = posted.reduce((sum, { amount }) => sum + amount, 0n);
    const of = (account: string) => posted.find((line) => line.account === account)?.accountId;
    const creatorId = of('creator');
    const { groupId } = await insertEntryGroup(tx, {
      key: `boost:${orderId}`,
      kind: 'boost',
      orderId,
      lines: boostTopUp(n, posted, snapshot.rates).map(({ account, line, amount }) => ({
        accountType: account === 'publisher' ? 'publisher' : 'creator',
        accountId: of(account) ?? '',
        line,
        amountCents: amount,
        availableAt: at,
      })),
    });
    await tx`
      INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
      SELECT ${creatorId ?? ''}, count(*) + 1, ${orderId}, ${groupId} FROM creator_boosts
      WHERE creator_id = ${creatorId ?? ''}
    `;
  });
  await written(sql, orderId, 'boost', at);
}

/** Why what was taken back is given back after all (plan 5.5, 13). */
export type GivenBack = 'refund_failed' | 'dispute_reinstated';

/**
 * Takes back what a sale brought everybody, in full. An inviter who was paid their share of it keeps
 * it (T23). A purchase that turns out to be the streamer's own (`reattribution`) is only taken back
 * from the streamer and their inviter, and goes to the publisher and to us. Gives the lines it wrote.
 */
export async function seedTakenBack(
  sql: postgres.Sql,
  { orderId, gameId }: Pick<SeededSale, 'orderId' | 'gameId'>,
  why: TakenBackBy,
  at: Date,
): Promise<StoredLedgerLine[]> {
  const { entries } = await sql.begin(async (tx) => {
    const standing = await tx<
      (Pick<StoredLedgerLine, 'id' | 'accountType' | 'accountId' | 'line' | 'availableAt'> & {
        remaining: string;
        kind: string;
        out: boolean;
      })[]
    >`
      SELECT e.id, e.account_type AS "accountType", e.account_id AS "accountId", e.line, g.kind,
        e.available_at AS "availableAt", x.remaining::text, EXISTS (
          SELECT FROM payout_items i JOIN payouts p ON p.id = i.payout_id
          WHERE i.ledger_entry_id = e.id AND p.status IN ('exported', 'paid')
        ) AS out
      FROM ledger_order_originals(${orderId}) x
      JOIN ledger_entries e ON e.id = x.entry_id JOIN ledger_entry_groups g ON g.id = e.entry_group_id
      WHERE x.remaining <> 0 ORDER BY e.created_at, e.position
    `;
    const own = why === 'reattribution';
    const taken = own
      ? standing.filter((line) => line.accountType === 'creator' || line.kind === 'boost')
      : standing;
    const lines = taken.map((line): NewLedgerLine => {
      const absorbed = line.line === 'referral' && line.out;
      return {
        accountType: absorbed ? 'company_cost' : line.accountType,
        ...(line.accountId && !absorbed ? { accountId: line.accountId } : {}),
        line: absorbed
          ? 'referrer_absorbed'
          : line.line === 'referral'
            ? 'referral_reversal'
            : 'reversal',
        amountCents: -BigInt(line.remaining),
        // A reversal never clears before the line that it takes back.
        availableAt: later(at, line.availableAt),
        reversesEntryId: line.id,
      };
    });
    if (own) {
      await tx`
        UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}'
        WHERE id = ${orderId}
      `;
      const [game] = await tx<{ publisher: string }[]>`
        SELECT publisher_id AS publisher FROM games WHERE id = ${gameId}
      `;
      for (const { line, remaining, availableAt } of taken) {
        if (line !== 'commission' && line !== 'referral') continue;
        lines.push({
          ...(line === 'commission'
            ? {
                accountType: 'publisher',
                accountId: game?.publisher ?? '',
                line: 'publisher_share',
              }
            : { accountType: 'platform', line: 'platform_share' }),
          amountCents: BigInt(remaining),
          availableAt,
        });
      }
    }
    const key = own ? `reattribution:${orderId}` : `${why}:${randomUUID()}`;
    return insertEntryGroup(tx, { key, kind: why, orderId, lines });
  });
  await written(sql, orderId, why, at);
  return entries;
}

/** Puts back what `taken` took: the refund did not go through, or we won the dispute. */
export async function seedGivenBack(
  sql: postgres.Sql,
  { orderId }: Pick<SeededSale, 'orderId'>,
  why: GivenBack,
  taken: readonly StoredLedgerLine[],
  at: Date,
): Promise<StoredLedgerLine[]> {
  const { entries } = await sql.begin((tx) =>
    insertEntryGroup(tx, {
      key: `${why}:${randomUUID()}`,
      kind: why,
      orderId,
      lines: taken.map((line) => ({
        accountType: line.accountType,
        ...(line.accountId ? { accountId: line.accountId } : {}),
        line: line.line,
        amountCents: -line.amountCents,
        availableAt: later(at, line.availableAt),
        reversesEntryId: line.id,
      })),
    }),
  );
  await written(sql, orderId, why, at);
  return entries;
}

const later = (a: Date, b: Date): Date => (a > b ? a : b);

export interface PayoutToSeed {
  creatorId: string;
  /** The month of its batch, as its first day; one month has one batch. */
  period: string;
  /** When the batch was prepared: it takes what had cleared by then. */
  at: Date;
  /** How far it has come; `paid` unless said. */
  to?: 'draft' | 'approved' | 'paid';
  /** The founder who approves it, by their account; a new one unless said. */
  approvedBy?: string;
  paidAt?: Date;
  bankReference?: string;
}

/**
 * Pays a streamer what had cleared, in a batch of its own (plan 7.2). With nothing to pay, the month
 * has its batch all the same.
 */
export async function seedPayout(sql: postgres.Sql, payout: PayoutToSeed): Promise<void> {
  const { creatorId, period, at, to = 'paid', approvedBy } = payout;
  const { paidAt = at, bankReference = 'SP-TEST' } = payout;
  const { lines } = await lineStates(sql, creatorId, at);
  const cleared = await sql<{ id: string; cents: string }[]>`
    WITH ${lines} SELECT id, amount_cents::text AS cents FROM line_states
    WHERE state = 'cleared' AND created_at <= ${at}
  `;
  const total = cleared.reduce((sum, { cents }) => sum + BigInt(cents), 0n);
  await sql.begin(async (tx) => {
    const [batch] = await tx<{ id: string }[]>`
      INSERT INTO payout_batches (period, created_at) VALUES (${period}, ${at}) RETURNING id
    `;
    if (total <= 0n) return;
    const [profile] = await tx<{ id: string }[]>`
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version,
        account_hmac, hmac_key_version, payout_name, country, verified_at, sanctions_checked_at)
      SELECT ${creatorId}, coalesce(max(version), 0) + 1, ${Buffer.alloc(48, 5)}, 1,
        ${'f'.repeat(64)}, 1, 'Test Payee', 'SE', ${at}, ${at}
      FROM payout_profiles WHERE creator_id = ${creatorId}
      RETURNING id
    `;
    const [paid] = await tx<{ id: string }[]>`
      INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
      VALUES (${batch?.id ?? ''}, ${creatorId}, ${profile?.id ?? ''}, ${total.toString()})
      RETURNING id
    `;
    await tx`
      INSERT INTO payout_items (payout_id, ledger_entry_id)
      SELECT ${paid?.id ?? ''}, unnest(${cleared.map(({ id }) => id)}::uuid[])
    `;
    if (to === 'draft') return;
    await tx`
      UPDATE payout_batches SET status = 'approved', approved_at = ${at},
        approved_by = ${approvedBy ?? (await newFounder(tx))}
      WHERE id = ${batch?.id ?? ''}
    `;
    if (to === 'approved') return;
    await tx`UPDATE payouts SET status = 'exported' WHERE id = ${paid?.id ?? ''}`;
    await tx`
      UPDATE payout_batches SET status = 'exported', exported_at = ${at}, file_sha256 = ${'e'.repeat(64)}
      WHERE id = ${batch?.id ?? ''}
    `;
    await tx`
      UPDATE payouts SET status = 'paid', paid_at = ${paidAt}, bank_reference = ${bankReference}
      WHERE id = ${paid?.id ?? ''}
    `;
  });
}

async function newFounder(tx: postgres.TransactionSql): Promise<string> {
  const email = `payer.${randomUUID()}@group.test`;
  const [user] = await tx<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
  `;
  await tx`INSERT INTO founders (user_id) VALUES (${user?.id ?? ''})`;
  return user?.id ?? '';
}
