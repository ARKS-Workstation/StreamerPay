import type { LicenceProblem, PersonLicence } from '@sp/db';
import {
  BREACH_CLAUSES,
  licenceMayEnd,
  objectionDue,
  type LicenceBreach,
  type LicenceOutcome,
} from '@sp/domain';
import type { StatusTone } from '@sp/ui/components';

/**
 * A copy of a game in words for the console (plan 14.2, Game Licence 14): how it stands, what a case about
 * it waits for, and why a change could not be made. What its owner reads is in `@sp/emails`.
 */

/** Writes a day or a moment the way the founder reads it. */
type Written = (at: Date) => string;

/** Why nothing can be sent to somebody, as the rest of a sentence. */
export const MAIL_STOPPED: Readonly<Record<NonNullable<PersonLicence['mailStopped']>, string>> = {
  bounce: 'their address doesn’t work',
  complaint: 'they marked an email of ours as spam',
  manual: 'a founder stopped our emails to them',
};

export const COPY_KINDS: Readonly<Record<PersonLicence['kind'], string>> = {
  purchase: 'Bought',
  creator: 'Creator copy',
  playtest: 'Playtest build',
  review: 'Review copy',
};

/** The breaches of clause 14.1, for the list of reasons and for the case. */
export const BREACHES: Readonly<Record<LicenceBreach, { label: string; says: string }>> = {
  copies: {
    label: 'They handed out copies, or shared the account',
    says: `Selling and renting count too, and people outside their household (clause ${BREACH_CLAUSES.copies}).`,
  },
  bypass: {
    label: 'They got around the licence check',
    says: `Or around the device limit or the playtime count, or helped others do it (clause ${BREACH_CLAUSES.bypass}).`,
  },
  attack: {
    label: 'They attacked our servers',
    says: `Clause ${BREACH_CLAUSES.attack}. Report it as an incident as well.`,
  },
  fraud: {
    label: 'They got the copy by fraud',
    says: `For example with a stolen card (clause ${BREACH_CLAUSES.fraud}). Where Stripe warns us of one, the refund ends the licence by itself.`,
  },
  repeated: {
    label: 'They broke another rule again',
    says: `Only if we asked them in writing to stop before (clause ${BREACH_CLAUSES.repeated}).`,
  },
};

/** How a copy stands now, never told by colour alone. */
export function licenceState({ status, stopped, order }: PersonLicence): {
  label: string;
  tone: StatusTone;
} {
  if (status === 'active') return { label: 'Active', tone: 'success' };
  if (status === 'suspended') {
    return stopped === 'paused'
      ? { label: 'Paused by us', tone: 'warning' }
      : { label: 'On hold', tone: 'warning' };
  }
  if (stopped === 'ended') return { label: 'Ended by us', tone: 'neutral' };
  if (order?.status === 'refunded') return { label: 'Refunded', tone: 'neutral' };
  if (order?.status === 'dispute_lost') return { label: 'Lost in a dispute', tone: 'neutral' };
  return { label: 'Ended', tone: 'neutral' };
}

const OUTCOMES: Readonly<Record<LicenceOutcome, string>> = {
  ended: 'We ended the licence',
  kept: 'They kept the licence',
  given_up: 'They gave the licence up',
  gone: 'The copy was gone for another reason',
};

/** What a case about a copy waits for, in a sentence or two; null when there is none. */
export function caseWords(
  { case: about, thread, status }: PersonLicence,
  { day, now }: { day: Written; now: Date },
): string | null {
  if (!about) return null;
  if (about.ended) return `${OUTCOMES[about.ended.outcome]} on ${day(about.ended.at)}.`;
  if (status === 'revoked') return 'The copy is gone, so there is nothing left to decide.';
  const told = `We wrote to them on ${day(about.openedAt)} that it ends on ${day(about.endsOn)}.`;
  const decideBy = (since: Date) =>
    `tell them what you decide by ${day(objectionDue(since))} (Game Licence 14.3).`;
  const { waitingSince } = about.elsewhere;
  if (waitingSince) {
    return `${told} They have written to us in another conversation since, and nobody has answered. Read that first. If it is about this, ${decideBy(waitingSince)}`;
  }
  if (thread?.waitingSince) return `${told} They have answered: ${decideBy(thread.waitingSince)}`;
  if (about.undelivered) {
    return 'Our email about it never reached them, so the licence can’t end by it. Keep the licence, and begin again once our emails to them arrive.';
  }
  return licenceMayEnd(about.endsOn) <= now
    ? `${told} That day has come. Look whether they have put it right, and then keep the licence or end it.`
    : `${told} Until then they can put it right or tell us that we are wrong.`;
}

/** Why a change was not made, for the founder. */
export const LICENCE_PROBLEMS: Readonly<
  Record<LicenceProblem, { status: number; message: string }>
> = {
  not_found: { status: 404, message: 'There is no such copy, or its owner has left.' },
  changed: {
    status: 409,
    message:
      'Somebody has done something about it since you opened this. Close this and look again.',
  },
  may_not_pause: {
    status: 409,
    message: 'Only copies that are handed out, an attack or fraud may be paused at once.',
  },
  too_early: {
    status: 409,
    message: 'The days that our email gave them are not over.',
  },
  not_told: {
    status: 409,
    message:
      'Our email about it never reached them. Keep the licence, and begin again once our emails to them arrive.',
  },
  waits_elsewhere: {
    status: 409,
    message:
      'They’ve written to us in another conversation since, and nobody has answered. Read it in the queue first.',
  },
  reasons_needed: {
    status: 422,
    message: 'They have written to us, so write down our reasons.',
  },
  more_to_read: {
    status: 409,
    message: 'They’ve written since you opened this. Close this and read it first.',
  },
};
