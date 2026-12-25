import { WHOLE_DISPUTE_PERCENT } from '@sp/config';
import { beforeExchange } from '@sp/ledger';

/**
 * What Stripe says about a payment, in our own words (plan 5.2, 5.5, 6.4): whole cents as `bigint`,
 * moments as `Date`, and only the fields that something here reads. `@sp/integrations` fills them
 * in from Stripe's answers, so no other package ever sees one of Stripe's objects.
 */

/** A Checkout Session: Stripe's payment page for one try at paying for one order. */
export interface CheckoutFacts {
  id: string;
  /** The order we made it for; null when we did not make it. */
  orderId: string | null;
  /** Stripe's words: `open`, `complete` or `expired`. */
  status: string | null;
  /** Stripe's words: `paid`, `unpaid` or `no_payment_required`. Only `paid` pays an order (6.1). */
  paymentStatus: string;
  currency: string | null;
  /** The total charged, A. */
  totalCents: bigint | null;
  /** The sales tax in it, T. */
  taxCents: bigint | null;
  /** The country the tax was worked out for, and the state or province where that decides it. */
  taxCountry: string | null;
  taxState: string | null;
  paymentIntentId: string | null;
  /** Stripe's page; null once nobody can pay there any more. */
  url: string | null;
  expiresAt: Date;
}

/** One part of what Stripe took for a movement of money. */
export interface StripeFeeFacts {
  /** `stripe_fee` is Stripe's own; `tax` is the VAT on it. */
  type: string;
  description: string | null;
  /** In the settlement currency, like the balance transaction it belongs to. */
  amount: bigint;
}

/**
 * A movement on the Stripe account's balance. Its amounts are in the currency the account settles
 * in, which need not be the one the buyer paid in.
 */
export interface BalanceTransactionFacts {
  id: string;
  /** `charge`, `refund`, `adjustment`, `payout`... */
  type: string;
  /** Stripe's own word for the reports: `charge`, `refund`, `dispute`, `dispute_reversal`... */
  reportingCategory: string;
  /** Before fees; negative for money that leaves. */
  amount: bigint;
  /** Positive for what Stripe took, negative for what it gave back. */
  fee: bigint;
  net: bigint;
  currency: string;
  /** Paid amount x this = settled amount, as a decimal text; null when nothing was converted. */
  exchangeRate: string | null;
  fees: StripeFeeFacts[];
  /** The charge, refund, dispute or payout it belongs to. */
  sourceId: string | null;
  createdAt: Date;
}

/** Radar's words for how risky a payment looked (`orders.radar_risk_level`, plan 13). */
export type RiskLevel = 'normal' | 'elevated' | 'highest' | 'not_assessed' | 'unknown';

export interface ChargeFacts {
  id: string;
  /** Stripe's words: `succeeded`, `pending` or `failed`. */
  status: string;
  amountCents: bigint;
  currency: string;
  createdAt: Date;
  /** Null when Radar said nothing about it. */
  riskLevel: RiskLevel | null;
  /** Stripe's own code for the card, the same each time the card is used with us. */
  cardFingerprint: string | null;
  /** Null for the first moments of a payment: Stripe settles it a little later. */
  transaction: BalanceTransactionFacts | null;
}

export interface RefundFacts {
  id: string;
  paymentIntentId: string | null;
  chargeId: string | null;
  amountCents: bigint;
  currency: string;
  /** Stripe's words: `pending`, `requires_action`, `succeeded`, `failed` or `canceled`. */
  status: string;
  /** Our own row in `refunds`, for a refund that we asked for. */
  refundId: string | null;
  /** Why the bank could not accept it, in Stripe's word (`lost_or_stolen_card`); null otherwise. */
  failure: string | null;
  createdAt: Date;
}

/** A refund to ask Stripe for: always of all that is left of a payment (P4). */
export interface NewRefund {
  /** Our row in `refunds`: asking again for it never refunds twice. */
  refundId: string;
  /** How often Stripe has said that it does not take it. Each number is a request of its own. */
  tries: number;
  orderId: string;
  paymentIntentId: string;
  /**
   * What Stripe is told, if anything. Never that it was fraud: that would put the card and the email
   * on Stripe's block lists, and whoever paid can simply buy the game again (Refund Policy 13.3).
   */
  reason: 'requested_by_customer' | 'duplicate' | null;
}

export interface DisputeFacts {
  id: string;
  paymentIntentId: string | null;
  chargeId: string;
  amountCents: bigint;
  currency: string;
  /** Stripe's words, `needs_response`, `under_review`, `won`, `lost` and others. */
  status: string;
  reason: string;
  createdAt: Date;
  /** Until when an answer is taken; null when none is wanted. */
  answerBy: Date | null;
  /** The money it moved: out when the bank took it, back in when we won, with the fees of each. */
  transactions: BalanceTransactionFacts[];
}

