import { GameId, nullable, strings, Timestamp, Uuid } from '@sp/api-contract';
import type { TermsSnapshot } from '@sp/config';
import { BPS_DENOMINATOR, checkSplitRates, discountedPrice, type SplitRates } from '@sp/ledger';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import { CODE_PATTERN } from './codes';

/**
 * What an order keeps of the moment it was placed (plan 6.3), in `orders.snapshot`: the price and
 * how it came about, the code and who earns from it, the split, the refund rules, and the versions
 * of the texts the buyer agreed to. It is written once, with the order, and no change to our terms
 * ever reaches it. What Stripe charged, and N, come later and live in columns of their own.
 *
 * Whoever places an order builds it with `newOrderSnapshot` and stores `orderSnapshotJson` of it;
 * whoever pays shares out of the order, or refunds it, reads it back with `readOrderSnapshot`.
 */

/** Where the buyer's code came from (`orders.code_source`, which also has `none`). */
export type OrderCodeSource = 'link' | 'typed';

export interface OrderSnapshot {
  /** The version of the agreed terms (`TERMS_VERSION`). */
  termsVersion: string;
  /** The game's permanent ID, its slug. */
  game: string;
  listPriceCents: bigint;
  /** What the code took off the list price, in basis points; 0 without a code. */
  discountBps: bigint;
  discountCents: bigint;
  /** What the buyer pays before any sales tax that is added at checkout. */
  priceCents: bigint;
  code: { id: string; code: string; creatorId: string; source: OrderCodeSource } | null;
  trackingTag: string | null;
  /**
   * The creator who had invited the code's streamer, as it stood then. It is kept as a record: who
   * gets the 5% is read from the referral itself when the sale is posted, because one that was
   * voided since then earns nothing more (plan 5.2 step 8, P33).
   */
  referrerCreatorId: string | null;
  rates: SplitRates;
  /** How many of a streamer's sales get the launch boost. */
  boostSales: number;
  /** The change-of-mind window, which is also how long the sale's shares stay pending. */
  refundWindowDays: number;
  refundMaxPlayMinutes: number;
  /** The versions of our texts that this order was placed under (`content/legal`). */
  legal: { buyerTerms: string; refundPolicy: string; gameLicence: string };
  /** The box a buyer in the EU or the UK ticked, and the version of its words; null without one. */
  withdrawal: { consentedAt: Date; version: string } | null;
}

/** An order's snapshot is missing something, or says something that cannot be. */
export class OrderSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderSnapshotError';
  }
}

/** The form that is stored. A reader refuses a version it does not know. */
const FORM_VERSION = 1;

/** Whole cents as a text, because a JSON number loses digits that a `bigint` has. */
const Cents = Type.String({ pattern: '^(0|[1-9][0-9]{0,17})$' });
const BasisPoints = Type.Integer({ minimum: 0, maximum: Number(BPS_DENOMINATOR) });
const Count = Type.Integer({ minimum: 1 });
const TextVersion = Type.String({ minLength: 1, maxLength: 60 });

