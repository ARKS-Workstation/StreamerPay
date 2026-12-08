import { DATABASE_HOOK_TIMEOUT_MS, type TestDatabase, useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import { beforeAll } from 'vitest';

import { migrate } from './migrate.js';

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

/** Inserts a user and creator, returning their IDs. */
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
  return { userId: user?.id ?? '', creatorId: creator?.id ?? '' };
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
  const [order] = await sql<{ id: string }[]>`
    INSERT INTO orders (buyer_user_id, game_id, creator_code_id, code_source, status,
      list_price_cents, discount_cents, price_cents, snapshot, tax_cents, total_cents, fee_cents,
      n_cents, attribution, paid_at)
    VALUES (${buyer?.id ?? ''}, ${game?.id ?? ''}, ${streamer.codeId}, 'link', 'paid', 2999, 300, 2699,
      ${sql.json({})}, 0, ${totalCents}, 159, ${totalCents - 159}, ${attribution}, now())
    RETURNING id
  `;
  return { ...streamer, orderId: order?.id ?? '', publisherId: game?.publisher_id ?? '' };
}
