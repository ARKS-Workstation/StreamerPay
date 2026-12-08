import { useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';

import { IdempotencyConflictError, insertEntryGroup, type LedgerGroupInput } from './ledger.js';
import { migrate } from './migrate.js';
import { asApp, seedCreator } from './test-helpers.js';

interface Fixture {
  orderId: string;
  creatorId: string;
  referrerId: string;
  publisherId: string;
}

async function seedPaidOrder(sql: postgres.Sql, name: string): Promise<Fixture> {
  const { creatorId } = await seedCreator(sql, `${name}_s`);
  const referrer = await seedCreator(sql, `${name}_r`);
  const [buyer] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${`${name}@buyer.test`}, ${`${name}@buyer.test`}) RETURNING id
  `;
  const [game] = await sql<{ id: string; publisher_id: string }[]>`
    SELECT id, publisher_id FROM games WHERE slug = 'horror'
  `;
  const [order] = await sql<{ id: string }[]>`
    INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents, price_cents,
      snapshot, tax_cents, total_cents, fee_cents, n_cents, paid_at)
    VALUES (${buyer?.id ?? ''}, ${game?.id ?? ''}, 'paid', 2999, 300, 2699, ${sql.json({})},
      0, 2699, 159, 2540, now())
    RETURNING id
  `;
  return {
    orderId: order?.id ?? '',
    creatorId,
    referrerId: referrer.creatorId,
    publisherId: game?.publisher_id ?? '',
  };
}

/** The worked referred horror sale (plan 5.4): 762 + 127 + 0 + 1651 = 2540. */
function referredSale(f: Fixture, key = `alloc:${f.orderId}`): LedgerGroupInput {
  const availableAt = new Date(Date.now() + 14 * 86_400_000);
  return {
    key,
    kind: 'sale',
    orderId: f.orderId,
    lines: [
      {
        accountType: 'creator',
        accountId: f.creatorId,
        line: 'commission',
        amountCents: 762n,
        availableAt,
      },
      {
        accountType: 'creator',
        accountId: f.referrerId,
        line: 'referral',
        amountCents: 127n,
        availableAt,
        sourceIndex: 0,
      },
      { accountType: 'platform', line: 'platform_share', amountCents: 0n, availableAt },
      {
        accountType: 'publisher',
        accountId: f.publisherId,
        line: 'publisher_share',
        amountCents: 1651n,
        availableAt,
      },
    ],
  };
}

describe('the append-only ledger (plan 4.1 Ledger, 4.2)', () => {
  const db = useTestDatabase();

  beforeAll(async () => {
    await migrate(db.url);
  });

  it('posts a group with its lines in order and links the referral to its commission', async () => {
    const f = await seedPaidOrder(db.sql, 'post');
    const result = await db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f)));
    expect(result.created).toBe(true);
    expect(result.entries.map((e) => [e.line, e.amountCents])).toEqual([
      ['commission', 762n],
      ['referral', 127n],
      ['platform_share', 0n],
      ['publisher_share', 1651n],
    ]);
    expect(result.entries[1]?.sourceEntryId).toBe(result.entries[0]?.id);
    expect(result.entries.every((e) => e.orderId === f.orderId)).toBe(true);
  });

  it('AT-11 a ledger post repeated with the same idempotency key fails harmlessly', async () => {
    const f = await seedPaidOrder(db.sql, 'repeat');
    const first = await db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f)));
    const second = await db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f)));
    expect(second.created).toBe(false);
    expect(second.groupId).toBe(first.groupId);
    expect(second.entries.map((e) => e.id)).toEqual(first.entries.map((e) => e.id));
    const [count] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ledger_entries WHERE order_id = ${f.orderId}
    `;
    expect(count?.n).toBe(4);
  });

  it('AT-11 two concurrent posts with one key write one group', async () => {
    const f = await seedPaidOrder(db.sql, 'race');
    const results = await Promise.all([
      db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f))),
      db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f))),
    ]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.groupId)).size).toBe(1);
    const [count] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ledger_entry_groups WHERE order_id = ${f.orderId}
    `;
    expect(count?.n).toBe(1);
  });

  it('refuses a key reused for different lines', async () => {
    const f = await seedPaidOrder(db.sql, 'conflict');
    await db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f)));
    const altered = referredSale(f);
    const lines = altered.lines.map((l) =>
      l.line === 'commission'
        ? { ...l, amountCents: 763n }
        : l.line === 'publisher_share'
          ? { ...l, amountCents: 1650n }
          : l,
    );
    await expect(db.sql.begin((tx) => insertEntryGroup(tx, { ...altered, lines }))).rejects.toThrow(
      IdempotencyConflictError,
    );
  });

  it('can never update or delete a ledger line, as the application or as the owner', async () => {
    const f = await seedPaidOrder(db.sql, 'immutable');
    const { entries } = await db.sql.begin((tx) => insertEntryGroup(tx, referredSale(f)));
    const id = entries[0]?.id ?? '';

    await expect(
      asApp(db.sql, (tx) => tx`UPDATE ledger_entries SET amount_cents = 1 WHERE id = ${id}`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(db.sql, (tx) => tx`DELETE FROM ledger_entries WHERE id = ${id}`),
    ).rejects.toThrow(/permission denied/);

    const asOwner = (statement: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_migrator`;
        await statement(tx);
      });
    await expect(
      asOwner((tx) => tx`UPDATE ledger_entries SET amount_cents = 1 WHERE id = ${id}`),
    ).rejects.toThrow(/append-only/);
    await expect(asOwner((tx) => tx`DELETE FROM ledger_entries WHERE id = ${id}`)).rejects.toThrow(
      /append-only/,
    );
    await expect(asOwner((tx) => tx`TRUNCATE ledger_entries CASCADE`)).rejects.toThrow(
      /append-only/,
    );
    // Even the superuser the tests connect as is stopped by the trigger.
    await expect(db.sql`DELETE FROM ledger_entries WHERE id = ${id}`).rejects.toThrow(
      /append-only/,
    );
    await expect(db.sql`UPDATE ledger_entry_groups SET kind = 'cost'`).rejects.toThrow(
      /append-only/,
    );
  });

  it('lets the application add and read lines', async () => {
    const f = await seedPaidOrder(db.sql, 'appwrites');
    await asApp(db.sql, async (tx) => {
      const result = await insertEntryGroup(tx, referredSale(f, `alloc:${f.orderId}`));
      expect(result.created).toBe(true);
    });
  });

  it('keeps streamer money on creator accounts and costs on the company account', async () => {
    const f = await seedPaidOrder(db.sql, 'accounts');
    const availableAt = new Date();
    await expect(
      db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: [{ accountType: 'platform', line: 'commission', amountCents: 762n, availableAt }],
        }),
      ),
    ).rejects.toThrow(/ledger_entries_check/);
    await expect(
      db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          key: `cost:${f.orderId}`,
          kind: 'cost',
          orderId: f.orderId,
          lines: [
            {
              accountType: 'creator',
              accountId: f.creatorId,
              line: 'dispute_fee',
              amountCents: 1500n,
              availableAt,
            },
          ],
        }),
      ),
    ).rejects.toThrow(/ledger_entries_check/);
  });

  describe('boost slots (T18, plan 5.3)', () => {
    async function boostGroup(f: Fixture, sql: postgres.Sql): Promise<string> {
      const { groupId } = await sql.begin((tx) =>
        insertEntryGroup(tx, {
          key: `boost:${f.orderId}`,
          kind: 'boost',
          orderId: f.orderId,
          lines: [
            {
              accountType: 'creator',
              accountId: f.creatorId,
              line: 'boost',
              amountCents: 508n,
              availableAt: new Date(),
            },
            {
              accountType: 'publisher',
              accountId: f.publisherId,
              line: 'publisher_share',
              amountCents: -508n,
              availableAt: new Date(),
            },
          ],
        }),
      );
      return groupId;
    }

    it('allow slots 1 to 5, one per creator and slot, one per order, never given back', async () => {
      const f = await seedPaidOrder(db.sql, 'slots');
      const group = await boostGroup(f, db.sql);
      await db.sql`INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id) VALUES (${f.creatorId}, 1, ${f.orderId}, ${group})`;

      const other = await seedPaidOrder(db.sql, 'slots2');
      const otherGroup = await boostGroup(other, db.sql);
      // The same slot twice for one creator.
      await expect(
        db.sql`INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id) VALUES (${f.creatorId}, 1, ${other.orderId}, ${otherGroup})`,
      ).rejects.toThrow(/creator_boosts_pkey/);
      // The same order boosted twice.
      await expect(
        db.sql`INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id) VALUES (${f.creatorId}, 2, ${f.orderId}, ${group})`,
      ).rejects.toThrow(/creator_boosts_order_id_key/);
      // Slots outside 1-5.
      for (const slot of [0, 6]) {
        await expect(
          db.sql`INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id) VALUES (${f.creatorId}, ${slot}, ${other.orderId}, ${otherGroup})`,
        ).rejects.toThrow(/creator_boosts_slot_check/);
      }
      await expect(
        db.sql`DELETE FROM creator_boosts WHERE order_id = ${f.orderId}`,
      ).rejects.toThrow(/append-only/);
    });
  });

  it('records holds as events that are never changed', async () => {
    const f = await seedPaidOrder(db.sql, 'holds');
    await asApp(db.sql, async (tx) => {
      await tx`
        INSERT INTO hold_events (order_id, action, reason, actor)
        VALUES (${f.orderId}, 'place', 'elevated radar risk', 'system:clearing')
      `;
    });
    await db.sql`
      INSERT INTO hold_events (creator_id, action, reason, actor)
      VALUES (${f.creatorId}, 'place', 'dispute rate over 1%', 'system:fraud')
    `;
    await expect(
      db.sql`INSERT INTO hold_events (action, reason, actor) VALUES ('place', 'x', 'system:x')`,
    ).rejects.toThrow(/hold_events_check/);
    await expect(db.sql`UPDATE hold_events SET reason = 'changed'`).rejects.toThrow(/append-only/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM hold_events`)).rejects.toThrow(
      /permission denied/,
    );
  });
});
