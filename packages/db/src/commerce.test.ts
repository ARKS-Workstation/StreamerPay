import { snapshot, terms } from '@sp/config';
import { useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';

import { migrate } from './migrate.js';
import { asApp, seedCreator } from './test-helpers.js';

const ACTIVE = ['created', 'paid', 'partially_refunded', 'disputed'] as const;
const CLOSED = ['refunded', 'dispute_lost', 'expired', 'failed'] as const;

async function gameId(sql: postgres.Sql, slug: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`SELECT id FROM games WHERE slug = ${slug}`;
  if (!row) throw new Error(`no game ${slug}`);
  return row.id;
}

async function buyer(sql: postgres.Sql, name: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    VALUES (${`${name}@example.com`}, ${`${name}@example.com`}) RETURNING id
  `;
  return row?.id ?? '';
}

/** Inserts an order in the given status, with the paid columns filled where the status needs them. */
async function order(
  sql: postgres.Sql,
  buyerId: string,
  game: string,
  status: string,
): Promise<string> {
  const paid = !['created', 'expired', 'failed'].includes(status);
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO orders (
      buyer_user_id, game_id, status, list_price_cents, discount_cents, price_cents, snapshot,
      tax_cents, total_cents, paid_at
    ) VALUES (
      ${buyerId}, ${game}, ${status}, 2999, 0, 2999, ${sql.json(snapshot('horror') as unknown as postgres.JSONValue)},
      ${paid ? 0 : null}, ${paid ? 2999 : null}, ${paid ? new Date() : null}
    ) RETURNING id
  `;
  return row?.id ?? '';
}

describe('games and commerce (plan 4.1, 4.2)', () => {
  const db = useTestDatabase();

  beforeAll(async () => {
    await migrate(db.url);
  });

  it('seeds the three games under the group publisher, matching the agreed terms', async () => {
    const rows = await db.sql<
      {
        slug: string;
        list_price_cents: string;
        refund_window_days: number;
        refund_max_play_minutes: number;
        is_group: boolean;
      }[]
    >`
      SELECT g.slug, g.list_price_cents, g.refund_window_days, g.refund_max_play_minutes, p.is_group
      FROM games g JOIN publishers p ON p.id = g.publisher_id ORDER BY g.slug
    `;
    expect(rows.map((r) => r.slug)).toEqual(['cozy', 'horror', 'szr']);
    for (const row of rows) {
      const fromConfig = terms.games.find((g) => g.slug === row.slug);
      expect(Number(row.list_price_cents)).toBe(fromConfig?.list_price_cents);
      expect(row.refund_window_days).toBe(fromConfig?.refund_window_days);
      expect(row.refund_max_play_minutes).toBe(fromConfig?.refund_max_play_minutes);
      expect(row.is_group).toBe(true);
    }
  });

  it('keeps game slugs permanent and prices out of the application role', async () => {
    await expect(db.sql`UPDATE games SET slug = 'scary' WHERE slug = 'horror'`).rejects.toThrow(
      /slug is permanent/,
    );
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE games SET list_price_cents = 1 WHERE slug = 'horror'`),
    ).rejects.toThrow(/permission denied/);
    await asApp(db.sql, (tx) => tx`UPDATE games SET title = 'Final name' WHERE slug = 'horror'`);
  });

  it.each(ACTIVE)(
    'AT-27 rejects a second order for the same buyer and game while one is %s',
    async (status) => {
      const game = await gameId(db.sql, 'horror');
      const who = await buyer(db.sql, `active_${status}`);
      await order(db.sql, who, game, status);
      for (const next of ACTIVE) {
        await expect(order(db.sql, who, game, next)).rejects.toThrow(
          /orders_one_open_per_buyer_and_game/,
        );
      }
    },
  );

  it.each(CLOSED)('allows a new order once the previous one is %s', async (status) => {
    const game = await gameId(db.sql, 'cozy');
    const who = await buyer(db.sql, `closed_${status}`);
    await order(db.sql, who, game, status);
    await order(db.sql, who, game, 'created');
  });

  it('lets the same buyer order a different game', async () => {
    const who = await buyer(db.sql, 'twogames');
    await order(db.sql, who, await gameId(db.sql, 'horror'), 'paid');
    await order(db.sql, who, await gameId(db.sql, 'szr'), 'paid');
  });

  it('AT-27 rejects a second live purchase entitlement for the same account and game', async () => {
    const game = await gameId(db.sql, 'szr');
    const who = await buyer(db.sql, 'entitled');
    const first = await order(db.sql, who, game, 'refunded');
    const second = await order(db.sql, who, game, 'paid');
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind, order_id) VALUES (${who}, ${game}, 'purchase', ${second})
    `;
    await expect(db.sql`
      INSERT INTO entitlements (user_id, game_id, kind, order_id) VALUES (${who}, ${game}, 'purchase', ${first})
    `).rejects.toThrow(/entitlements_one_live_purchase/);
    // A suspended licence (open dispute) still counts; a revoked one frees the slot.
    await db.sql`UPDATE entitlements SET status = 'suspended' WHERE order_id = ${second}`;
    await expect(db.sql`
      INSERT INTO entitlements (user_id, game_id, kind, order_id) VALUES (${who}, ${game}, 'purchase', ${first})
    `).rejects.toThrow(/entitlements_one_live_purchase/);
    await db.sql`UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE order_id = ${second}`;
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind, order_id) VALUES (${who}, ${game}, 'purchase', ${first})
    `;
    // A creator licence for the same game is a different kind and does not collide.
    await db.sql`INSERT INTO entitlements (user_id, game_id, kind) VALUES (${who}, ${game}, 'creator')`;
  });

  it('requires an order for purchases and none for other licences', async () => {
    const game = await gameId(db.sql, 'horror');
    const who = await buyer(db.sql, 'kinds');
    await expect(
      db.sql`INSERT INTO entitlements (user_id, game_id, kind) VALUES (${who}, ${game}, 'purchase')`,
    ).rejects.toThrow(/entitlements_check/);
    const paid = await order(db.sql, who, game, 'paid');
    await expect(
      db.sql`INSERT INTO entitlements (user_id, game_id, kind, order_id) VALUES (${who}, ${game}, 'review', ${paid})`,
    ).rejects.toThrow(/entitlements_check/);
  });

  it('fixes the price, code and snapshot at creation, and writes charged amounts once', async () => {
    const game = await gameId(db.sql, 'horror');
    const who = await buyer(db.sql, 'fixed');
    const id = await order(db.sql, who, game, 'created');
    await expect(
      asApp(
        db.sql,
        (tx) => tx`UPDATE orders SET price_cents = 1, list_price_cents = 1 WHERE id = ${id}`,
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE orders SET snapshot = '{}' WHERE id = ${id}`),
    ).rejects.toThrow(/permission denied/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM orders WHERE id = ${id}`)).rejects.toThrow(
      /permission denied/,
    );

    await db.sql`
      UPDATE orders SET status = 'paid', tax_cents = 0, total_cents = 2999, fee_cents = 174,
        n_cents = 2825, paid_at = now() WHERE id = ${id}
    `;
    await expect(
      db.sql`UPDATE orders SET n_cents = 2824, fee_cents = 175 WHERE id = ${id}`,
    ).rejects.toThrow(/written once/);
    await expect(db.sql`UPDATE orders SET total_cents = 1 WHERE id = ${id}`).rejects.toThrow(
      /written once/,
    );
    await db.sql`UPDATE orders SET status = 'refunded' WHERE id = ${id}`;
  });

  it('checks the price, code source and N arithmetic', async () => {
    const game = await gameId(db.sql, 'horror');
    const who = await buyer(db.sql, 'arith');
    const json = db.sql.json({});
    await expect(db.sql`
      INSERT INTO orders (buyer_user_id, game_id, list_price_cents, discount_cents, price_cents, snapshot)
      VALUES (${who}, ${game}, 2999, 300, 2700, ${json})
    `).rejects.toThrow(/orders_check/);
    await expect(db.sql`
      INSERT INTO orders (buyer_user_id, game_id, code_source, list_price_cents, price_cents, snapshot)
      VALUES (${who}, ${game}, 'link', 2999, 2999, ${json})
    `).rejects.toThrow(/orders_check/);
    await expect(db.sql`
      INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, price_cents, snapshot)
      VALUES (${who}, ${game}, 'paid', 2999, 2999, ${json})
    `).rejects.toThrow(/orders_check/);
    await expect(db.sql`
      INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, price_cents, snapshot,
        tax_cents, total_cents, fee_cents, n_cents, paid_at)
      VALUES (${who}, ${game}, 'paid', 2999, 2999, ${json}, 0, 2999, 174, 2800, now())
    `).rejects.toThrow(/orders_check/);
  });

  it('records a code on the order only with its source', async () => {
    const { creatorId } = await seedCreator(db.sql, 'ordercode');
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('ORDERCODE', ${creatorId}, true) RETURNING id
    `;
    const game = await gameId(db.sql, 'horror');
    const who = await buyer(db.sql, 'withcode');
    await db.sql`
      INSERT INTO orders (buyer_user_id, game_id, creator_code_id, code_source, list_price_cents, discount_cents, price_cents, snapshot)
      VALUES (${who}, ${game}, ${code?.id ?? ''}, 'link', 2999, 300, 2699, ${db.sql.json({})})
    `;
  });

  it('stores each Stripe event and idempotency key once', async () => {
    const event = db.sql.json({ id: 'evt_1' });
    await db.sql`INSERT INTO stripe_events (event_id, type, payload) VALUES ('evt_1', 'checkout.session.completed', ${event})`;
    await expect(
      db.sql`INSERT INTO stripe_events (event_id, type, payload) VALUES ('evt_1', 'checkout.session.completed', ${event})`,
    ).rejects.toThrow(/stripe_events_pkey/);
    await asApp(
      db.sql,
      (tx) => tx`UPDATE stripe_events SET processed_at = now() WHERE event_id = 'evt_1'`,
    );
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE stripe_events SET payload = '{}' WHERE event_id = 'evt_1'`),
    ).rejects.toThrow(/permission denied/);

    await db.sql`INSERT INTO api_idempotency (scope, key, request_hash) VALUES ('game:sessions', 'k1', 'h')`;
    await expect(
      db.sql`INSERT INTO api_idempotency (scope, key, request_hash) VALUES ('game:sessions', 'k1', 'h')`,
    ).rejects.toThrow(/api_idempotency_pkey/);
    await db.sql`INSERT INTO api_idempotency (scope, key, request_hash) VALUES ('game:events', 'k1', 'h')`;
  });
});
