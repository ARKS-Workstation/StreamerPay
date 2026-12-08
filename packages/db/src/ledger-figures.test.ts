import { describe, expect, it } from 'vitest';

import {
  creatorLedgerFigures,
  insertEntryGroup,
  type LedgerGroupInput,
  type NewLedgerLine,
  type StoredLedgerLine,
} from './ledger';
import { type PaidOrderFixture, seedPaidOrder, useMigratedDatabase } from './test-helpers';

const DAY = 86_400_000;

/** The worked referred horror sale (plan 5.4): 762 + 127 + 0 + 1651 = 2540. */
function sale(f: PaidOrderFixture, availableAt: Date): LedgerGroupInput {
  return {
    key: `alloc:${f.orderId}`,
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

/** A full refund (P4): every line reversed, on its own date, and the unreturned fee. */
function refundOf(f: PaidOrderFixture, entries: readonly StoredLedgerLine[]): LedgerGroupInput {
  const lines: NewLedgerLine[] = entries.map((e) => ({
    accountType: e.accountType,
    ...(e.accountId === null ? {} : { accountId: e.accountId }),
    line: e.line === 'referral' ? 'referral_reversal' : 'reversal',
    amountCents: -e.amountCents,
    availableAt: e.availableAt,
    reversesEntryId: e.id,
  }));
  lines.push({
    accountType: 'company_cost',
    line: 'unreturned_fee',
    amountCents: -159n,
    availableAt: new Date(),
  });
  return { key: `refund:${f.orderId}`, kind: 'refund', orderId: f.orderId, lines };
}

describe("a streamer's ledger figures for message slots (plan 11.5, 5.6)", () => {
  const db = useMigratedDatabase();
  const post = (input: LedgerGroupInput) => db.sql.begin((tx) => insertEntryGroup(tx, input));

  it('counts pending money and standing sales, net of a full refund', async () => {
    const now = new Date();
    const first = await seedPaidOrder(db.sql, 'figures_a');
    const second = await seedPaidOrder(db.sql, 'figures_b', { codeOf: first });
    const refunded = await seedPaidOrder(db.sql, 'figures_c', { codeOf: first });

    // Pending, inside its window.
    await post(sale(first, new Date(now.getTime() + 14 * DAY)));
    // Cleared: no longer pending, still a sale.
    await post(sale(second, new Date(now.getTime() - DAY)));
    // Refunded inside its window: its reversal nets it out of pending and of the sales.
    const posted = await post(sale(refunded, new Date(now.getTime() + 10 * DAY)));
    await post(refundOf(refunded, posted.entries));

    expect(await creatorLedgerFigures(db.sql, first.creatorId, now)).toEqual({
      pendingCents: 762n,
      salesCount: 2,
    });
    // The referrer's share follows the sale; a referrer has no sales of their own here.
    expect(await creatorLedgerFigures(db.sql, first.referrerId, now)).toEqual({
      pendingCents: 127n,
      salesCount: 0,
    });
    // Once every window has passed, nothing is pending.
    expect(
      await creatorLedgerFigures(db.sql, first.creatorId, new Date(now.getTime() + 30 * DAY)),
    ).toEqual({ pendingCents: 0n, salesCount: 2 });
  });

  it('is zero for a streamer with no ledger lines', async () => {
    const quiet = await seedPaidOrder(db.sql, 'figures_quiet');
    expect(await creatorLedgerFigures(db.sql, quiet.creatorId, new Date())).toEqual({
      pendingCents: 0n,
      salesCount: 0,
    });
  });
});
