import { randomUUID } from 'node:crypto';

import { snapshot as termsSnapshot, terms } from '@sp/config';
import { allocate } from '@sp/ledger';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  newOrderSnapshot,
  orderSnapshotJson,
  OrderSnapshotError,
  readOrderSnapshot,
  type NewOrder,
} from './index';

const code = { id: randomUUID(), code: 'MAYA', creatorId: randomUUID(), source: 'link' as const };
const legal = { buyerTerms: '1.0', refundPolicy: '1.1', gameLicence: '0.1.0-draft' };

const order = (change: Partial<NewOrder> = {}): NewOrder => ({
  terms: termsSnapshot('horror'),
  code,
  trackingTag: 'panel',
  referrerCreatorId: null,
  legal,
  withdrawal: null,
  ...change,
});

/** Through the database and back: JSON text, then the reader. */
const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("an order's snapshot (plan 6.3)", () => {
  it('holds the price, the code, the split and the rules of the day the order was placed', () => {
    const referrerCreatorId = randomUUID();
    const consentedAt = new Date('2027-10-01T09:00:00.123Z');
    const snapshot = newOrderSnapshot(
      order({ referrerCreatorId, withdrawal: { consentedAt, version: '1.2' } }),
    );
    expect(snapshot).toEqual({
      termsVersion: termsSnapshot('horror').terms_version,
      game: 'horror',
      listPriceCents: 2999n,
      discountBps: 1000n,
      discountCents: 300n,
      priceCents: 2699n,
      code,
      trackingTag: 'panel',
      referrerCreatorId,
      rates: {
        creator_bps: 3000n,
        platform_bps: 500n,
        referral_bps: 500n,
        boost_creator_bps: 5000n,
      },
      boostSales: 5,
      refundWindowDays: 14,
      refundMaxPlayMinutes: 120,
      legal,
      withdrawal: { consentedAt, version: '1.2' },
    });
    expect(readOrderSnapshot(stored(orderSnapshotJson(snapshot)))).toEqual(snapshot);
  });

  it('takes nothing off without a code (plan 5.2 step 2, 5.4)', () => {
    const prices = Object.fromEntries(
      terms.games.map((game) => [
        game.slug,
        [
          newOrderSnapshot(order({ terms: termsSnapshot(game.slug) })).priceCents,
          newOrderSnapshot(order({ terms: termsSnapshot(game.slug), code: null })).priceCents,
        ],
      ]),
    );
    expect(prices).toEqual({ horror: [2699n, 2999n], cozy: [899n, 999n], szr: [1169n, 1299n] });
    expect(newOrderSnapshot(order({ code: null }))).toMatchObject({
      code: null,
      discountBps: 0n,
      discountCents: 0n,
    });
  });

  it('keeps cents as text, so a large amount loses no digit', () => {
    const json = orderSnapshotJson(newOrderSnapshot(order()));
    expect(json).toMatchObject({
      list_price_cents: '2999',
      discount_cents: '300',
      price_cents: '2699',
      creator_bps: 3000,
    });
    const large = {
      ...json,
      list_price_cents: '900719925474099300',
      code_discount_bps: 0,
      discount_cents: '0',
      price_cents: '900719925474099300',
      code: null,
    };
    expect(readOrderSnapshot(stored(large)).priceCents).toBe(900_719_925_474_099_300n);
  });

  it('gives the ledger rates it can share a sale with', () => {
    const { rates } = newOrderSnapshot(order());
    expect(allocate({ n: 2540n, attribution: 'credited', referred: false, rates })).toMatchObject({
      kind: 'post',
      lines: [{ amount: 762n }, { amount: 127n }, { amount: 1651n }],
    });
  });

  it('refuses a snapshot that is not one, naming the field and never its value', () => {
    const json = orderSnapshotJson(newOrderSnapshot(order()));
    const broken: [string, unknown, string][] = [
      ['nothing', null, 'the whole'],
      ['the empty one', {}, 'the whole'],
      ['another version', { ...json, version: 2 }, 'version'],
      ['a number of cents', { ...json, price_cents: 2699 }, 'price_cents'],
      ['cents with a point', { ...json, price_cents: '26.99' }, 'price_cents'],
      ['negative cents', { ...json, discount_cents: '-300' }, 'discount_cents'],
      ['a share above 100%', { ...json, creator_bps: 10_001 }, 'creator_bps'],
      ['a share that is not whole', { ...json, creator_bps: 0.3 }, 'creator_bps'],
      ['a game that is no slug', { ...json, game: 'Horror' }, 'game'],
      ['another source', { ...json, code: { ...json.code, source: 'none' } }, 'code'],
      ['no window', { ...json, refund_window_days: 0 }, 'refund_window_days'],
      ['no versions', { ...json, legal: {} }, 'legal'],
      [
        'a consent without words',
        { ...json, withdrawal: { consented_at: '2027-10-01T09:00:00Z' } },
        'withdrawal',
      ],
      [
        'a free game',
        { ...json, list_price_cents: '0', discount_cents: '0', price_cents: '0' },
        'list_price_cents',
      ],
      ['another price', { ...json, price_cents: '2698' }, 'price_cents'],
      ['another discount', { ...json, discount_cents: '299' }, 'discount_cents'],
      ['a discount for nothing', { ...json, code: null }, 'a discount without a code'],
      [
        'an inviter for nobody',
        {
          ...json,
          code: null,
          code_discount_bps: 0,
          discount_cents: '0',
          price_cents: '2999',
          referrer_creator_id: randomUUID(),
        },
        'a referrer without a code',
      ],
      [
        'one who invited themselves',
        { ...json, referrer_creator_id: code.creatorId },
        'invited themselves',
      ],
      ['a boost below the share', { ...json, boost_creator_bps: 2999 }, 'boost_creator_bps'],
      ['shares above the whole', { ...json, boost_creator_bps: 9800 }, 'more than N'],
    ];
    for (const [name, value, says] of broken) {
      expect(() => readOrderSnapshot(stored(value)), name).toThrow(OrderSnapshotError);
      expect(() => readOrderSnapshot(stored(value)), name).toThrow(says);
    }
    const secret = { ...json, tracking_tag: 'someone@example.test' };
    expect(() => readOrderSnapshot(secret)).toThrow('tracking_tag');
    expect(() => readOrderSnapshot(secret)).not.toThrow('someone');
  });

  it('refuses to build one that could not be read', () => {
    expect(() => newOrderSnapshot(order({ trackingTag: 'no spaces here' }))).toThrow(
      'tracking_tag',
    );
    expect(() => newOrderSnapshot(order({ code: { ...code, code: 'maya' } }))).toThrow('code');
    expect(() => newOrderSnapshot(order({ referrerCreatorId: code.creatorId }))).toThrow('invited');
    expect(() => newOrderSnapshot(order({ code: null, referrerCreatorId: randomUUID() }))).toThrow(
      'referrer',
    );
  });

  it('comes back the same for any price and any terms the ledger accepts', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 4000 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 900 }),
        fc.boolean(),
        (price, discount, creator, boost, third, coded) => {
          const snapshot = newOrderSnapshot(
            order({
              terms: {
                ...termsSnapshot('horror'),
                list_price_cents: price,
                code_discount_bps: discount,
                creator_bps: creator,
                boost_creator_bps: creator + boost,
                platform_bps: third,
                referral_bps: third,
              },
              code: coded ? code : null,
            }),
          );
          expect(readOrderSnapshot(stored(orderSnapshotJson(snapshot)))).toEqual(snapshot);
          expect(snapshot.priceCents + snapshot.discountCents).toBe(BigInt(price));
          expect(snapshot.discountCents >= 0n && snapshot.priceCents >= 0n).toBe(true);
        },
      ),
    );
  });
});
