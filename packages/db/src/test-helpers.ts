import { randomUUID } from 'node:crypto';

import { snapshot } from '@sp/config';
import {
  newOrderSnapshot,
  orderSnapshotJson,
  type ChargeFacts,
  type StripeFeeFacts,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, type TestDatabase, useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import { beforeAll } from 'vitest';

import type { SeededOrder } from './fixtures';
import { migrate } from './migrate';
import type { NewRelease } from './releases';

/** The calling test file's own database, with every migration applied before its tests. */
export function useMigratedDatabase(): TestDatabase {
  const db = useTestDatabase();
  beforeAll(async () => {
    await migrate(db.url);
  }, DATABASE_HOOK_TIMEOUT_MS);
  return db;
}

/** Runs `body` as the application role inside a transaction that is always rolled back. */
export async function asApp<T>(
  sql: postgres.Sql,
  body: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  let result: T | undefined;
  const rollback = new Error('rollback');
  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE sp_app`;
      result = await body(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result as T;
}

/**
 * Starts `actions` at the same moment, whatever the machine is doing: `hold` takes a lock that each
 * of them needs, and lets go once they all wait for one. Gives the result of each, in order.
 */
export async function atOnce<T>(
  sql: postgres.Sql,
  hold: (tx: postgres.TransactionSql) => Promise<unknown>,
  actions: readonly (() => Promise<T>)[],
): Promise<T[]> {
  let settled = 0;
  let results: Promise<T>[] = [];
  await sql.begin(async (tx) => {
    await hold(tx);
    results = actions.map((act) => act());
    const count = () => (settled += 1);
    for (const result of results) result.then(count, count);
    for (;;) {
      const [found] = await sql<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      if ((found?.waiting ?? 0) + settled >= actions.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
  return Promise.all(results);
}

/** Resolves once something (or `many`) in this test's database waits for a lock somebody holds. */
export async function someoneWaits(sql: postgres.Sql, many = 1): Promise<void> {
  const waiting = () => sql`
    SELECT 1 FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'
  `;
  while ((await waiting()).length < many) await new Promise((next) => setTimeout(next, 5));
}

/** The tables that hold one of these words anywhere, in the order of their names. */
export async function tablesHolding(
  sql: postgres.Sql,
  words: readonly string[],
): Promise<string[]> {
  const tables = await sql<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1
  `;
  const found: string[] = [];
  for (const { name } of tables) {
    const [row] = await sql`
      SELECT 1 FROM ${sql(name)} t WHERE EXISTS (
        SELECT FROM unnest(${[...words]}::text[]) word WHERE position(word IN t::text) > 0
      ) LIMIT 1
    `;
    if (row) found.push(name);
  }
  return found;
}

/** Inserts a user and a creator who has agreed to the terms, returning their IDs. */
export async function seedCreator(
  sql: postgres.Sql | postgres.TransactionSql,
  handle: string,
): Promise<{ userId: string; creatorId: string }> {
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    VALUES (${`${handle}@example.com`}, ${`${handle}@example.com`})
    RETURNING id
  `;
  const [creator] = await sql<{ id: string }[]>`
    INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${handle}) RETURNING id
  `;
  await sql`
    INSERT INTO terms_acceptances (user_id, document, version)
    VALUES (${user?.id ?? ''}, 'creator', '1.0')
  `;
  return { userId: user?.id ?? '', creatorId: creator?.id ?? '' };
}

/** Gives a creator's code to someone new, as a founder does when it is their name (P13). */
export async function moveCodeAway(sql: postgres.Sql, code: string): Promise<void> {
  const real = await seedCreator(sql, `real_${code.toLowerCase()}`);
  const { userId: founder } = await seedCreator(sql, `founder_${code.toLowerCase()}`);
  await sql`INSERT INTO founders (user_id) VALUES (${founder})`;
  await sql`
    SELECT reassign_code(id, ${real.creatorId}, 'the real channel', ${founder})
    FROM creator_codes WHERE code = ${code}
  `;
}

export type TestAttribution = 'credited' | 'self_purchase' | 'no_code' | 'free_copy';

/** A paid horror order and the accounts a sale of it pays. */
export interface PaidOrderFixture {
  orderId: string;
  /** The streamer whose code the order carries. */
  creatorId: string;
  /** Another creator, used as the streamer's referrer. */
  referrerId: string;
  publisherId: string;
  /** The streamer's code the order carries. */
  codeId: string;
}

export interface PaidOrderOptions {
  /** Defaults to credited; null leaves the order unattributed. */
  attribution?: TestAttribution | null;
  /** What Stripe charged; defaults to 2699. N is this minus the 159 fee (no tax). */
  totalCents?: number;
  /** Another buyer's order through an earlier fixture's code, instead of a fresh streamer. */
  codeOf?: PaidOrderFixture;
  /** Whether the fresh streamer signed up through the referrer's invite link; defaults to true. */
  referred?: boolean;
}

/**
 * Inserts a paid horror order bought with a fresh streamer's code: list 2999, 10% code discount,
 * no tax, fee 159, so N = 2540 by default (plan 5.4). Names must be unique within a test database.
 */
export async function seedPaidOrder(
  sql: postgres.Sql,
  name: string,
  { attribution = 'credited', totalCents = 2699, codeOf, referred = true }: PaidOrderOptions = {},
): Promise<PaidOrderFixture> {
  let streamer: Omit<PaidOrderFixture, 'orderId' | 'publisherId'>;
  if (codeOf) {
    streamer = {
      creatorId: codeOf.creatorId,
      referrerId: codeOf.referrerId,
      codeId: codeOf.codeId,
    };
  } else {
    const referrer = await seedCreator(sql, `${name}_r`);
    // The referral is written in the transaction that creates the streamer's account (plan 12.1).
    const { creatorId } = await sql.begin(async (tx) => {
      const created = await seedCreator(tx, `${name}_s`);
      if (referred) {
        await tx`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${created.creatorId}, ${referrer.creatorId}, 'invite_link')
        `;
      }
      return created;
    });
    const [code] = await sql<{ id: string }[]>`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      VALUES (${creatorId}, ${`C_${name.toUpperCase()}`.slice(0, 20)}, true)
      RETURNING id
    `;
    streamer = { creatorId, referrerId: referrer.creatorId, codeId: code?.id ?? '' };
  }
  const [buyer] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    VALUES (${`${name}@buyer.test`}, ${`${name}@buyer.test`}) RETURNING id
  `;
  const [game] = await sql<{ id: string; publisher_id: string }[]>`
    SELECT id, publisher_id FROM games WHERE slug = 'horror'
  `;
  const [used] = await sql<{ code: string }[]>`
    SELECT code FROM creator_codes WHERE id = ${streamer.codeId}
  `;
  const placed = newOrderSnapshot({
    terms: snapshot('horror'),
    code: {
      id: streamer.codeId,
      code: used?.code ?? '',
      creatorId: streamer.creatorId,
      source: 'link',
    },
    trackingTag: null,
    referrerCreatorId: referred ? streamer.referrerId : null,
    legal: { buyerTerms: '1.0', refundPolicy: '1.0', gameLicence: '1.0' },
    withdrawal: null,
  });
  const [order] = await sql<{ id: string }[]>`
    INSERT INTO orders (buyer_user_id, game_id, creator_code_id, code_source, status,
      list_price_cents, discount_cents, price_cents, snapshot, tax_cents, total_cents, fee_cents,
      n_cents, attribution, attribution_reasons, paid_at)
    VALUES (${buyer?.id ?? ''}, ${game?.id ?? ''}, ${streamer.codeId}, 'link', 'paid', 2999, 300, 2699,
      ${sql.json(orderSnapshotJson(placed) as unknown as postgres.JSONValue)}, 0, ${totalCents}, 159,
      ${totalCents - 159}, ${attribution},
      ${attribution === 'self_purchase' ? ['account'] : null}::text[], now())
    RETURNING id
  `;
  return { ...streamer, orderId: order?.id ?? '', publisherId: game?.publisher_id ?? '' };
}

