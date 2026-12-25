import type { AddressMail, LeadNext, LeadRow } from '@sp/db';
import { PREFERENCE_CATEGORIES } from '@sp/domain';
import type { StatusTone } from '@sp/ui/components';

import { EMAIL_SWITCHES } from '../lib/email-switches';

/**
 * A lead in words for the console (plan 11.2, 14.2): its status, what it gets next and what mail
 * still goes to it. The founders know the emails of the sequence as E1, E2 and E3.
 */

export const LEAD_STATUS: Readonly<Record<LeadRow['status'], { label: string; tone: StatusTone }>> =
  {
    imported: { label: 'Imported', tone: 'info' },
    in_sequence: { label: 'In sequence', tone: 'info' },
    engaged: { label: 'Engaged', tone: 'success' },
    signed_up: { label: 'Signed up', tone: 'success' },
    unsubscribed: { label: 'Unsubscribed', tone: 'warning' },
    bounced: { label: 'Bounced', tone: 'danger' },
    complained: { label: 'Complained', tone: 'danger' },
    not_a_streamer: { label: 'Not a streamer', tone: 'warning' },
  };

type Stopped = Extract<LeadNext, { state: 'stopped' }>['why'];
type Held = NonNullable<Extract<LeadNext, { state: 'due' }>['held']>;

const STOPPED: Readonly<Record<Stopped, string>> = {
  engaged: 'They wrote to us or signed in',
  signed_up: 'They signed up',
  unsubscribed: 'They unsubscribed',
  bounced: 'An email to them bounced',
  complained: 'They reported an email as spam',
  not_a_streamer: 'They don’t stream',
  suppressed: 'One of us blocked the address',
};

const HELD: Readonly<Record<Held, string>> = {
  switch: 'It waits: the kill switch for lead waves is off.',
  wave: 'It waits: the wave is paused.',
  reply: 'It waits until a founder settles what they wrote.',
  news: 'It waits: the playtest it was about is over.',
};

/** What a lead gets next, in a sentence or two; `date` is how the founder reads a moment. */
export function leadNextWords(next: LeadNext, date: (at: Date) => string, now: Date): string {
  switch (next.state) {
    case 'stopped':
      return `${STOPPED[next.why]}, so the sequence has stopped.`;
    case 'opted_out':
      return 'They turned invitations off, so nothing more of the sequence goes out.';
    case 'no_wave':
      return 'It’s in no wave yet, so nothing goes out.';
    case 'due': {
      const step = `E${next.step}`;
      if (next.at > now) {
        return next.held
          ? `${step} is due on ${date(next.at)}. ${HELD[next.held]}`
          : `${step} goes out on ${date(next.at)}.`;
      }
      return `${step} is due. ${next.held ? HELD[next.held] : 'It goes out within minutes.'}`;
    }
    case 'queued':
      return next.held
        ? `E${next.step} is due. ${HELD[next.held]}`
        : `E${next.step} is on its way.`;
    case 'failed':
      return `E${next.step} could not be sent, and we don’t try again.`;
    case 'waits_for_e3':
      return 'E1 and E2 went out. E3 goes with the first playtest or the launch.';
    case 'finished':
      return 'E1, E2 and E3 went out. The sequence is over.';
  }
}

/** Why nothing at all goes to an address, receipts included. */
export const NOTHING_GOES: Readonly<
  Record<Exclude<NonNullable<AddressMail['stopped']>, 'unsubscribe'>, string>
> = {
  bounce: 'an email to it bounced',
  complaint: 'they reported one as spam',
  manual: 'one of us blocked it',
};

/** What always goes, unless nothing does. */
const SERVICE_MAIL = 'receipts, payout notices and codes they ask for';

/** Whether "Stop emails" would stop anything there. */
export const canStop = (mail: AddressMail): boolean => mail.on.length > 0 || mail.launch;

/** What mail still goes to one of somebody's addresses, in a sentence or two. */
export function mailWords(mail: AddressMail): string {
  const { stopped, on, launch, paused, closed } = mail;
  if (stopped !== null && stopped !== 'unsubscribe') {
    return `Nothing, not even receipts: ${NOTHING_GOES[stopped]}.`;
  }
  const names = on.map((category) => `“${EMAIL_SWITCHES[category].label}”`);
  const words = [
    closed
      ? 'Their account is closed. We only still write about money that isn’t settled yet.'
      : on.length === 0
        ? `${stopped ? 'They unsubscribed' : 'They turned every kind off'}. Only ${SERVICE_MAIL} still go.`
        : on.length === PREFERENCE_CATEGORIES.length
          ? 'Everything.'
          : `Only ${names.join(' and ')}.`,
  ];
  if (launch) words.push('The launch email they asked for goes too.');
  if (paused) words.push('They paused tips, recaps and playtest invitations for now.');
  return words.join(' ');
}
