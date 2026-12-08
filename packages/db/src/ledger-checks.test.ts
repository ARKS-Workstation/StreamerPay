import { useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  insertEntryGroup,
  type LedgerGroupInput,
  type NewLedgerLine,
  type StoredLedgerLine,
} from './ledger.js';
import { migrate } from './migrate.js';
import { seedCreator } from './test-helpers.js';

const N = 2540n;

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
    INSERT INTO users (email, email_normalized)
    VALUES (${`${name}@buyer.test`}, ${`${name}@buyer.test`}) RETURNING id
  `;
  const [game] = await sql<{ id: string; publisher_id: string }[]>`
    SELECT id, publisher_id FROM games WHERE slug = 'horror'
  `;
  const [order] = await sql<{ id: string }[]>`
    INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents, price_cents,
      snapshot, tax_cents, total_cents, fee_cents, n_cents, paid_at)
    VALUES (${buyer?.id ?? ''}, ${game?.id ?? ''}, 'paid', 2999, 300, 2699, ${sql.json({})},
      0, 2699, 159, ${N.toString()}, now())
    RETURNING id
  `;
  return {
    orderId: order?.id ?? '',
    creatorId,
    referrerId: referrer.creatorId,
    publisherId: game?.publisher_id ?? '',
  };
}

const availableAt = new Date(Date.now() + 14 * 86_400_000);

/** The worked referred horror sale (plan 5.4): 762 + 127 + 0 + 1651 = 2540. */
function saleLines(f: Fixture, publisherCents = 1651n): NewLedgerLine[] {
  return [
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
      amountCents: publisherCents,
      availableAt,
    },
  ];
}

function boostLines(f: Fixture, topUp = 508n): NewLedgerLine[] {
  return [
    {
      accountType: 'creator',
      accountId: f.creatorId,
      line: 'boost',
      amountCents: topUp,
      availableAt,
    },
    {
      accountType: 'publisher',
      accountId: f.publisherId,
      line: 'publisher_share',
      amountCents: -topUp,
      availableAt,
    },
  ];
}

/** Lines that reverse `entries` exactly; a referral line is reversed by `referralLine`. */
function reversalOf(
  entries: readonly StoredLedgerLine[],
  referralLine: 'referral_reversal' | 'referrer_absorbed' = 'referral_reversal',
): NewLedgerLine[] {
  return entries.map((e) => {
    const absorbed = e.line === 'referral' && referralLine === 'referrer_absorbed';
    return {
      accountType: absorbed ? 'company_cost' : e.accountType,
      ...(absorbed || e.accountId === null ? {} : { accountId: e.accountId }),
      line: e.line === 'referral' ? referralLine : 'reversal',
      amountCents: -e.amountCents,
      availableAt: e.availableAt,
      reversesEntryId: e.id,
    };
  });
}

/** Lines that put back what `reversal` took (a failed refund or a won dispute). */
function negationOf(reversal: readonly StoredLedgerLine[]): NewLedgerLine[] {
  return reversal.map((e) => ({
    accountType: e.accountType,
    ...(e.accountId === null ? {} : { accountId: e.accountId }),
    line: e.line,
    amountCents: -e.amountCents,
    availableAt: e.availableAt,
    reversesEntryId: e.id,
  }));
}

describe('ledger balance and reversal checks (plan 4.2)', () => {
  const db = useTestDatabase();

  beforeAll(async () => {
    await migrate(db.url);
  });

  const post = (input: LedgerGroupInput) => db.sql.begin((tx) => insertEntryGroup(tx, input));

  const postSale = async (f: Fixture) =>
    post({ key: `alloc:${f.orderId}`, kind: 'sale', orderId: f.orderId, lines: saleLines(f) });

  async function groupsFor(orderId: string): Promise<number> {
    const [row] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ledger_entry_groups WHERE order_id = ${orderId}
    `;
    return row?.n ?? -1;
  }

  describe('every posting balances at COMMIT', () => {
    it('accepts a sale group that sums to N', async () => {
      const f = await seedPaidOrder(db.sql, 'balanced');
      const { entries } = await postSale(f);
      expect(entries.reduce((sum, e) => sum + e.amountCents, 0n)).toBe(N);
    });

    it('fails a sale group summing to N minus 1 cent at COMMIT, not at INSERT', async () => {
      const f = await seedPaidOrder(db.sql, 'short');
      let insertedLines = 0;
      await expect(
        db.sql.begin(async (tx) => {
          const result = await insertEntryGroup(tx, {
            key: `alloc:${f.orderId}`,
            kind: 'sale',
            orderId: f.orderId,
            lines: saleLines(f, 1650n),
          });
          // Every INSERT has succeeded; only the commit is left.
          insertedLines = result.entries.length;
        }),
      ).rejects.toThrow(/sums to 2539 cents but must sum to 2540/);
      expect(insertedLines).toBe(4);
      expect(await groupsFor(f.orderId)).toBe(0);
    });

    it('fails a sale group one cent over N', async () => {
      const f = await seedPaidOrder(db.sql, 'over');
      await expect(
        post({
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: saleLines(f, 1652n),
        }),
      ).rejects.toThrow(/sums to 2541 cents but must sum to 2540/);
    });

    it('lets a check run early with SET CONSTRAINTS ... IMMEDIATE', async () => {
      const f = await seedPaidOrder(db.sql, 'immediate');
      await expect(
        db.sql.begin(async (tx) => {
          await insertEntryGroup(tx, {
            key: `alloc:${f.orderId}`,
            kind: 'sale',
            orderId: f.orderId,
            lines: saleLines(f, 1650n),
          });
          await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        }),
      ).rejects.toThrow(/must sum to 2540/);
    });

    it('passes a zero-sum boost group and fails one that does not sum to zero', async () => {
      const f = await seedPaidOrder(db.sql, 'boost');
      await postSale(f);
      const boost = await post({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      expect(boost.created).toBe(true);

      const g = await seedPaidOrder(db.sql, 'boostbad');
      await postSale(g);
      await expect(
        post({
          key: `boost:${g.orderId}`,
          kind: 'boost',
          orderId: g.orderId,
          lines: [boostLines(g)[0] as NewLedgerLine],
        }),
      ).rejects.toThrow(/\(boost\) sums to 508 cents but must sum to 0/);
    });

    it('fails a group with no lines', async () => {
      const f = await seedPaidOrder(db.sql, 'empty');
      await expect(
        db.sql.begin(
          (tx) => tx`
            INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
            VALUES (${`alloc:${f.orderId}`}, 'sale', ${f.orderId})
          `,
        ),
      ).rejects.toThrow(/has no lines/);
    });

    it('fails a line added later that unbalances a committed group', async () => {
      const f = await seedPaidOrder(db.sql, 'latecomer');
      const { groupId } = await postSale(f);
      await expect(
        db.sql.begin(
          (tx) => tx`
            INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, line,
              amount_cents, available_at)
            VALUES (${groupId}, 9, ${f.orderId}, 'platform', 'platform_share', 1, now())
          `,
        ),
      ).rejects.toThrow(/sums to 2541 cents/);
    });

    it('refuses a sale for an order with no N, and a sale without an order', async () => {
      const f = await seedPaidOrder(db.sql, 'non');
      const [buyer] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('non2@buyer.test', 'non2@buyer.test')
        RETURNING id
      `;
      const [open] = await db.sql<{ id: string }[]>`
        INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents,
          price_cents, snapshot)
        SELECT ${buyer?.id ?? ''}, id, 'created', 2999, 0, 2999, ${db.sql.json({})}
        FROM games WHERE slug = 'horror'
        RETURNING id
      `;
      const openOrder = { ...f, orderId: open?.id ?? '' };
      await expect(
        post({
          key: `alloc:${openOrder.orderId}`,
          kind: 'sale',
          orderId: openOrder.orderId,
          lines: saleLines(openOrder),
        }),
      ).rejects.toThrow(/has no N yet/);

      await expect(
        db.sql.begin(async (tx) => {
          const [group] = await tx<{ id: string }[]>`
            INSERT INTO ledger_entry_groups (idempotency_key, kind)
            VALUES ('alloc:orphan', 'sale') RETURNING id
          `;
          await tx`
            INSERT INTO ledger_entries (entry_group_id, position, account_type, line, amount_cents,
              available_at)
            VALUES (${group?.id ?? ''}, 0, 'platform', 'platform_share', 2540, now())
          `;
        }),
      ).rejects.toThrow(/a sale group needs an order/);
    });

    it('allows one allocation and one boost per order', async () => {
      const f = await seedPaidOrder(db.sql, 'once');
      await postSale(f);
      await expect(
        post({
          key: `alloc:${f.orderId}:again`,
          kind: 'sale',
          orderId: f.orderId,
          lines: saleLines(f),
        }),
      ).rejects.toThrow(/ledger_entry_groups_one_sale/);
      await post({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      await expect(
        post({
          key: `boost:${f.orderId}:again`,
          kind: 'boost',
          orderId: f.orderId,
          lines: boostLines(f),
        }),
      ).rejects.toThrow(/ledger_entry_groups_one_boost/);
    });
  });

  describe('each kind of posting holds only its own lines', () => {
    it('refuses negative sale lines that still sum to N', async () => {
      const f = await seedPaidOrder(db.sql, 'negsale');
      const lines = saleLines(f);
      lines[0] = { ...(lines[0] as NewLedgerLine), amountCents: -100n };
      lines[3] = { ...(lines[3] as NewLedgerLine), amountCents: 2513n };
      await expect(
        post({ key: `alloc:${f.orderId}`, kind: 'sale', orderId: f.orderId, lines }),
      ).rejects.toThrow(/a sale group cannot hold these lines as posted: commission/);
    });

    it('refuses a boost that takes from the streamer to pay the publisher', async () => {
      const f = await seedPaidOrder(db.sql, 'negboost');
      await postSale(f);
      await expect(
        post({
          key: `boost:${f.orderId}`,
          kind: 'boost',
          orderId: f.orderId,
          lines: boostLines(f, -508n),
        }),
      ).rejects.toThrow(/a boost group cannot hold these lines/);
    });

    it('refuses a line for another order inside a group', async () => {
      const f = await seedPaidOrder(db.sql, 'mixa');
      const g = await seedPaidOrder(db.sql, 'mixb');
      const lines = saleLines(f).map((l) =>
        l.line === 'platform_share' ? { ...l, orderId: g.orderId } : l,
      );
      await expect(
        post({ key: `alloc:${f.orderId}`, kind: 'sale', orderId: f.orderId, lines }),
      ).rejects.toThrow(/belongs to the group's order/);
    });

    it('refuses a refund line that reverses nothing', async () => {
      const f = await seedPaidOrder(db.sql, 'loose');
      await postSale(f);
      await expect(
        post({
          key: `refund:re_loose`,
          kind: 'refund',
          orderId: f.orderId,
          lines: [
            {
              accountType: 'company_cost',
              line: 'referrer_absorbed',
              amountCents: -N,
              availableAt,
            },
          ],
        }),
      ).rejects.toThrow(/a refund group cannot hold these lines/);
    });

    it('keeps cost groups to company fee lines, outside N', async () => {
      const f = await seedPaidOrder(db.sql, 'cost');
      await postSale(f);
      const cost = await post({
        key: `cost:dispute_fee:dp_1`,
        kind: 'cost',
        orderId: f.orderId,
        lines: [
          { accountType: 'company_cost', line: 'dispute_fee', amountCents: -1500n, availableAt },
        ],
      });
      expect(cost.created).toBe(true);
      await expect(
        post({
          key: `cost:odd:${f.orderId}`,
          kind: 'cost',
          orderId: f.orderId,
          lines: [
            { accountType: 'platform', line: 'platform_share', amountCents: -5n, availableAt },
          ],
        }),
      ).rejects.toThrow(/a cost group cannot hold these lines/);
    });
  });

  describe('reversals (plan 5.5)', () => {
    it('accepts a full refund that reverses every line and sums to minus N', async () => {
      const f = await seedPaidOrder(db.sql, 'refund');
      const sale = await postSale(f);
      const boost = await post({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      const refund = await post({
        key: 'refund:re_full',
        kind: 'refund',
        orderId: f.orderId,
        lines: [
          ...reversalOf(sale.entries),
          ...reversalOf(boost.entries),
          // The unreturned card fee is the company's and sits outside N.
          { accountType: 'company_cost', line: 'unreturned_fee', amountCents: -159n, availableAt },
        ],
      });
      expect(refund.created).toBe(true);
      const [left] = await db.sql<{ total: string }[]>`
        SELECT sum(ledger_line_remaining(id))::text AS total FROM ledger_entries
        WHERE entry_group_id IN (${sale.groupId}, ${boost.groupId})
      `;
      expect(left?.total).toBe('0');
    });

    it('fails a refund group that does not sum to minus N', async () => {
      const f = await seedPaidOrder(db.sql, 'refundpart');
      const sale = await postSale(f);
      await expect(
        post({
          key: 'refund:re_part',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(sale.entries.slice(0, 1)),
        }),
      ).rejects.toThrow(/\(refund\) sums to -762 cents but must sum to -2540/);
    });

    it('fails a second full reversal of the same line', async () => {
      const f = await seedPaidOrder(db.sql, 'twice');
      const sale = await postSale(f);
      await post({
        key: 'refund:re_once',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      });
      await expect(
        post({
          key: 'dispute:dp_twice:withdrawn',
          kind: 'dispute_withdrawn',
          orderId: f.orderId,
          lines: reversalOf(sale.entries),
        }),
      ).rejects.toThrow(/would take it past zero \(0 cents left\)/);
    });

    it('fails a reversal larger than its line, or with the same sign', async () => {
      const f = await seedPaidOrder(db.sql, 'toobig');
      const sale = await postSale(f);
      const lines = reversalOf(sale.entries);
      // 1 cent too much off the commission, 1 cent too little off the publisher: still sums to -N.
      lines[0] = { ...(lines[0] as NewLedgerLine), amountCents: -763n };
      lines[3] = { ...(lines[3] as NewLedgerLine), amountCents: -1650n };
      await expect(
        post({ key: 'refund:re_big', kind: 'refund', orderId: f.orderId, lines }),
      ).rejects.toThrow(/reversing -763 cents .* past zero \(762 cents left\)/);

      const same = reversalOf(sale.entries);
      same[3] = { ...(same[3] as NewLedgerLine), amountCents: 1651n };
      await expect(
        post({ key: 'refund:re_sign', kind: 'refund', orderId: f.orderId, lines: same }),
      ).rejects.toThrow(/past zero/);
    });

    it('serializes two concurrent reversals of one line: exactly one commits', async () => {
      const f = await seedPaidOrder(db.sql, 'race');
      const sale = await postSale(f);
      const slow = db.sql.begin(async (tx) => {
        await insertEntryGroup(tx, {
          key: 'refund:re_race1',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(sale.entries),
        });
        await tx`SELECT pg_sleep(0.4)`;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const fast = db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          key: 'dispute:dp_race:withdrawn',
          kind: 'dispute_withdrawn',
          orderId: f.orderId,
          lines: reversalOf(sale.entries),
        }),
      );
      const results = await Promise.allSettled([slow, fast]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/past zero/);
    });

    it('refuses reversals under REPEATABLE READ, where the lock cannot help', async () => {
      const f = await seedPaidOrder(db.sql, 'rr');
      const sale = await postSale(f);
      await expect(
        db.sql.begin('isolation level repeatable read', (tx) =>
          insertEntryGroup(tx, {
            key: 'refund:re_rr',
            kind: 'refund',
            orderId: f.orderId,
            lines: reversalOf(sale.entries),
          }),
        ),
      ).rejects.toThrow(/not REPEATABLE READ/);
    });

    it('lets a won dispute put the money back and a later refund reverse it again', async () => {
      const f = await seedPaidOrder(db.sql, 'won');
      const sale = await postSale(f);
      const withdrawn = await post({
        key: 'dispute:dp_won:withdrawn',
        kind: 'dispute_withdrawn',
        orderId: f.orderId,
        lines: reversalOf(sale.entries, 'referrer_absorbed'),
      });
      // Each line returns to the account it left: the absorbed part back to the company.
      const reinstated = await post({
        key: 'dispute:dp_won:reinstated',
        kind: 'dispute_reinstated',
        orderId: f.orderId,
        lines: negationOf(withdrawn.entries),
      });
      expect(reinstated.entries.find((e) => e.line === 'referrer_absorbed')?.accountType).toBe(
        'company_cost',
      );
      // Reinstating twice would put back more than was taken.
      await expect(
        post({
          key: 'dispute:dp_won:reinstated2',
          kind: 'dispute_reinstated',
          orderId: f.orderId,
          lines: negationOf(withdrawn.entries),
        }),
      ).rejects.toThrow(/past zero/);
      // A reinstatement cannot itself be reversed; the original line is reversed instead.
      await expect(
        post({
          key: 'refund:re_deep',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(reinstated.entries),
        }),
      ).rejects.toThrow(/already puts back a reversal/);
      const refund = await post({
        key: 'refund:re_after_won',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      });
      expect(refund.created).toBe(true);
    });

    it('lets a failed refund put the money back (plan 5.5 step 5)', async () => {
      const f = await seedPaidOrder(db.sql, 'failed');
      const sale = await postSale(f);
      const refund = await post({
        key: 'refund:re_fails',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      });
      const failed = await post({
        key: 'refund_failed:re_fails',
        kind: 'refund_failed',
        orderId: f.orderId,
        lines: negationOf(refund.entries),
      });
      expect(failed.created).toBe(true);
    });

    it('keeps a reversal on the account of the line it reverses', async () => {
      const f = await seedPaidOrder(db.sql, 'account');
      const sale = await postSale(f);
      const lines = reversalOf(sale.entries);
      // The streamer's commission reversal moved onto the referrer.
      lines[0] = { ...(lines[0] as NewLedgerLine), accountId: f.referrerId };
      await expect(
        post({ key: 'refund:re_acct', kind: 'refund', orderId: f.orderId, lines }),
      ).rejects.toThrow(/stays on the account of the line it reverses/);
    });

    it('reverses a referral only with a referral reversal, an absorbed line or a void', async () => {
      const f = await seedPaidOrder(db.sql, 'refline');
      const sale = await postSale(f);
      const lines = reversalOf(sale.entries);
      lines[1] = { ...(lines[1] as NewLedgerLine), line: 'reversal' };
      await expect(
        post({ key: 'refund:re_refline', kind: 'refund', orderId: f.orderId, lines }),
      ).rejects.toThrow(/a referral line is reversed by/);

      const absorbedWrong = reversalOf(sale.entries);
      absorbedWrong[0] = {
        accountType: 'company_cost',
        line: 'referrer_absorbed',
        amountCents: -762n,
        availableAt,
        reversesEntryId: sale.entries[0]?.id ?? '',
      };
      await expect(
        post({ key: 'refund:re_abs', kind: 'refund', orderId: f.orderId, lines: absorbedWrong }),
      ).rejects.toThrow(/referrer_absorbed may only reverse a referral line/);
    });

    it('moves a voided referral share to the platform in a zero-sum group (plan 12.3)', async () => {
      const f = await seedPaidOrder(db.sql, 'void');
      const sale = await postSale(f);
      const referral = sale.entries.find((e) => e.line === 'referral');
      const voided = await post({
        key: `void:${referral?.id ?? ''}`,
        kind: 'void',
        orderId: f.orderId,
        lines: [
          {
            accountType: 'creator',
            accountId: f.referrerId,
            line: 'void_transfer',
            amountCents: -127n,
            availableAt,
            reversesEntryId: referral?.id ?? '',
          },
          { accountType: 'platform', line: 'void_transfer', amountCents: 127n, availableAt },
        ],
      });
      expect(voided.created).toBe(true);
      const [left] = await db.sql<{ cents: string }[]>`
        SELECT ledger_line_remaining(${referral?.id ?? ''})::text AS cents
      `;
      expect(left?.cents).toBe('0');
    });
  });

  describe('referral lines (plan 5.2, 12.5: one level)', () => {
    async function postWithSource(
      f: Fixture,
      key: string,
      patch: Partial<NewLedgerLine>,
    ): Promise<unknown> {
      const lines = saleLines(f);
      const { sourceIndex: _ignored, ...referral } = lines[1] as NewLedgerLine;
      lines[1] = { ...referral, ...patch };
      return post({ key, kind: 'sale', orderId: f.orderId, lines });
    }

    it('refuses a referral computed from another referral', async () => {
      const f = await seedPaidOrder(db.sql, 'chain');
      const sale = await postSale(f);
      const referralId = sale.entries.find((e) => e.line === 'referral')?.id ?? '';
      const g = await seedPaidOrder(db.sql, 'chain2');
      await expect(
        postWithSource(g, `alloc:${g.orderId}`, { sourceEntryId: referralId, orderId: f.orderId }),
      ).rejects.toThrow(/only from a commission line/);
    });

    it('refuses a referral computed from another order, or paid to the streamer themself', async () => {
      const f = await seedPaidOrder(db.sql, 'otherorder');
      const sale = await postSale(f);
      const commissionId = sale.entries[0]?.id ?? '';
      const g = await seedPaidOrder(db.sql, 'otherorder2');
      await expect(
        postWithSource(g, `alloc:${g.orderId}`, { sourceEntryId: commissionId }),
      ).rejects.toThrow(/belong to the same order/);

      const h = await seedPaidOrder(db.sql, 'selfref');
      await expect(
        postWithSource(h, `alloc:${h.orderId}`, { sourceIndex: 0, accountId: h.creatorId }),
      ).rejects.toThrow(/cannot earn a referral share on their own sale/);
    });
  });

  it('runs every check for the application role too', async () => {
    const f = await seedPaidOrder(db.sql, 'approle');
    const asAppCommitted = <T>(body: (tx: postgres.TransactionSql) => Promise<T>) =>
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        return body(tx);
      });
    const sale = await asAppCommitted((tx) =>
      insertEntryGroup(tx, {
        key: `alloc:${f.orderId}`,
        kind: 'sale',
        orderId: f.orderId,
        lines: saleLines(f),
      }),
    );
    await asAppCommitted((tx) =>
      insertEntryGroup(tx, {
        key: 'refund:re_app',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      }),
    );
    await expect(
      asAppCommitted((tx) =>
        insertEntryGroup(tx, {
          key: 'refund:re_app2',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(sale.entries),
        }),
      ),
    ).rejects.toThrow(/past zero/);
    expect(await groupsFor(f.orderId)).toBe(2);
  });
});