let payoutPeriod = 0;

/**
 * Pays ledger lines to a creator the way plan 7.2 does: a verified, screened profile, a draft batch,
 * the payout and its items, then a founder's approval, export and mark-paid. Each call uses its own
 * month (from 2100 on), so tests never collide on a batch period. `to` stops it on the way, or has
 * the bank send the money back.
 */
export async function payOut(
  sql: postgres.Sql,
  creatorId: string,
  lineIds: readonly string[],
  options: {
    /** Runs while the lines sit in the draft batch's payout ('included'), before approval. */
    whileIncluded?: () => Promise<void>;
    to?: 'draft' | 'approved' | 'exported' | 'paid' | 'failed';
  } = {},
): Promise<string> {
  payoutPeriod += 1;
  const period = `${2100 + Math.floor(payoutPeriod / 12)}-${String((payoutPeriod % 12) + 1).padStart(2, '0')}-01`;
  const [founder] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    VALUES (${`payer${payoutPeriod}@group.test`}, ${`payer${payoutPeriod}@group.test`}) RETURNING id
  `;
  await sql`INSERT INTO founders (user_id) VALUES (${founder?.id ?? ''})`;
  const [profile] = await sql<{ id: string }[]>`
    INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version, account_hmac,
      hmac_key_version, payout_name, country, verified_at, sanctions_checked_at)
    SELECT ${creatorId}, coalesce(max(version), 0) + 1, ${Buffer.alloc(48, 5)}, 1, ${'f'.repeat(64)}, 1,
      'Test Payee', 'SE', now(), now()
    FROM payout_profiles WHERE creator_id = ${creatorId}
    RETURNING id
  `;
  const [batch] = await sql<
    { id: string }[]
  >`INSERT INTO payout_batches (period) VALUES (${period}) RETURNING id`;
  const payoutId = await sql.begin(async (tx) => {
    const [total] = await tx<{ cents: string }[]>`
      SELECT sum(amount_cents)::text AS cents FROM ledger_entries WHERE id IN ${tx(lineIds as string[])}
    `;
    const [payout] = await tx<{ id: string }[]>`
      INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
      VALUES (${batch?.id ?? ''}, ${creatorId}, ${profile?.id ?? ''}, ${total?.cents ?? '0'}) RETURNING id
    `;
    for (const line of lineIds) {
      await tx`INSERT INTO payout_items (payout_id, ledger_entry_id) VALUES (${payout?.id ?? ''}, ${line})`;
    }
    return payout?.id ?? '';
  });
  const { to = 'paid' } = options;
  await options.whileIncluded?.();
  if (to === 'draft') return payoutId;
  await sql`
    UPDATE payout_batches SET status = 'approved', approved_by = ${founder?.id ?? ''}, approved_at = now()
    WHERE id = ${batch?.id ?? ''}
  `;
  if (to === 'approved') return payoutId;
  await sql.begin(async (tx) => {
    await tx`UPDATE payouts SET status = 'exported' WHERE id = ${payoutId}`;
    await tx`
      UPDATE payout_batches SET status = 'exported', exported_at = now(), file_sha256 = ${'e'.repeat(64)}
      WHERE id = ${batch?.id ?? ''}
    `;
  });
  if (to === 'failed') {
    await sql.begin(async (tx) => {
      await tx`UPDATE payouts SET status = 'failed', failed_at = now(), failure_reason = 'account closed' WHERE id = ${payoutId}`;
      await tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${payoutId}`;
    });
  } else if (to === 'paid') {
    await sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'TEST-REF' WHERE id = ${payoutId}`;
  }
  return payoutId;
}

/**
 * A founder records a referral void through record_referral_void() (P33), as the console will: the
 * definer function, called by the application role, with a reason and an audit entry.
 */
export async function recordReferralVoid(
  sql: postgres.Sql,
  recruitId: string,
  reason = 'same bank account',
): Promise<void> {
  const email = `voider_${randomUUID()}@group.test`;
  const [founder] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
  `;
  await sql`INSERT INTO founders (user_id) VALUES (${founder?.id ?? ''})`;
  await sql.begin(async (tx) => {
    await tx`SET LOCAL ROLE sp_app`;
    await tx`SELECT record_referral_void(${recruitId}, ${reason}, ${founder?.id ?? ''})`;
  });
}

