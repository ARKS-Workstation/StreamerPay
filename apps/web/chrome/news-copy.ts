import { noticeDay } from '@sp/emails';

import type { PolicyStand } from '../lib/account-news';

/** What everybody with an account hears, in words for the console, where a founder announces it. */

/** A day of theirs, as the email writes it: "Mar 1, 2027". */
export const newsDay = (day: string): string => noticeDay(new Date(`${day}T00:00:00Z`));

export const peopleWords = (count: number): string =>
  count === 1 ? '1 person' : `${count} people`;

/** Who heard of something so far. */
export function heardWords({ told, left }: { told: number; left: number }): string {
  if (left === 0) return `${peopleWords(told)} heard about it.`;
  return `${told} of ${peopleWords(told + left)} heard about it so far.`;
}

/** Where the Privacy Policy stands, in a sentence or two. */
export function policyWords(stand: PolicyStand): string {
  switch (stand.state) {
    case 'draft':
      return `The text on the site, version ${stand.version}, is a draft. You can announce it here once it’s final and has a start day.`;
    case 'late':
      return `Version ${stand.version} starts on ${newsDay(stand.startsOn)}, which is too soon to tell people in time. If it matters to them, give the text a later start day, then announce it here. If it’s a small fix, say so below.`;
    case 'ready':
      return `Version ${stand.version} starts on ${newsDay(stand.startsOn)}. ${peopleWords(stand.people)} ${stand.people === 1 ? 'has' : 'have'} an account and ${stand.people === 1 ? 'hasn’t' : 'haven’t'} heard about it yet.`;
    case 'small_fix':
      return `Version ${stand.version} is a small fix, so nobody has to hear about it.`;
    case 'announced':
      return `Version ${stand.version} starts on ${newsDay(stand.startsOn)}. ${heardWords(stand)}${
        stand.textStartsOn === stand.startsOn
          ? ''
          : ` The text on the site now says ${stand.textStartsOn === null ? 'no day' : newsDay(stand.textStartsOn)}: put the announced day back, or give the text a new version and announce that.`
      }`;
  }
}

/** The same in a few words, for the Messages page. */
export function policyLine(stand: PolicyStand): string {
  switch (stand.state) {
    case 'draft':
      return `version ${stand.version} is a draft`;
    case 'late':
    case 'ready':
      return `version ${stand.version} isn’t announced yet`;
    case 'small_fix':
      return `version ${stand.version} is a small fix`;
    case 'announced':
      return `version ${stand.version} is announced`;
  }
}
