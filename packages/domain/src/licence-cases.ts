import { NOTICE_DAYS } from '@sp/config';

/**
 * Ending the licence of a copy (Game Licence section 14, Buyer Terms 18.4 to 18.7): we write to its
 * owner, who has 14 days to put it right or to say that we are wrong. A founder decides each step.
 * What follows from the days alone is here.
 */

/** A serious breach, by the points of clause 14.1 in their order. */
export const LICENCE_BREACHES = ['copies', 'bypass', 'attack', 'fraud', 'repeated'] as const;
export type LicenceBreach = (typeof LICENCE_BREACHES)[number];

/** Clause 14.1's own letter for each. */
export const BREACH_CLAUSES: Readonly<Record<LicenceBreach, string>> = {
  copies: '14.1 (a)',
  bypass: '14.1 (b)',
  attack: '14.1 (c)',
  fraud: '14.1 (d)',
  repeated: '14.1 (e)',
};

/** Whether waiting would do serious harm, so that we may pause the copy at once (14.4). */
export const mayPauseLicence = (breach: LicenceBreach): boolean =>
  breach === 'copies' || breach === 'attack' || breach === 'fraud';

/** How a case ended. */
export const LICENCE_OUTCOMES = [
  /** The licence ended for the breach. */
  'ended',
  /** They put it right, or we were wrong. */
  'kept',
  /** Its owner gave the licence up meanwhile (14.6). */
  'given_up',
  /** The copy went for another reason first: a refund, a lost dispute, a closed account. */
  'gone',
] as const;
export type LicenceOutcome = (typeof LICENCE_OUTCOMES)[number];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The day that our email names (14.2), as its beginning in UTC: the first one that begins, wherever
 * they live, once they have had all of their days.
 */
export function licenceEndsOn(toldAt: Date): Date {
  const over = new Date(toldAt.getTime() + NOTICE_DAYS.licence * DAY_MS);
  // The day begins in the far east 14 hours before it does in UTC.
  const day = new Date(over.getTime() + 14 * HOUR_MS);
  const begins = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  return new Date(begins < day.getTime() ? begins + DAY_MS : begins);
}

/** From when the licence may end: that day has begun in the far west, too. */
export const licenceMayEnd = (endsOn: Date): Date => new Date(endsOn.getTime() + 12 * HOUR_MS);

/** By when we answer an objection, with our reasons (14.3, Buyer Terms 18.6). */
export const objectionDue = (since: Date): Date =>
  new Date(since.getTime() + NOTICE_DAYS.objection * DAY_MS);
