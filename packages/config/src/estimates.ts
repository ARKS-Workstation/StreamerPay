import { allocate, bpsOf, discountedPrice } from '@sp/ledger';

import { gameTerms, terms as agreedTerms, type Terms } from './terms';

/**
 * The card-fee estimate behind the copy's per-sale examples ("about $7.62 a copy"), plan 5.4:
 * 4.9% + $0.27, illustrative only. It never touches money: N always uses the fee Stripe actually
 * charged (T13, plan 5.2 step 4).
 */
export interface CardFeeEstimate {
  bps: number;
  fixed_cents: number;
}

export const CARD_FEE_ESTIMATE: Readonly<CardFeeEstimate> = Object.freeze({
  bps: 490,
  fixed_cents: 27,
});

/** The estimated fee on a charge: the percentage rounded half-up, plus the fixed part. */
export function estimatedCardFee(
  chargeCents: bigint,
  estimate: Readonly<CardFeeEstimate> = CARD_FEE_ESTIMATE,
): bigint {
  if (chargeCents < 0n) throw new RangeError('A charge cannot be negative');
  return bpsOf(chargeCents, BigInt(estimate.bps)) + BigInt(estimate.fixed_cents);
}

/** One game's per-sale example, in cents, as plan 5.4 works it: no sales tax, the fee estimated. */
export interface PerSaleExample {
  game: string;
  listPriceCents: bigint;
  /** What a buyer pays with a creator code. */
  buyerPaysCents: bigint;
  feeCents: bigint;
  nCents: bigint;
  /** The streamer's share of one coded sale. */
  streamerCents: bigint;
  /** The same sale during the launch boost. */
  boostedCents: bigint;
}

/**
 * The streamer's share of one coded sale of `slug`, from the terms in force and `allocate()`, the
 * function every real sale goes through: horror gives 762 cents (762 boosted to 1,270).
 */
export function perSaleExample(
  slug: string,
  terms: Readonly<Terms> = agreedTerms,
  estimate: Readonly<CardFeeEstimate> = CARD_FEE_ESTIMATE,
): PerSaleExample {
  const game = terms === agreedTerms ? gameTerms(slug) : terms.games.find((g) => g.slug === slug);
  if (!game) throw new Error(`Unknown game "${slug}"`);
  const listPriceCents = BigInt(game.list_price_cents);
  const buyerPaysCents = discountedPrice(listPriceCents, BigInt(terms.code_discount_bps));
  const feeCents = estimatedCardFee(buyerPaysCents, estimate);
  const nCents = buyerPaysCents - feeCents;
  const rates = {
    creator_bps: BigInt(terms.creator_bps),
    platform_bps: BigInt(terms.platform_bps),
    referral_bps: BigInt(terms.referral_bps),
    boost_creator_bps: BigInt(terms.boost_creator_bps),
  };
  const allocation = allocate({ n: nCents, attribution: 'credited', referred: false, rates });
  if (allocation.kind !== 'post') throw new RangeError(`${slug} leaves nothing to share`);
  const streamerCents =
    allocation.lines.find((line) => line.account === 'creator' && line.line === 'commission')
      ?.amount ?? 0n;
  return {
    game: game.slug,
    listPriceCents,
    buyerPaysCents,
    feeCents,
    nCents,
    streamerCents,
    boostedCents: bpsOf(nCents, rates.boost_creator_bps),
  };
}