/** A release as `release-cli` registers one, except that nobody signed its manifest. */
export function unsignedRelease(change: Partial<NewRelease> = {}): NewRelease {
  const manifestSeq = change.manifestSeq ?? 1;
  const version = change.version ?? '1.0.0';
  const sha256 = change.sha256 ?? 'ab'.repeat(32);
  return {
    game: 'horror',
    platform: 'windows',
    channel: 'stable',
    version,
    manifestSeq,
    required: false,
    minSupported: '1.0.0',
    sizeBytes: 5_368_709_120,
    sha256,
    objectKey: `builds/horror/windows/${sha256}/horror-${version}-windows.zip`,
    manifest: Buffer.from(JSON.stringify({ sequence: manifestSeq, version, sha256 })),
    signature: Buffer.from('signature'),
    keyId: 'release-1',
    ...change,
  };
}

/**
 * What Stripe says of the charge of an order from `seedOrder` once it has settled it, with `fee` as
 * what it took for the card, or with these `fees`.
 */
export function settledCharge(
  { orderId, chargeId, snapshot: { priceCents } }: SeededOrder,
  fee: bigint | StripeFeeFacts[],
): ChargeFacts {
  const at = new Date('2027-01-01T00:00:00Z');
  const fees =
    typeof fee === 'bigint'
      ? [{ type: 'stripe_fee', description: 'Stripe processing fees', amount: fee }]
      : fee;
  const taken = fees.reduce((sum, { amount }) => sum + amount, 0n);
  return {
    ...{ id: chargeId ?? '', status: 'succeeded', amountCents: priceCents, currency: 'usd' },
    ...{ createdAt: at, riskLevel: 'normal', cardFingerprint: null },
    transaction: {
      ...{ id: `txn_of_${orderId}`, type: 'charge', reportingCategory: 'charge' },
      ...{ amount: priceCents, fee: taken, net: priceCents - taken, currency: 'usd' },
      ...{ exchangeRate: null, fees, sourceId: chargeId, createdAt: at },
    },
  };
}
