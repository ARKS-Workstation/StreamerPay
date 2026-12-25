/**
 * When a buyer counts as the streamer whose code they used (plan 13, PROPOSED P28; T53). The
 * Creator Terms name both numbers (8.2), and `own-purchase.test.ts` compares the two.
 */
export const OWN_PURCHASE = {
  /** A device or an internet address that opened the streamer's dashboard this recently. */
  dashboardDays: 30,
  /** A card that paid for an order of the streamer's own this recently. */
  cardMonths: 13,
} as const;
