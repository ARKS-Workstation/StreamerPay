import { fillSlots, termSlotValues } from '@sp/emails';

/**
 * The Creator Terms in five lines, on the screen where a creator agrees to them (plan 9.1, design
 * 9.4). Every figure is a slot filled from the agreed terms, so a line cannot drift from what the
 * code pays. Where a line and the terms differ, the one that is better for the creator applies
 * (`content/legal/creator.md` 1.4).
 */
export const TERMS_SUMMARY = [
  'Free to join. No fees, no targets.',
  'You get {{creator_share}} of each sale after sales tax and card fees made with your code or links.',
  'Your first {{boost_sales}} cleared sales from different buyers pay {{boost_share}} of each sale after sales tax and card fees.',
  'Sales clear after the {{refund_window_days}}-day refund window. A refund takes the commission back. First payout from {{first_payout_min}}, once your sales are {{first_payout_min_age_days}} days old and come from {{first_payout_min_buyers}} different buyers, then monthly from {{payout_min}}, by bank transfer.',
  'No buying with your own code, no coupon sites, and say on stream that you earn a commission.',
] as const;

/** The five lines with their figures filled in. */
export const termsSummary = (): string[] => {
  const values = termSlotValues();
  return TERMS_SUMMARY.map((line) => fillSlots(line, values));
};
