/**
 * The numbers of the refund rules (plan 6.6, PROPOSED P29) that are the same for every order. The
 * window and the playtime limit are each game's own (T22), and an order keeps those it was placed
 * under. The Refund Policy promises all of these, and `refunds.test.ts` compares the two.
 */
export const REFUND_RULES = {
  /** A device that can play offline has told us what it knows if it was in contact this recently. */
  syncedWithinHours: 24,
  /** If playtime is still missing this long after the buyer first asked, a person looks. */
  reviewAfterHours: 48,
  /** A request that waits for its buyer ends after this long. The next one is a new one. */
  openDays: 7,
  /** What they play after they asked does not count. More than this ends the request. */
  playAfterAskingMinutes: 120,
  /** Somebody who does not agree with a no gets another answer within this long. */
  secondLookDays: 14,
} as const;

/**
 * How long buyers in the EU and the UK can withdraw by law, from the day after the order on
 * (`content/legal/withdrawal.md`). It is the law's number, and no game can have another.
 */
export const WITHDRAWAL_DAYS = 14;

/**
 * Where buyers have that right, as ISO country codes: the 27 countries of the EU, the parts of
 * Finland and France that belong to the EU and have codes of their own, and the UK.
 */
export const WITHDRAWAL_COUNTRIES: ReadonlySet<string> = new Set([
  ...['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU'],
  ...['IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK'],
  ...['AX', 'GF', 'GP', 'MF', 'MQ', 'RE', 'YT'],
  'GB',
]);

/**
 * Whoever had a refund before, or a no for the same order, or whose order is flagged, gets a person's
 * answer in this many days.
 */
export const REFUND_PERSON_DAYS = 14;

/** How many days a bank usually takes to show a refund (design 9.3; Refund Policy 9.5). */
export const REFUND_BANK_DAYS = { from: 5, to: 10 } as const;
