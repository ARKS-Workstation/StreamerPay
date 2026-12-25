import type { DisputeDetail, GivenAnswer } from '@sp/db';
import type { DisputeReason, DisputeStage } from '@sp/domain';
import type { StatusTone } from '@sp/ui/components';

/**
 * Disputed payments in words for the console (plan 6.7, 14.2): how each stands, why the buyer went to
 * their bank, and what we answered. Stripe's own words are shown where we have none for them yet.
 */

/** How a dispute stands, as far as a founder has to know. */
export type DisputeStanding =
  /** Only a founder can answer it, at Stripe. */
  | 'yours'
  /** Our answer is on its way. */
  | 'answering'
  | 'bank'
  | 'won'
  | 'lost'
  /** It came to nothing: the bank only asked, or somebody settled it before it began. */
  | 'settled'
  /** The bank takes no answer, or none any more. */
  | 'silent';

export const DISPUTE_STANDING: Readonly<
  Record<DisputeStanding, { label: string; tone: StatusTone }>
> = {
  yours: { label: 'Answer it at Stripe', tone: 'danger' },
  answering: { label: 'Answer on its way', tone: 'info' },
  bank: { label: 'With the bank', tone: 'info' },
  won: { label: 'Won', tone: 'success' },
  lost: { label: 'Lost', tone: 'neutral' },
  settled: { label: 'Settled', tone: 'success' },
  silent: { label: 'No answer possible', tone: 'warning' },
};

/** Why the buyer went to their bank, by Stripe's word for what the bank says. */
const REASONS: Readonly<Record<string, string>> = {
  fraudulent: 'They say they did not pay',
  unrecognized: 'They do not recognize the payment',
  product_not_received: 'They say they did not get the game',
  product_unacceptable: 'They say the game is not as described',
  credit_not_processed: 'They say we owe them a refund',
  duplicate: 'They say they paid twice',
  subscription_canceled: 'They say they had canceled',
  noncompliant: 'The card network says we broke a rule',
  general: 'Their bank gives no reason',
  customer_initiated: 'Their bank gives no reason',
};
export const reasonWords = (reason: string | null): string =>
  reason === null
    ? 'Their bank gives no reason'
    : Object.hasOwn(REASONS, reason)
      ? (REASONS[reason] ?? reason)
      : reason.replaceAll('_', ' ');

/** What we answered and why, in a few words for the list. */
export const ANSWERED: Readonly<Record<DisputeReason, { short: string; says: string }>> = {
  used: {
    short: 'Evidence: the game was used',
    says: 'We sent our evidence, because somebody activated or played the game.',
  },
  refunded: {
    short: 'Evidence: already refunded',
    says: 'We sent our evidence, because the buyer has the money back already.',
  },
  asked: {
    short: 'What we know of the order',
    says: 'The bank only asked, so we told it what we know of the order.',
  },
  owed: {
    short: 'Accepted: we owed it',
    says: 'We let the buyer keep the money. It was theirs: they had paid twice, or we had agreed to a refund.',
  },
  unused: {
    short: 'Accepted: never activated',
    says: 'We let the buyer keep the money, because nobody ever activated the game. The card was most likely stolen.',
  },
};

/** Before which question of the bank an answer went. */
export const STAGE: Readonly<Record<DisputeStage, string>> = {
  inquiry: 'When the bank asked',
  dispute: 'When the bank took the money',
};

/** Whether Stripe has it. */
export function sentWords(
  { answer, sentAt, refusal }: GivenAnswer,
  moment: (at: Date) => string,
): string {
  if (refusal) return `Stripe did not take it (${refusal}).`;
  if (!sentAt) return 'It is on its way to Stripe.';
  return `${answer === 'evidence' ? 'Sent' : 'Accepted'} on ${moment(sentAt)}.`;
}

/** What the dispute means for the buyer and for whoever earns on the sale. */
export function effectWords(standing: DisputeStanding, dispute: DisputeDetail) {
  if (dispute.second) {
    return 'It is about a second payment for a game that the buyer has. Their game and the sale are not part of it.';
  }
  if (standing === 'won') {
    return dispute.takenCents > 0n
      ? 'The buyer has the game again. Everybody has their share of the sale once the bank has sent the money back.'
      : 'The buyer has the game again, and everybody has their share of the sale.';
  }
  if (standing === 'lost')
    return 'The buyer has the money, and no longer the game. Nobody earns on the sale.';
  if (standing === 'settled') return 'The buyer keeps the game, and the sale stands.';
  if (dispute.status.startsWith('warning')) {
    return 'The bank only asks so far. The buyer keeps the game, and the sale stands.';
  }
  return 'Until the bank decides, the buyer cannot download or activate the game, and nobody earns on the sale.';
}