const StoredSnapshot = Type.Object({
  version: Type.Literal(FORM_VERSION),
  terms_version: TextVersion,
  game: GameId,
  list_price_cents: Cents,
  code_discount_bps: BasisPoints,
  discount_cents: Cents,
  price_cents: Cents,
  code: nullable(
    Type.Object({
      id: Uuid,
      code: Type.String({ pattern: CODE_PATTERN.source }),
      creator_id: Uuid,
      source: strings(['link', 'typed']),
    }),
  ),
  // As `orders.tracking_tag` holds it.
  tracking_tag: nullable(Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' })),
  referrer_creator_id: nullable(Uuid),
  creator_bps: BasisPoints,
  platform_bps: BasisPoints,
  referral_bps: BasisPoints,
  boost_creator_bps: BasisPoints,
  boost_sales: Count,
  refund_window_days: Count,
  refund_max_play_minutes: Count,
  legal: Type.Object({
    buyer_terms: TextVersion,
    refund_policy: TextVersion,
    game_licence: TextVersion,
  }),
  withdrawal: nullable(Type.Object({ consented_at: Timestamp, version: TextVersion })),
});
/** `OrderSnapshot` as JSON holds it, in `orders.snapshot`. */
export type StoredOrderSnapshot = Static<typeof StoredSnapshot>;

export interface NewOrder {
  /** `snapshot(slug)` of `@sp/config`, taken when the order is placed. */
  terms: Readonly<TermsSnapshot>;
  /** The code that takes effect: one that exists, of a streamer who may sell, and not the buyer's own. */
  code: OrderSnapshot['code'];
  trackingTag: string | null;
  /** The streamer's referrer, when they have one and it is not voided; null without a code. */
  referrerCreatorId: string | null;
  legal: OrderSnapshot['legal'];
  withdrawal: OrderSnapshot['withdrawal'];
}

/** The snapshot of a new order, with its price worked out (plan 5.2 steps 1 and 2). */
export function newOrderSnapshot(order: NewOrder): OrderSnapshot {
  const { terms, code } = order;
  const listPriceCents = BigInt(terms.list_price_cents);
  const discountBps = code ? BigInt(terms.code_discount_bps) : 0n;
  const priceCents = discountedPrice(listPriceCents, discountBps);
  const snapshot: OrderSnapshot = {
    termsVersion: terms.terms_version,
    game: terms.game,
    listPriceCents,
    discountBps,
    discountCents: listPriceCents - priceCents,
    priceCents,
    code,
    trackingTag: order.trackingTag,
    referrerCreatorId: order.referrerCreatorId,
    rates: {
      creator_bps: BigInt(terms.creator_bps),
      platform_bps: BigInt(terms.platform_bps),
      referral_bps: BigInt(terms.referral_bps),
      boost_creator_bps: BigInt(terms.boost_creator_bps),
    },
    boostSales: terms.boost_sales,
    refundWindowDays: terms.refund_window_days,
    refundMaxPlayMinutes: terms.refund_max_play_minutes,
    legal: order.legal,
    withdrawal: order.withdrawal,
  };
  // Read back at once, so nothing is ever stored that the ledger could not read when it is paid.
  return readOrderSnapshot(orderSnapshotJson(snapshot));
}

/** The snapshot as it is stored in `orders.snapshot`. */
export function orderSnapshotJson(snapshot: OrderSnapshot): StoredOrderSnapshot {
  const { code, rates, legal, withdrawal } = snapshot;
  return {
    version: FORM_VERSION,
    terms_version: snapshot.termsVersion,
    game: snapshot.game,
    list_price_cents: String(snapshot.listPriceCents),
    code_discount_bps: Number(snapshot.discountBps),
    discount_cents: String(snapshot.discountCents),
    price_cents: String(snapshot.priceCents),
    code: code && {
      id: code.id,
      code: code.code,
      creator_id: code.creatorId,
      source: code.source,
    },
    tracking_tag: snapshot.trackingTag,
    referrer_creator_id: snapshot.referrerCreatorId,
    creator_bps: Number(rates.creator_bps),
    platform_bps: Number(rates.platform_bps),
    referral_bps: Number(rates.referral_bps),
    boost_creator_bps: Number(rates.boost_creator_bps),
    boost_sales: snapshot.boostSales,
    refund_window_days: snapshot.refundWindowDays,
    refund_max_play_minutes: snapshot.refundMaxPlayMinutes,
    legal: {
      buyer_terms: legal.buyerTerms,
      refund_policy: legal.refundPolicy,
      game_licence: legal.gameLicence,
    },
    withdrawal: withdrawal && {
      consented_at: withdrawal.consentedAt.toISOString(),
      version: withdrawal.version,
    },
  };
}

/**
 * Reads `orders.snapshot`, and refuses one that does not add up: money is shared out by it, so a
 * wrong one must stop the sale from being posted rather than post a wrong split. The error names
 * the field and never the value.
 */
export function readOrderSnapshot(value: unknown): OrderSnapshot {
  if (!Value.Check(StoredSnapshot, value)) {
    const [problem] = Value.Errors(StoredSnapshot, value);
    const field = problem?.instancePath.slice(1).replaceAll('/', '.');
    throw new OrderSnapshotError(
      `the order's snapshot: ${field || 'the whole'} is not as it should be`,
    );
  }
  const { code, legal, withdrawal } = value;
  const snapshot: OrderSnapshot = {
    termsVersion: value.terms_version,
    game: value.game,
    listPriceCents: BigInt(value.list_price_cents),
    discountBps: BigInt(value.code_discount_bps),
    discountCents: BigInt(value.discount_cents),
    priceCents: BigInt(value.price_cents),
    code: code && {
      id: code.id,
      code: code.code,
      creatorId: code.creator_id,
      source: code.source,
    },
    trackingTag: value.tracking_tag,
    referrerCreatorId: value.referrer_creator_id,
    rates: {
      creator_bps: BigInt(value.creator_bps),
      platform_bps: BigInt(value.platform_bps),
      referral_bps: BigInt(value.referral_bps),
      boost_creator_bps: BigInt(value.boost_creator_bps),
    },
    boostSales: value.boost_sales,
    refundWindowDays: value.refund_window_days,
    refundMaxPlayMinutes: value.refund_max_play_minutes,
    legal: {
      buyerTerms: legal.buyer_terms,
      refundPolicy: legal.refund_policy,
      gameLicence: legal.game_licence,
    },
    withdrawal: withdrawal && {
      consentedAt: new Date(withdrawal.consented_at),
      version: withdrawal.version,
    },
  };

  const refuse = (what: string): never => {
    throw new OrderSnapshotError(`the order's snapshot: ${what}`);
  };
  if (snapshot.listPriceCents === 0n) refuse('list_price_cents is zero');
  if (snapshot.priceCents !== discountedPrice(snapshot.listPriceCents, snapshot.discountBps)) {
    refuse('price_cents is not the list price less the discount');
  }
  if (snapshot.discountCents !== snapshot.listPriceCents - snapshot.priceCents) {
    refuse('discount_cents is not the difference between the two prices');
  }
  if (!code && snapshot.discountBps !== 0n) refuse('a discount without a code');
  if (!code && snapshot.referrerCreatorId) refuse('a referrer without a code');
  if (code && snapshot.referrerCreatorId === code.creator_id)
    refuse('a streamer who invited themselves');
  try {
    checkSplitRates(snapshot.rates);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    refuse(error.message);
  }
  return snapshot;
}
