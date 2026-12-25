/**
 * What we answer when a buyer disputes a payment at their bank (plan 6.7, P36 part 2; Refund Policy
 * 14.4). No founder is asked: the order's own records decide.
 */

/**
 * Where a dispute stands while the bank waits for our answer. At first some banks only ask about a
 * payment, and take the money later, if at all.
 */
export type DisputeStage = 'inquiry' | 'dispute';

const WAITS: Readonly<Record<string, DisputeStage>> = {
  warning_needs_response: 'inquiry',
  needs_response: 'dispute',
};

/** Whether a bank waits for our answer, by Stripe's word for how the dispute stands. */
export const stageOf = (status: string): DisputeStage | null =>
  Object.hasOwn(WAITS, status) ? (WAITS[status] ?? null) : null;

/** What we know of the payment that a dispute is about. */
export interface DisputedPayment {
  stage: DisputeStage;
  /** We gave all of it back ourselves, and the buyer has it. */
  refunded: boolean;
  /** We owe it: it is a second payment for one game, or we had decided to give it back. */
  owed: boolean;
  /** Somebody activated or played the game that it paid for. */
  used: boolean;
}

/**
 * Why we answered as we did:
 * - `refunded`: the buyer has the money, so the bank must not take it a second time.
 * - `owed`: it was the buyer's anyway, and reaches them this way.
 * - `used`: the game was activated or played, which is what the evidence shows.
 * - `unused`: nobody ever activated it, so most likely the card was stolen (P36).
 * - `asked`: the bank only asks, and costs nothing to answer.
 */
export type DisputeReason = 'refunded' | 'owed' | 'used' | 'unused' | 'asked';

export interface DisputeAnswer {
  /** `evidence`: we stand by the payment and show why. `accept`: the buyer keeps the money. */
  answer: 'evidence' | 'accept';
  why: DisputeReason;
}

/** What we answer; null when there is nothing to say yet, since our own refund is on its way. */
export function disputeAnswer(payment: DisputedPayment): DisputeAnswer | null {
  const { stage, refunded, owed, used } = payment;
  if (refunded) return { answer: 'evidence', why: 'refunded' };
  if (stage === 'inquiry') {
    return owed ? null : { answer: 'evidence', why: used ? 'used' : 'asked' };
  }
  if (owed) return { answer: 'accept', why: 'owed' };
  return used ? { answer: 'evidence', why: 'used' } : { answer: 'accept', why: 'unused' };
}

type GamePlatform = 'windows' | 'macos';

/** Everything that our own records say of a disputed payment, and nothing that names the buyer. */
export interface DisputeRecords {
  orderId: string;
  game: string;
  paidAt: Date;
  listPriceCents: bigint;
  /** What a creator's code took off. */
  discountCents: bigint;
  taxCents: bigint;
  /** What the buyer paid. */
  totalCents: bigint;
  /** Which payment it is: the order's own, or a second one for the same game. */
  second: boolean;
  /** When our receipt went to the buyer's address. */
  receiptAt: Date | null;
  /** The texts that the buyer agreed to at the checkout, and what the refund policy gives. */
  agreed: {
    buyerTerms: string;
    refundPolicy: string;
    refundWindowDays: number;
    refundMaxPlayMinutes: number;
  };
  /** When they asked for the game at once and gave up the right to withdraw, if they had to. */
  consentedAt: Date | null;
  /** The countries of the internet connection and of the billing address, by their two letters. */
  ipCountry: string | null;
  taxCountry: string | null;
  downloads: { at: Date; version: string; platform: GamePlatform }[];
  activations: { at: Date; platform: GamePlatform }[];
  sessions: { at: Date; minutes: number; version: string; platform: GamePlatform }[];
  /** In all, also of sessions that are not listed any more. */
  playedMinutes: number;
  /** What we gave back of this payment, and when it reached the buyer. */
  refunds: { at: Date; cents: bigint; stripeRefundId: string | null }[];
}

/** What a bank gets to read. Stripe takes 20,000 characters for each text. */
export interface DisputeEvidence {
  productDescription: string;
  /** The day on which the buyer got the game. */
  serviceDate: string;
  accessActivityLog: string;
  refundPolicyDisclosure: string;
  /** The receipt, and whatever else there is to say. */
  uncategorizedText: string;
}