/** A card network's word that a payment was made with a stolen card, before any dispute. */
export interface FraudWarningFacts {
  id: string;
  /** False once the payment is refunded or disputed. */
  actionable: boolean;
  createdAt: Date;
}

/** Which payment is meant: by its Checkout Session, or by what a refund or a dispute names. */
export type PaymentRef =
  { checkoutId: string } | { paymentIntentId: string } | { chargeId: string };

/** Everything Stripe holds about one payment, as it stands now. */
export interface PaymentFacts {
  checkout: CheckoutFacts;
  /** The charge that took the money; null as long as nobody paid. */
  charge: ChargeFacts | null;
  /**
   * The buyer was done with Stripe's page, and the money never came: only with a method that takes
   * days, since a card that is refused leaves the page open for another.
   */
  failed: boolean;
  refunds: RefundFacts[];
  disputes: DisputeFacts[];
  warnings: FraudWarningFacts[];
}

/** Every price is in US dollars (P6). */
export const PAYMENT_CURRENCY = 'usd';

/**
 * An amount of a balance transaction in US cents. The account may settle in another currency; then
 * Stripe's own rate leads back to what it was in dollars.
 */
export function usCents(transaction: BalanceTransactionFacts, amount: bigint): bigint {
  // Nothing is nothing in every currency, and Stripe names no rate where it changed no money.
  if (transaction.currency === PAYMENT_CURRENCY || amount === 0n) return amount;
  if (!transaction.exchangeRate) {
    throw new RangeError(
      `${transaction.id} is in ${transaction.currency} and has no exchange rate`,
    );
  }
  // `beforeExchange` rounds sizes; a returned fee is negative.
  return amount < 0n
    ? -beforeExchange(-amount, transaction.exchangeRate)
    : beforeExchange(amount, transaction.exchangeRate);
}

/**
 * The card-processing fee F of a charge, in US cents (plan 5.2 step 4): Stripe's own fee, with any
 * extra for a card from abroad. What P2 leaves to the company stays out of it: VAT on the fee
 * (`tax`), and what Stripe takes for changing the money into the account's currency, which it
 * lists as a fee of its own and names so. Null while Stripe has not said what the fee is.
 */
export function cardFeeCents(transaction: BalanceTransactionFacts): bigint | null {
  const card = transaction.fees.filter(
    (fee) => fee.type === 'stripe_fee' && !/conversion/i.test(fee.description ?? ''),
  );
  if (card.length === 0) return null;
  return usCents(
    transaction,
    card.reduce((total, fee) => total + fee.amount, 0n),
  );
}

/**
 * What the bank has of a payment for a dispute at this moment, in US cents: what it took, less what it
 * gave back. That is all that is disputed, or nothing. An account in another currency has each of the
 * two at the rate of its day, so in dollars either may be a cent off.
 */
export function takenCents({ amountCents, transactions }: DisputeFacts): bigint {
  const taken = -transactions.reduce((sum, one) => sum + usCents(one, one.amount), 0n);
  const off = BigInt(transactions.filter(({ currency }) => currency !== PAYMENT_CURRENCY).length);
  if (taken <= off) return 0n;
  return taken >= amountCents - off ? amountCents : taken;
}

/**
 * What Stripe took for a dispute with each of its movements, in US cents; less than zero for what it
 * gave back. The fee for our answer moves none of the payment's money, so Stripe may name no rate for
 * it (6.7): it is worth what it is at the rate at which this dispute took the money.
 */
export function disputeFeesCents({ transactions }: DisputeFacts): bigint[] {
  const rated = transactions.filter(({ exchangeRate }) => exchangeRate !== null);
  const rate = (rated.find(({ amount }) => amount < 0n) ?? rated[0])?.exchangeRate ?? null;
  return transactions.map((one) =>
    usCents({ ...one, exchangeRate: one.exchangeRate ?? rate }, one.fee),
  );
}

/**
 * Whether nothing of a payment is left with us once these refunds and these disputes have gone out. A
 * bank reckons in the money of its card, so what it takes for a whole payment can be more or less than
 * what was paid (`WHOLE_DISPUTE_PERCENT`). The cents between are nobody's earnings, and the nightly checks
 * show them (5.7).
 */
export function allOfPayment({
  totalCents,
  refundedCents,
  takenCents: taken,
}: {
  totalCents: bigint;
  refundedCents: bigint;
  /** What banks have of it for disputes (`takenCents`). */
  takenCents: bigint;
}): boolean {
  const left = totalCents - refundedCents;
  return taken >= left || (taken > 0n && taken * 100n >= left * BigInt(WHOLE_DISPUTE_PERCENT));
}
