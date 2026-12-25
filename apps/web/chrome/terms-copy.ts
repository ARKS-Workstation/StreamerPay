import { NOTICE_DAYS } from '@sp/config';
import { earliestTermsStart, TERMS_RULES, type TermsRule } from '@sp/domain';
import { noticeDay } from '@sp/emails';

import type { TermsRuleChoice } from '../console-ui/terms-form';
import type { TermsStand } from '../lib/terms-notice';

/** New Creator Terms (29.2 to 29.5) in words for the console, where a founder announces them. */

/** A day of theirs, as the notice writes it: "Mar 1, 2027". */
export const termsDay = (day: string): string => noticeDay(new Date(`${day}T00:00:00Z`));

const RULE: Readonly<Record<TermsRule, { label: string; note: string }>> = {
  usual: {
    label: 'An ordinary change',
    note: `Creators hear about it at least ${NOTICE_DAYS.terms} days before it starts.`,
  },
  lower_rate: {
    label: 'It lowers a commission rate',
    note: `Creators hear about it at least ${NOTICE_DAYS.lowerRate} days before it starts.`,
  },
  better_for_you: {
    label: 'It only makes things better for them',
    note: 'It may start sooner than that, and the notice says why.',
  },
  law: {
    label: 'The law requires it sooner',
    note: 'It may start sooner than that, and the notice says why.',
  },
};

export const ruleName = (rule: TermsRule): string => RULE[rule].label;

/** Why a version that starts on this day cannot be announced under a rule any more. */
export const tooSoon = (rule: TermsRule, now: Date): string =>
  `Too late for this one: announced today, it could start on ${termsDay(earliestTermsStart(rule, now))} at the earliest.`;

/** The kinds of change a founder chooses from, with what this start day leaves no time for. */
export const ruleChoices = (startsOn: string, now: Date): TermsRuleChoice[] =>
  TERMS_RULES.map((rule) => ({
    rule,
    ...RULE[rule],
    ...(startsOn < earliestTermsStart(rule, now) ? { disabledReason: tooSoon(rule, now) } : {}),
  }));

const creators = (count: number) => (count === 1 ? '1 creator' : `${count} creators`);

/** Who heard of a version so far. */
export function toldWords({ told, left }: { told: number; left: number }): string {
  if (left === 0) return `${creators(told)} heard about it.`;
  return `${told} of ${creators(told + left)} heard about it so far.`;
}

/** Where the Creator Terms stand, in a sentence or two. */
export function standWords(stand: TermsStand): string {
  switch (stand.state) {
    case 'draft':
      return `The text on the site, version ${stand.version}, is a draft. You can announce it here once it’s final and has a start day.`;
    case 'nobody':
      return `Version ${stand.version} starts on ${termsDay(stand.startsOn)}. Nobody has agreed to an earlier one, so there’s nobody to tell.`;
    case 'ready':
      return `Version ${stand.version} starts on ${termsDay(stand.startsOn)}. ${creators(stand.creators)} agreed to an earlier one and ${stand.creators === 1 ? 'hasn’t' : 'haven’t'} heard about it yet.`;
    case 'late':
      return `Version ${stand.version} started on ${termsDay(stand.startsOn)}, and nobody heard about it before. Give the text a later start day, then announce it here.`;
    case 'announced':
      return `Version ${stand.version} starts on ${termsDay(stand.startsOn)}. ${toldWords(stand)}${
        stand.textStartsOn === stand.startsOn
          ? ''
          : ` The text on the site now says ${stand.textStartsOn === null ? 'no day' : termsDay(stand.textStartsOn)}: put the announced day back, or give the text a new version and announce that.`
      }`;
  }
}

/** The same in a few words, for the Messages page. */
export function standLine(stand: TermsStand): string {
  switch (stand.state) {
    case 'draft':
      return `version ${stand.version} is a draft`;
    case 'nobody':
      return `version ${stand.version}, nobody to tell`;
    case 'ready':
    case 'late':
      return `version ${stand.version} isn’t announced yet`;
    case 'announced':
      return `version ${stand.version} is announced`;
  }
}
