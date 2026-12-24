import { fillSlots, termSlotValues } from '@sp/emails';

/**
 * The Creator Terms in five lines, on the screen where a creator agrees to them (plan 9.1, design
 * 9.4). Every figure is a slot filled from the agreed terms, so a line cannot drift from what the
 * code pays. The terms themselves decide (`content/legal/creator.md` 1.4).
 */
export const TERMS_SUMMARY = [
  'Free to join. No fees, no targets.',
  'You get {{creator_share}} of each sale after sales tax and card fees made with your code or links.',
  'Your first {{boost_sales}} cleared sales from different buyers pay {{boost_share}} of each sale after sales tax and card fees.',
  'Sales clear after the {{refund_window_days}}-day refund window. First payout from {{first_payout_min}}, then monthly from {{payout_min}}, by bank transfer.',
  'No buying with your own code, no coupon sites, and say on stream that you earn a commission.',
] as const;

/** The five lines with their figures filled in. */
export const termsSummary = (): string[] => {
  const values = termSlotValues();
  return TERMS_SUMMARY.map((line) => fillSlots(line, values));
};
