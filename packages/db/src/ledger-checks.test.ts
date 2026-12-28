import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import {
  insertEntryGroup,
  type LedgerGroupInput,
  type NewLedgerLine,
  type StoredLedgerLine,
} from './ledger';
import {
  type PaidOrderFixture as Fixture,
  payOut,
  recordReferralVoid,
  seedPaidOrder,
  useMigratedDatabase,
} from './test-helpers';

const N = 2540n;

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
  const db = useMigratedDatabase();

  const post = (input: LedgerGroupInput) => db.sql.begin((tx) => insertEntryGroup(tx, input));

  /** Posts a boost and claims the streamer's boost slot in the same transaction (T18). */
  const postBoost = (input: LedgerGroupInput, slot = 1) =>
    db.sql.begin(async (tx) => {
      const result = await insertEntryGroup(tx, input);
      const creator = input.lines.find((l) => l.line === 'boost')?.accountId ?? null;
      await tx`
        INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
        VALUES (${creator}, ${slot}, ${input.orderId ?? null}, ${result.groupId})
      `;
      return result;
    });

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
      const boost = await postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      expect(boost.created).toBe(true);

      const g = await seedPaidOrder(db.sql, 'boostbad');
      await postSale(g);
      await expect(
        postBoost({
          key: `boost:${g.orderId}`,
          kind: 'boost',
          orderId: g.orderId,
          lines: [
            boostLines(g)[0] as NewLedgerLine,
            { ...(boostLines(g)[1] as NewLedgerLine), amountCents: -500n },
          ],
        }),
      ).rejects.toThrow(/\(boost\) sums to 8 cents but must sum to 0/);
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

    it('refuses a line added to a posting after its transaction', async () => {
      const f = await seedPaidOrder(db.sql, 'latecomer');
      await postSale(f);
      const { groupId } = await postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      await expect(
        db.sql.begin(
          (tx) => tx`
            INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type,
              account_id, line, amount_cents, available_at)
            VALUES (${groupId}, 9, ${f.orderId}, 'creator', ${f.creatorId}, 'boost', 1, now())
          `,
        ),
      ).rejects.toThrow(/lines are added to a posting only in the transaction that creates it/);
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
      ).rejects.toThrow(/ledger_entry_groups_order_required/);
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
      await postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      await expect(
        postBoost({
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
        postBoost({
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
      const boost = await postBoost({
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

    it('fails a refund that does not reverse every line in full (full refunds only, P4)', async () => {
      const f = await seedPaidOrder(db.sql, 'refundpart');
      const sale = await postSale(f);
      await expect(
        post({
          key: 'refund:re_part',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(sale.entries.slice(0, 1)),
        }),
      ).rejects.toThrow(/a refund leaves every line of the order at zero/);
    });

    it('fails a refund that sums to minus N by leaving a boost line in place', async () => {
      const f = await seedPaidOrder(db.sql, 'slack');
      const sale = await postSale(f);
      const boost = await postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      // -254 off the commission and -508 off the streamer's boost, but nothing off the
      // publisher's -508: the lines sum to -N, yet 508 would move from publisher to streamer.
      const lines = [...reversalOf(sale.entries), ...reversalOf(boost.entries.slice(0, 1))];
      lines[0] = { ...(lines[0] as NewLedgerLine), amountCents: -254n };
      await expect(
        post({ key: 'refund:re_slack', kind: 'refund', orderId: f.orderId, lines }),
      ).rejects.toThrow(/leaves every line of the order at zero/);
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

    it('refuses posting under REPEATABLE READ or SERIALIZABLE, whose snapshot the locks cannot refresh', async () => {
      for (const level of ['repeatable read', 'serializable'] as const) {
        const f = await seedPaidOrder(db.sql, level === 'serializable' ? 'iso_sr' : 'iso_rr');
        await expect(
          db.sql.begin(`isolation level ${level}`, (tx) =>
            insertEntryGroup(tx, {
              key: `alloc:${f.orderId}`,
              kind: 'sale',
              orderId: f.orderId,
              lines: saleLines(f),
            }),
          ),
        ).rejects.toThrow(/post to the ledger under READ COMMITTED/);
        const sale = await postSale(f);
        await expect(
          db.sql.begin(`isolation level ${level}`, (tx) =>
            insertEntryGroup(tx, {
              key: `refund:re_${level === 'serializable' ? 'sr' : 'rr'}`,
              kind: 'refund',
              orderId: f.orderId,
              lines: reversalOf(sale.entries),
            }),
          ),
        ).rejects.toThrow(/post to the ledger under READ COMMITTED/);
      }
    });

    it("checks one order's postings one transaction at a time", async () => {
      const f = await seedPaidOrder(db.sql, 'orderlock');
      const sale = await postSale(f);
      // The refund is checked early and holds the order's lock while it sleeps; a boost posted
      // meanwhile must wait, then see the refund and be refused.
      const refund = db.sql.begin(async (tx) => {
        await insertEntryGroup(tx, {
          key: 'refund:re_lock',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(sale.entries),
        });
        await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        await tx`SELECT pg_sleep(0.4)`;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const boost = postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      const results = await Promise.allSettled([refund, boost]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(
        /a boost tops up the streamer credited on the order's standing sale/,
      );
    });

    it('lets a won dispute put the money back and a later refund reverse it again', async () => {
      const f = await seedPaidOrder(db.sql, 'won');
      const sale = await postSale(f);
      // The referrer was already paid, so the company absorbs the referral share's reversal (T23).
      await payOut(db.sql, f.referrerId, [sale.entries[1]?.id ?? '']);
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
        // The referral share stays paid, so the company absorbs it again.
        lines: reversalOf(sale.entries, 'referrer_absorbed'),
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
      ).rejects.toThrow(/a reversal line cannot reverse a referral line/);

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
      ).rejects.toThrow(/a referrer_absorbed line cannot reverse a commission line/);
    });

    it('moves a voided referral share to the platform in a zero-sum group (plan 12.3)', async () => {
      const f = await seedPaidOrder(db.sql, 'void');
      const sale = await postSale(f);
      const referral = sale.entries.find((e) => e.line === 'referral');
      await recordReferralVoid(db.sql, f.creatorId);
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

    // What a founder or a check took back: `payout-refunds.test.ts`.
    it('does not take a share by a void whose sale a refund took back: that is put back first', async () => {
      const f = await seedPaidOrder(db.sql, 'voidborne');
      const sale = await postSale(f);
      const referral = sale.entries[1] as StoredLedgerLine;
      const payoutId = await payOut(db.sql, f.referrerId, [referral.id], { to: 'exported' });
      const refund = await post({
        ...{ key: 'refund:re_borne', kind: 'refund', orderId: f.orderId },
        lines: reversalOf(sale.entries, 'referrer_absorbed'),
      });
      await db.sql.begin(async (tx) => {
        await tx`
          UPDATE payouts SET status = 'failed', failure = 'not_sent', failed_at = now(),
            failure_reason = 'x' WHERE id = ${payoutId}
        `;
        await tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${payoutId}`;
      });
      await recordReferralVoid(db.sql, f.creatorId);
      const borne = refund.entries.find(({ line }) => line === 'referrer_absorbed');
      const lines = [
        {
          ...{ accountType: 'company_cost', line: 'referrer_absorbed', amountCents: 127n },
          ...{ availableAt, reversesEntryId: borne?.id ?? '' },
        },
        {
          ...{ accountType: 'creator', accountId: f.referrerId, line: 'void_transfer' },
          ...{ amountCents: -127n, availableAt, reversesEntryId: referral.id },
        },
      ] satisfies NewLedgerLine[];
      await expect(
        post({ key: `void:${f.orderId}`, kind: 'void', orderId: f.orderId, lines }),
      ).rejects.toThrow('gives the company back what it bore of the share that it takes');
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

  describe('what a sale pays (plan 5.2, 5.7)', () => {
    const line = (
      accountType: NewLedgerLine['accountType'],
      l: NewLedgerLine['line'],
      amountCents: bigint,
      accountId?: string,
    ): NewLedgerLine => ({
      accountType,
      line: l,
      amountCents,
      availableAt,
      ...(accountId === undefined ? {} : { accountId }),
    });

    it('posts an unreferred credited sale and a no-code sale', async () => {
      const f = await seedPaidOrder(db.sql, 'unreferred', { referred: false });
      const credited = await post({
        key: `alloc:${f.orderId}`,
        kind: 'sale',
        orderId: f.orderId,
        lines: [
          line('creator', 'commission', 762n, f.creatorId),
          line('platform', 'platform_share', 127n),
          line('publisher', 'publisher_share', 1651n, f.publisherId),
        ],
      });
      expect(credited.created).toBe(true);
      const g = await seedPaidOrder(db.sql, 'nocode', { attribution: 'no_code' });
      const noCode = await post({
        key: `alloc:${g.orderId}`,
        kind: 'sale',
        orderId: g.orderId,
        lines: [
          line('platform', 'platform_share', 127n),
          line('publisher', 'publisher_share', 2413n, g.publisherId),
        ],
      });
      expect(noCode.created).toBe(true);
    });

    it('pays a commission only on a credited order, to the creator whose code it carries', async () => {
      for (const attribution of ['no_code', 'self_purchase', 'free_copy'] as const) {
        const f = await seedPaidOrder(db.sql, `nc_${attribution.slice(0, 4)}`, { attribution });
        await expect(
          post({
            key: `alloc:${f.orderId}`,
            kind: 'sale',
            orderId: f.orderId,
            lines: saleLines(f),
          }),
        ).rejects.toThrow(new RegExp(`a ${attribution} order has no commission line`));
      }
      const f = await seedPaidOrder(db.sql, 'nocommission');
      await expect(
        post({
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: [
            line('platform', 'platform_share', 127n),
            line('publisher', 'publisher_share', 2413n, f.publisherId),
          ],
        }),
      ).rejects.toThrow(/a credited order has exactly one commission line/);
      const g = await seedPaidOrder(db.sql, 'wrongcreator');
      await expect(
        post({
          key: `alloc:${g.orderId}`,
          kind: 'sale',
          orderId: g.orderId,
          lines: [
            line('creator', 'commission', 762n, g.referrerId),
            line('platform', 'platform_share', 127n),
            line('publisher', 'publisher_share', 1651n, g.publisherId),
          ],
        }),
      ).rejects.toThrow(/the commission goes to the creator whose code the order carries/);
      const h = await seedPaidOrder(db.sql, 'unattributed', { attribution: null });
      await expect(
        post({ key: `alloc:${h.orderId}`, kind: 'sale', orderId: h.orderId, lines: saleLines(h) }),
      ).rejects.toThrow(/is attributed before its sale is posted/);
    });

    it("pays the game's publisher, and gives the platform nothing on a referred sale", async () => {
      const [other] = await db.sql<{ id: string }[]>`
        INSERT INTO publishers (name) VALUES ('Another studio') RETURNING id
      `;
      const f = await seedPaidOrder(db.sql, 'otherpub');
      await expect(
        post({
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: saleLines({ ...f, publisherId: other?.id ?? '' }),
        }),
      ).rejects.toThrow(/one line for the game's publisher/);
      const g = await seedPaidOrder(db.sql, 'referredplat');
      const lines = saleLines(g);
      lines[2] = { ...(lines[2] as NewLedgerLine), amountCents: 127n };
      lines[3] = { ...(lines[3] as NewLedgerLine), amountCents: 1524n };
      await expect(
        post({ key: `alloc:${g.orderId}`, kind: 'sale', orderId: g.orderId, lines }),
      ).rejects.toThrow(/a referred sale gives the platform nothing/);
    });
  });

  describe('boosts (plan 5.3)', () => {
    it('need an order and a standing sale that paid the same streamer and publisher', async () => {
      const f = await seedPaidOrder(db.sql, 'boostorder');
      await expect(
        postBoost({
          key: `boost:orphan_${f.orderId}`,
          kind: 'boost',
          lines: boostLines(f).map((l) => ({ ...l, orderId: undefined })),
        }),
      ).rejects.toThrow(/ledger_entry_groups_order_required/);
      const boost = (g: Fixture, key = `boost:${g.orderId}`) =>
        postBoost({ key, kind: 'boost', orderId: g.orderId, lines: boostLines(g) });
      // No sale yet.
      await expect(boost(f)).rejects.toThrow(/a boost tops up the streamer credited/);
      // A boost for someone the sale did not credit.
      const sale = await postSale(f);
      await expect(boost({ ...f, creatorId: f.referrerId })).rejects.toThrow(
        /a boost tops up the streamer credited/,
      );
      // A boost after the sale was refunded.
      await post({
        key: 'refund:re_boost',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      });
      await expect(boost(f)).rejects.toThrow(/a boost tops up the streamer credited/);
    });
  });

  describe('voids (plan 12.3)', () => {
    it('refuse a void that debits without reversing a referral, or that moves a commission', async () => {
      const f = await seedPaidOrder(db.sql, 'voidbad');
      const sale = await postSale(f);
      await expect(
        post({
          key: `void:loose_${f.orderId}`,
          kind: 'void',
          orderId: f.orderId,
          lines: [
            {
              accountType: 'creator',
              accountId: f.creatorId,
              line: 'void_transfer',
              amountCents: -762n,
              availableAt,
            },
            { accountType: 'platform', line: 'void_transfer', amountCents: 762n, availableAt },
          ],
        }),
      ).rejects.toThrow(/a void group cannot hold these lines/);
      await expect(
        post({
          key: `void:commission_${f.orderId}`,
          kind: 'void',
          orderId: f.orderId,
          lines: [
            {
              accountType: 'creator',
              accountId: f.creatorId,
              line: 'void_transfer',
              amountCents: -762n,
              availableAt,
              reversesEntryId: sale.entries[0]?.id ?? '',
            },
            { accountType: 'platform', line: 'void_transfer', amountCents: 762n, availableAt },
          ],
        }),
      ).rejects.toThrow(/a void_transfer line cannot reverse a commission line/);
    });

    it("make a later refund reverse the platform's side of the void too; a void is never undone", async () => {
      const f = await seedPaidOrder(db.sql, 'voidrefund');
      const sale = await postSale(f);
      const referral = sale.entries[1] as StoredLedgerLine;
      await recordReferralVoid(db.sql, f.creatorId);
      const voided = await post({
        key: `void:${referral.id}`,
        kind: 'void',
        orderId: f.orderId,
        lines: [
          {
            accountType: 'creator',
            accountId: f.referrerId,
            line: 'void_transfer',
            amountCents: -127n,
            availableAt,
            reversesEntryId: referral.id,
          },
          { accountType: 'platform', line: 'void_transfer', amountCents: 127n, availableAt },
        ],
      });
      const notReferral = sale.entries.filter((e) => e.line !== 'referral');
      // The void cannot be undone.
      await expect(
        post({
          key: 'refund:re_unvoid',
          kind: 'refund',
          orderId: f.orderId,
          lines: [
            ...reversalOf(notReferral),
            ...reversalOf(voided.entries.slice(0, 1)).map((l) => ({
              ...l,
              line: 'reversal' as const,
            })),
          ],
        }),
      ).rejects.toThrow(/a reversal line cannot reverse a void_transfer line/);
      // Leaving the platform's 127 in place is not a full refund.
      await expect(
        post({
          key: 'refund:re_void_short',
          kind: 'refund',
          orderId: f.orderId,
          lines: reversalOf(notReferral),
        }),
      ).rejects.toThrow(/leaves every line of the order at zero/);
      const refund = await post({
        key: 'refund:re_void',
        kind: 'refund',
        orderId: f.orderId,
        lines: [...reversalOf(notReferral), ...reversalOf(voided.entries.slice(1))],
      });
      expect(refund.entries.reduce((sum, e) => sum + e.amountCents, 0n)).toBe(-N);
    });
  });

  describe('company fees stay outside N (plan 5.1, 5.5)', () => {
    it('never let a fee line and an N line reverse each other', async () => {
      const f = await seedPaidOrder(db.sql, 'feecross');
      const sale = await postSale(f);
      const fee = await post({
        key: `cost:fee_${f.orderId}`,
        kind: 'cost',
        orderId: f.orderId,
        lines: [
          {
            accountType: 'company_cost',
            line: 'dispute_fee_returned',
            amountCents: 762n,
            availableAt,
          },
        ],
      });
      // Keep the commission and "reverse" the fee instead: the lines would still sum to -N.
      await expect(
        post({
          key: 'refund:re_feecross',
          kind: 'refund',
          orderId: f.orderId,
          lines: [
            ...reversalOf(sale.entries.slice(1)),
            {
              accountType: 'company_cost',
              line: 'reversal',
              amountCents: -762n,
              availableAt,
              reversesEntryId: fee.entries[0]?.id ?? '',
            },
          ],
        }),
      ).rejects.toThrow(/a reversal line cannot reverse a dispute_fee_returned line/);
      await expect(
        post({
          key: 'refund:re_feecross2',
          kind: 'refund',
          orderId: f.orderId,
          lines: [
            ...reversalOf(sale.entries),
            {
              accountType: 'company_cost',
              line: 'unreturned_fee',
              amountCents: -159n,
              availableAt,
              reversesEntryId: sale.entries[2]?.id ?? '',
            },
          ],
        }),
      ).rejects.toThrow(/a unreturned_fee line cannot reverse a platform_share line/);
    });

    it('let a refund or dispute of an order with nothing allocated carry only its fee', async () => {
      // Charged 1.00 with a 1.59 fee: N is -59, so nothing was allocated (plan 5.2 step 5).
      const f = await seedPaidOrder(db.sql, 'negative', { totalCents: 100 });
      const refund = await post({
        key: 'refund:re_negative',
        kind: 'refund',
        orderId: f.orderId,
        lines: [
          { accountType: 'company_cost', line: 'unreturned_fee', amountCents: -159n, availableAt },
        ],
      });
      expect(refund.created).toBe(true);
    });
  });

  describe('failed refunds and won disputes (plan 5.5)', () => {
    it('negate every line of one refund, and only a refund', async () => {
      const f = await seedPaidOrder(db.sql, 'negatepart');
      const sale = await postSale(f);
      const refund = await post({
        key: 'refund:re_negpart',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      });
      await expect(
        post({
          key: 'refund_failed:re_negpart',
          kind: 'refund_failed',
          orderId: f.orderId,
          lines: negationOf(refund.entries.slice(0, 2)),
        }),
      ).rejects.toThrow(/a refund_failed negates every line of the refund group it answers/);
      await expect(
        post({
          key: 'dispute:dp_negpart:reinstated',
          kind: 'dispute_reinstated',
          orderId: f.orderId,
          lines: negationOf(refund.entries),
        }),
      ).rejects.toThrow(
        /a dispute_reinstated negates the lines of one earlier dispute_withdrawn group/,
      );
    });
  });

  describe('line order within a posting', () => {
    it('needs a referral to come after the commission it is computed from', async () => {
      const f = await seedPaidOrder(db.sql, 'order1');
      const lines = saleLines(f);
      const reordered = [
        { ...(lines[1] as NewLedgerLine), sourceIndex: 1 },
        lines[0],
        lines[2],
        lines[3],
      ];
      await expect(
        post({
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: reordered as NewLedgerLine[],
        }),
      ).rejects.toThrow(/must point at an earlier line/);

      const g = await seedPaidOrder(db.sql, 'order2');
      const commissionId = randomUUID();
      await expect(
        db.sql.begin(async (tx) => {
          const [group] = await tx<{ id: string }[]>`
            INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
            VALUES (${`alloc:${g.orderId}`}, 'sale', ${g.orderId}) RETURNING id
          `;
          await tx`
            INSERT INTO ledger_entries (id, entry_group_id, position, order_id, account_type,
              account_id, line, amount_cents, source_entry_id, available_at)
            VALUES
              (${randomUUID()}, ${group?.id ?? ''}, 0, ${g.orderId}, 'creator', ${g.referrerId},
                'referral', 127, ${commissionId}, now()),
              (${commissionId}, ${group?.id ?? ''}, 1, ${g.orderId}, 'creator', ${g.creatorId},
                'commission', 762, NULL, now())
          `;
        }),
      ).rejects.toThrow(/the commission line is posted before the referral computed from it/);
    });
  });

  describe('postings follow the order of events (review round 2)', () => {
    const feeOnly = (orderId: string, key: string, kind: 'refund' | 'dispute_withdrawn') =>
      post({
        key,
        kind,
        orderId,
        lines: [
          {
            accountType: 'company_cost',
            line: kind === 'refund' ? 'unreturned_fee' : 'dispute_fee',
            amountCents: kind === 'refund' ? -159n : -1500n,
            availableAt,
          },
        ],
      });

    it('refuses a refund or dispute before the sale of an order with N above zero', async () => {
      const f = await seedPaidOrder(db.sql, 'presale');
      await expect(feeOnly(f.orderId, 'refund:re_presale', 'refund')).rejects.toThrow(
        /no sale posted: post its sale before its refund/,
      );
      await expect(
        feeOnly(f.orderId, 'dispute:dp_presale:withdrawn', 'dispute_withdrawn'),
      ).rejects.toThrow(/post its sale before its dispute_withdrawn/);
    });

    it('refuses a fee-only refund racing the sale it should reverse', async () => {
      const f = await seedPaidOrder(db.sql, 'presalerace');
      const sale = db.sql.begin(async (tx) => {
        await insertEntryGroup(tx, {
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: saleLines(f),
        });
        await tx`SELECT pg_sleep(0.4)`;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const refund = feeOnly(f.orderId, 'refund:re_presalerace', 'refund');
      const results = await Promise.allSettled([sale, refund]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    });

    it('posts nothing for an order with N of zero or less', async () => {
      for (const [name, totalCents] of [
        ['zero_n', 159],
        ['neg_n', 100],
      ] as const) {
        const f = await seedPaidOrder(db.sql, name, { attribution: 'no_code', totalCents });
        await expect(
          post({
            key: `alloc:${f.orderId}`,
            kind: 'sale',
            orderId: f.orderId,
            lines: [
              { accountType: 'platform', line: 'platform_share', amountCents: 0n, availableAt },
              {
                accountType: 'publisher',
                accountId: f.publisherId,
                line: 'publisher_share',
                amountCents: 0n,
                availableAt,
              },
            ],
          }),
        ).rejects.toThrow(/post nothing and flag it/);
      }
    });

    it('lets a dispute on an already refunded charge post only its fee, and its reinstatement only the returned fee', async () => {
      const f = await seedPaidOrder(db.sql, 'refundeddispute');
      const sale = await postSale(f);
      const refund = await post({
        key: 'refund:re_rd',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(sale.entries),
      });
      await feeOnly(f.orderId, 'dispute:dp_rd:withdrawn', 'dispute_withdrawn');
      const won = await post({
        key: 'dispute:dp_rd:reinstated',
        kind: 'dispute_reinstated',
        orderId: f.orderId,
        lines: [
          {
            accountType: 'company_cost',
            line: 'dispute_fee_returned',
            amountCents: 1500n,
            availableAt,
          },
        ],
      });
      expect(won.created).toBe(true);
      // A failed refund still has to put back every line the refund took.
      await expect(
        post({
          key: 'refund_failed:re_rd',
          kind: 'refund_failed',
          orderId: f.orderId,
          lines: [
            { accountType: 'company_cost', line: 'unreturned_fee', amountCents: 159n, availableAt },
          ],
        }),
      ).rejects.toThrow(/a refund_failed negates every line of the refund group it answers/);
      expect(refund.created).toBe(true);
    });
  });

  describe('boost limits (review round 2, T18)', () => {
    it('allows one top-up line and one publisher line, no larger than the publisher share', async () => {
      const f = await seedPaidOrder(db.sql, 'boosttwice');
      await postSale(f);
      await expect(
        postBoost({
          key: `boost:${f.orderId}`,
          kind: 'boost',
          orderId: f.orderId,
          lines: [...boostLines(f), ...boostLines(f)],
        }),
      ).rejects.toThrow(/a boost has one top-up line and one publisher line/);
      await expect(
        postBoost({
          key: `boost:${f.orderId}`,
          kind: 'boost',
          orderId: f.orderId,
          lines: boostLines(f, 1652n),
        }),
      ).rejects.toThrow(/from no more than its publisher's share/);
    });

    it("claims the streamer's own boost slot in the same transaction", async () => {
      const f = await seedPaidOrder(db.sql, 'noslot');
      await postSale(f);
      await expect(
        post({
          key: `boost:${f.orderId}`,
          kind: 'boost',
          orderId: f.orderId,
          lines: boostLines(f),
        }),
      ).rejects.toThrow(/claims the streamer's boost slot/);
      await expect(
        db.sql.begin(async (tx) => {
          const { groupId } = await insertEntryGroup(tx, {
            key: `boost:${f.orderId}`,
            kind: 'boost',
            orderId: f.orderId,
            lines: boostLines(f),
          });
          await tx`
            INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
            VALUES (${f.referrerId}, 1, ${f.orderId}, ${groupId})
          `;
        }),
      ).rejects.toThrow(/claims the streamer's boost slot/);
    });

    it('keeps the platform and publisher shares on their own accounts', async () => {
      const f = await seedPaidOrder(db.sql, 'shareacct');
      for (const [index, constraint] of [
        [2, 'ledger_entries_platform_share_account'],
        [3, 'ledger_entries_publisher_share_account'],
      ] as const) {
        const lines = saleLines(f);
        lines[index] = {
          ...(lines[index] as NewLedgerLine),
          accountType: 'creator',
          accountId: f.referrerId,
        };
        await expect(
          post({ key: `alloc:${f.orderId}`, kind: 'sale', orderId: f.orderId, lines }),
        ).rejects.toThrow(new RegExp(constraint));
      }
    });
  });

  describe('attribution after the sale (plan 13)', () => {
    /** The self-purchase re-split: commission to the publisher, referral to the platform, boost back. */
    function reattribution(
      f: Fixture,
      sale: readonly StoredLedgerLine[],
      boost: readonly StoredLedgerLine[],
    ): LedgerGroupInput {
      const commission = sale[0] as StoredLedgerLine;
      const referral = sale[1] as StoredLedgerLine;
      return {
        key: `reattribution:${f.orderId}`,
        kind: 'reattribution',
        orderId: f.orderId,
        lines: [
          ...reversalOf([commission, referral]),
          ...reversalOf(boost),
          {
            accountType: 'publisher',
            accountId: f.publisherId,
            line: 'publisher_share',
            amountCents: commission.amountCents,
            availableAt,
          },
          {
            accountType: 'platform',
            line: 'platform_share',
            amountCents: referral.amountCents,
            availableAt,
          },
        ],
      };
    }

    it('fixes the attribution once the sale is posted, except a later self-purchase match', async () => {
      const f = await seedPaidOrder(db.sql, 'fixedattr');
      await postSale(f);
      await expect(
        db.sql`UPDATE orders SET attribution = 'no_code' WHERE id = ${f.orderId}`,
      ).rejects.toThrow(/attribution is fixed once its sale is posted/);
      // The self-purchase match without its reattribution leaves the commission standing.
      await expect(
        db.sql`UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}' WHERE id = ${f.orderId}`,
      ).rejects.toThrow(/post its reattribution in the same transaction/);
    });

    it("moves a self-purchase's commission to the publisher, referral to the platform, and takes back the boost", async () => {
      const f = await seedPaidOrder(db.sql, 'selfbuy');
      const sale = await postSale(f);
      const boost = await postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      // Not while the order is still credited.
      await expect(post(reattribution(f, sale.entries, boost.entries))).rejects.toThrow(
        /follows a change of the order's attribution from credited to self_purchase/,
      );
      // Not to the platform instead of the publisher.
      await expect(
        db.sql.begin(async (tx) => {
          await tx`UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}' WHERE id = ${f.orderId}`;
          const wrong = reattribution(f, sale.entries, boost.entries);
          await insertEntryGroup(tx, {
            ...wrong,
            lines: wrong.lines.map((l) =>
              l.line === 'publisher_share' && l.reversesEntryId === undefined
                ? {
                    accountType: 'platform',
                    line: 'platform_share',
                    amountCents: l.amountCents,
                    availableAt,
                  }
                : l,
            ),
          });
        }),
      ).rejects.toThrow(
        /moves the commission to the publisher and the referral share to the platform/,
      );
      const moved = await db.sql.begin(async (tx) => {
        await tx`UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}' WHERE id = ${f.orderId}`;
        return insertEntryGroup(tx, reattribution(f, sale.entries, boost.entries));
      });
      expect(moved.entries.reduce((sum, e) => sum + e.amountCents, 0n)).toBe(0n);
      const net = await db.sql<{ account_type: string; cents: string }[]>`
        SELECT account_type, sum(amount_cents)::text AS cents FROM ledger_entries
        WHERE order_id = ${f.orderId} GROUP BY account_type ORDER BY account_type
      `;
      expect(net).toEqual([
        { account_type: 'creator', cents: '0' },
        { account_type: 'platform', cents: '127' },
        { account_type: 'publisher', cents: '2413' },
      ]);
      // A later refund reverses the moved shares too.
      const originals = await db.sql<{ entry_id: string }[]>`
        SELECT entry_id FROM ledger_order_originals(${f.orderId}) WHERE remaining <> 0
      `;
      const left = [...sale.entries, ...moved.entries].filter((e) =>
        originals.some((o) => o.entry_id === e.id),
      );
      const refund = await post({
        key: 'refund:re_selfbuy',
        kind: 'refund',
        orderId: f.orderId,
        lines: reversalOf(left),
      });
      expect(refund.created).toBe(true);
    });
  });

  describe('review round 3', () => {
    it('makes a failed refund or won dispute on a self-purchase bring its reattribution along', async () => {
      const f = await seedPaidOrder(db.sql, 'r3won');
      const sale = await postSale(f);
      const boost = await postBoost({
        key: `boost:${f.orderId}`,
        kind: 'boost',
        orderId: f.orderId,
        lines: boostLines(f),
      });
      const withdrawn = await post({
        key: 'dispute:dp_r3:withdrawn',
        kind: 'dispute_withdrawn',
        orderId: f.orderId,
        lines: [...reversalOf(sale.entries), ...reversalOf(boost.entries)],
      });
      // The self-purchase match while everything is reversed: nothing to move, and an empty
      // reattribution is refused so it cannot use up the order's one reattribution.
      await expect(
        db.sql.begin(async (tx) => {
          await tx`UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}' WHERE id = ${f.orderId}`;
          await insertEntryGroup(tx, {
            key: `reattribution:${f.orderId}`,
            kind: 'reattribution',
            orderId: f.orderId,
            lines: [
              {
                accountType: 'publisher',
                accountId: f.publisherId,
                line: 'publisher_share',
                amountCents: 0n,
                availableAt,
              },
            ],
          });
        }),
      ).rejects.toThrow(/moves a commission, referral or boost that is still there/);
      await db.sql`UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}' WHERE id = ${f.orderId}`;
      // Winning the dispute alone would put the commission, referral and boost back.
      await expect(
        post({
          key: 'dispute:dp_r3:reinstated',
          kind: 'dispute_reinstated',
          orderId: f.orderId,
          lines: negationOf(withdrawn.entries),
        }),
      ).rejects.toThrow(/is not credited: post its reattribution in the same transaction/);
      await db.sql.begin(async (tx) => {
        await insertEntryGroup(tx, {
          key: 'dispute:dp_r3:reinstated',
          kind: 'dispute_reinstated',
          orderId: f.orderId,
          lines: negationOf(withdrawn.entries),
        });
        await insertEntryGroup(tx, {
          key: `reattribution:${f.orderId}`,
          kind: 'reattribution',
          orderId: f.orderId,
          lines: [
            ...reversalOf(sale.entries.slice(0, 2)),
            ...reversalOf(boost.entries),
            {
              accountType: 'publisher',
              accountId: f.publisherId,
              line: 'publisher_share',
              amountCents: 762n,
              availableAt,
            },
            { accountType: 'platform', line: 'platform_share', amountCents: 127n, availableAt },
          ],
        });
      });
      const [creators] = await db.sql<{ cents: string }[]>`
        SELECT coalesce(sum(amount_cents), 0)::text AS cents FROM ledger_entries
        WHERE order_id = ${f.orderId} AND account_type = 'creator'
      `;
      expect(creators?.cents).toBe('0');
    });

    it('keeps one transaction per posting even when several arrive in one message', async () => {
      const f = await seedPaidOrder(db.sql, 'r3onemsg');
      const group = randomUUID();
      const line = (position: number, cents: number) => `
        INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, line,
          amount_cents, available_at)
        VALUES ('${group}', ${position}, '${f.orderId}', 'company_cost', 'unreturned_fee', ${cents}, now());`;
      // One simple-query message, two transactions: they share transaction_timestamp().
      const single = postgres(db.url, { max: 1, onnotice: () => undefined });
      try {
        await expect(
          single.unsafe(`
            BEGIN;
            INSERT INTO ledger_entry_groups (id, idempotency_key, kind, order_id)
            VALUES ('${group}', 'cost:r3onemsg', 'cost', '${f.orderId}');
            ${line(0, -159)}
            COMMIT;
            BEGIN;
            ${line(1, 100000)}
            COMMIT;
          `),
        ).rejects.toThrow(/only in the transaction that creates it/);
      } finally {
        await single.end();
      }
      const [count] = await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ledger_entries WHERE entry_group_id = ${group}
      `;
      expect(count?.n).toBe(1);
    });

    it('refuses an empty or NULL attribution after the sale, and lets the payment post the sale first', async () => {
      const f = await seedPaidOrder(db.sql, 'r3null');
      await postSale(f);
      await expect(
        db.sql`UPDATE orders SET attribution = NULL WHERE id = ${f.orderId}`,
      ).rejects.toThrow(/attribution is fixed once its sale is posted/);

      // The payment transaction may post the sale and then write the attribution.
      const g = await seedPaidOrder(db.sql, 'r3order', { attribution: null });
      await db.sql.begin(async (tx) => {
        await insertEntryGroup(tx, {
          key: `alloc:${g.orderId}`,
          kind: 'sale',
          orderId: g.orderId,
          lines: saleLines(g),
        });
        await tx`UPDATE orders SET attribution = 'credited' WHERE id = ${g.orderId}`;
      });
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
