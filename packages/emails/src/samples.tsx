import type { CompanyIdentity } from '@sp/config';
import type { ReactElement } from 'react';

import { CodeEmail } from './templates/code';
import { ConfirmEmail } from './templates/confirm';
import { NoteEmail } from './templates/note';

/**
 * One example of each template use, for the snapshot tests and the development previews
 * (`/dev/emails`). Example values only: real sends fill these from the ledger, config and the
 * request (plan 11.5).
 */
export const SAMPLE_COMPANY: CompanyIdentity = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Exempelgatan 1, 111 22 Stockholm, Sweden',
};

export const SAMPLE_ORIGIN = 'https://streamerpay.example';

export interface EmailSample {
  name: string;
  /** Which use of the template it shows. */
  description: string;
  element: ReactElement;
}

/** The samples, with links and font files on `origin` (the previews pass the dev server's). */
export function emailSamples(origin: string = SAMPLE_ORIGIN): EmailSample[] {
  return [
    {
      name: 'note-lead',
      description: 'Note: a lead email (E1), with the one sign-in button.',
      element: (
        <NoteEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          subject="Your code could sell our games"
          preheader="Three games, your own code, and a minute to get started."
          paragraphs={[
            'Hi Maya,',
            'We make three games and we want streamers to sell them. Play one on stream with your code, and you get 30% of each sale after sales tax and card fees.',
            'Signing in takes a minute and gives you your code and links.',
          ]}
          button={{
            label: 'Sign in with Twitch or YouTube',
            href: `${origin}/join?t=sample-lead-token`,
          }}
          signature="Alex"
          unsubscribeUrl={`${origin}/unsubscribe?t=sample-unsubscribe-token`}
        />
      ),
    },
    {
      name: 'note-link-fix',
      description: 'Note: a nudge with text to paste (the missing-link fix).',
      element: (
        <NoteEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          subject="Your last video is missing your link"
          preheader="One line in your description and the next sale counts."
          paragraphs={[
            'Hi Maya,',
            "Your last video doesn't have your link in the description, so sales from it can't be credited to you.",
            'Paste this line into the description:',
          ]}
          paste={`Get the game: ${origin}/games/horror?code=MAYA`}
          button={{ label: 'Open your dashboard', href: `${origin}/dashboard` }}
          signature="Alex"
          unsubscribeUrl={`${origin}/unsubscribe?t=sample-unsubscribe-token`}
        />
      ),
    },
    {
      name: 'code',
      description: 'Code: a buyer’s sign-in code.',
      element: (
        <CodeEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          context="Here's your code for signing in to StreamerPay."
          code="482913"
        />
      ),
    },
    {
      name: 'confirm-opt-in',
      description: 'Confirm: the notify-me double opt-in.',
      element: (
        <ConfirmEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          kind="opt-in"
          subject="Confirm you want to hear when Horror launches"
          preheader="One click and we'll tell you when it's out."
          request="You asked to hear when Horror launches, from buyer@example.com."
          action={{ label: 'Confirm', href: `${origin}/notify/confirm?t=sample-token` }}
        />
      ),
    },
    {
      name: 'confirm-bank-change',
      description: 'Confirm: a bank-detail change confirmation.',
      element: (
        <ConfirmEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          kind="opt-in"
          subject="Confirm your new bank details"
          preheader="Your payout account changes once you confirm."
          request="You asked to change the bank account your payouts go to, from maya@example.com."
          details={[
            { label: 'New account', value: '•••• 4821' },
            { label: 'Country', value: 'SE' },
          ]}
          action={{ label: 'Confirm', href: `${origin}/settings/payout/confirm?t=sample` }}
        />
      ),
    },
    {
      name: 'confirm-security',
      description: 'Confirm: a security notice sent to the old address.',
      element: (
        <ConfirmEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          kind="security"
          subject="Your bank details changed"
          preheader="Payouts now go to the account below."
          request="The bank account for your payouts changed on 3 March 2027, from maya@example.com."
          details={[{ label: 'New account', value: '•••• 4821' }]}
        />
      ),
    },
  ];
}

/** The samples as the snapshot tests render them. */
export const EMAIL_SAMPLES: readonly EmailSample[] = emailSamples();
