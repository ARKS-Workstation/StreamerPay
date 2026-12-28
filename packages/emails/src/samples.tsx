import { ourHosts, type CompanyIdentity } from '@sp/config';
import type { ReactElement } from 'react';

import { ANSWER_DRAFTS } from './answer-drafts';
import { E1_DRAFT, E2_DRAFT, REPLY_SIGN_IN_DRAFT, type VariantText } from './lead-drafts';
import { LINK_FIX_DRAFTS, type LinkFixPlatform } from './link-fix-drafts';
import { newAddressConfirmation } from './new-address';
import { plannedEndNotice } from './licence-notices';
import { policyNotice, suspensionNotice, termsNotice, type Notice } from './notices';
import { notifyConfirmation } from './notify';
import { NO_SALE_DRAFTS, STALL_NEXT_DRAFT, STALL_SOLD_DRAFT } from './nudge-drafts';
import {
  launchEmail,
  playtestInviteWords,
  playtestMovedWords,
  playtestOverWords,
  type LaunchWords,
} from './playtest';
import { launchWords } from './launch';
import { E3_LAUNCH_DRAFT, LAUNCH_CODE_DRAFT, LAUNCH_DRAFT } from './launch-drafts';
import { E3_PLAYTEST_DRAFT, PLAYTEST_INVITE_DRAFT } from './playtest-drafts';
import { fillSlots, recipientSlotValues, termSlotValues, type SlotValues } from './slots';
import { addedSignInNotice } from './account-notices';
import { cameBack } from './account-security';
import { payoutDetailsConfirmation } from './payout-details';
import { AnswerEmail } from './templates/answer';
import { BankDetailsEmail } from './templates/bank-details';
import { CodeEmail } from './templates/code';
import { ConfirmEmail } from './templates/confirm';
import { FounderDigestEmail } from './templates/digest';
import { FirstSaleClearedEmail } from './templates/first-sale-cleared';
import { LaunchEmail } from './templates/launch';
import { LeadNote } from './templates/lead-note';
import { linkFixWords } from './templates/link-fix';
import { NoteEmail } from './templates/note';
import { NoticeEmail } from './templates/notice';
import { nudgeNote, type NudgeWords } from './templates/nudge';
import { PayoutPaidEmail, type SentPayout } from './templates/payout-paid';
import { RecapEmail, type RecapPart } from './templates/recap';
import { ReceiptEmail, type ReceiptOrder, type ReceiptWithdrawal } from './templates/receipt';
import { RefundEmail, type RefundedOrder } from './templates/refund';
import { RefundDeclinedEmail } from './templates/refund-declined';
import { RefundFailedEmail } from './templates/refund-failed';
import { noSaleWords, stallWords, type StallFacts } from './templates/series';
import { SupportEmail } from './templates/support';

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
  /** A first draft that a founder approves or rewrites: docs/emails has a copy for them to read. */
  draft?: true;
}

/**
 * A lead draft as a lead would get it: the terms in force, a sample form date (seen on a fixed
 * day, so the preview never changes with the calendar) and an example founder's first name; the
 * real one is the approving founder's (M1a.16).
 */
function leadSample(draft: VariantText, origin: string, own: SlotValues = {}): ReactElement {
  return (
    <LeadNote
      variant={{ ...draft, signature: 'Alex' }}
      values={{
        ...own,
        ...termSlotValues(),
        ...recipientSlotValues({
          formDate: new Date('2026-11-12T00:00:00Z'),
          now: new Date('2026-12-08T12:00:00Z'),
        }),
      }}
      company={SAMPLE_COMPANY}
      origin={origin}
      joinUrl={`${origin}/join?t=sample-lead-token`}
      unsubscribeUrl={`${origin}/unsubscribe?t=sample-unsubscribe-token`}
    />
  );
}

/** A founder's answer, made of two entries of the answer bank and a line of their own. */
function answerSample(origin: string): ReactElement {
  const about = (question: string) =>
    ANSWER_DRAFTS.find((entry) => entry.question === question)?.answer ?? '';
  const text = [
    'Hi Maya,',
    about('How much do I earn?'),
    about('How do you pay, and what does it cost me?'),
    // A link of ours as production has it, which the previews' http address is not.
    `You can start here: ${SAMPLE_ORIGIN}/join`,
  ].join('\n\n');
  return (
    <AnswerEmail
      company={SAMPLE_COMPANY}
      origin={origin}
      subject="Re: Your code could sell our games"
      text={fillSlots(text, termSlotValues())}
      signature="Alex"
      ourHosts={ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN })}
      unsubscribeUrl={`${origin}/unsubscribe?t=sample-unsubscribe-token`}
    />
  );
}

/** A founder's answer to a buyer whose game does not start. */
function supportSample(origin: string): ReactElement {
  return (
    <SupportEmail
      company={SAMPLE_COMPANY}
      origin={origin}
      subject="The game doesn’t work (#K7Q2MD)"
      text={[
        'Hi,',
        'Thank you for the crash log: it stops while it loads the first level, because of the graphics driver. Please install the newest one from the maker’s own site and start the game again.',
        `If that doesn’t help, you can have your money back: ${SAMPLE_ORIGIN}/help/refunds`,
      ].join('\n\n')}
      signature="Alex"
      ourHosts={ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN })}
      answers={'It stops at the loading screen, every time.\nWindows 11, GeForce GTX 1060.'}
    />
  );
}

/** That we plan to end somebody's licence, as a founder sends it from their page. */
function licenceSample(origin: string): ReactElement {
  const { subject, body } = plannedEndNotice({
    ...{ game: 'Horror', breach: 'copies', paused: false, bought: true, origin: SAMPLE_ORIGIN },
    facts: 'The copy with your order number was uploaded to a file site on March 1.',
    endsOn: new Date('2027-03-17T00:00:00Z'),
  });
  return (
    <SupportEmail
      company={SAMPLE_COMPANY}
      origin={origin}
      subject={`${subject} (#K7Q2MD)`}
      text={body}
      signature="Alex"
      ourHosts={ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN })}
      answers={null}
      notice
    />
  );
}

/** A nudge as it goes out. */
const nudgeSample = (words: NudgeWords, origin: string): ReactElement => (
  <NoteEmail
    {...nudgeNote(words, {
      company: SAMPLE_COMPANY,
      origin,
      unsubscribeUrl: `${origin}/unsubscribe?t=sample-unsubscribe-token`,
    })}
  />
);

/** What a streamer pastes in their chat about a game, as code writes it. */
const chatSample = (game: string, slug: string, origin: string): string =>
  `Get ${game} for less with code MAYA. I earn a commission when you buy with my code.\n${origin}/games/${slug}?code=MAYA&s=chat`;

/** The email about a series that stopped (draft): one with sales, and one without. */
const stallSample = (facts: Pick<StallFacts, 'sales' | 'cents'>, origin: string): ReactElement =>
  nudgeSample(
    stallWords(
      { ...(facts.sales > 0 ? STALL_SOLD_DRAFT : STALL_NEXT_DRAFT), signature: 'Alex' },
      { ...facts, game: sampleGame, nextGame: 'Cozy', text: chatSample('Cozy', 'cozy', origin) },
      { origin },
    ),
    origin,
  );

/** The email after three streams without a sale (draft), with the first tip. */
const noSaleSample = (origin: string): ReactElement => {
  const [draft] = NO_SALE_DRAFTS;
  if (!draft) throw new Error('there is a first draft');
  const text = chatSample(sampleGame, 'horror', origin);
  const wording = { ...draft, signature: 'Alex' };
  return nudgeSample(noSaleWords(wording, { checked: 3, working: 2, text }, { origin }), origin);
};

/** The email about a missing link (draft), with the text to paste as code writes it. */
function linkFixSample(platform: LinkFixPlatform, title: string, origin: string): ReactElement {
  const id = platform === 'youtube' ? 'sample-video' : 'sample-stream';
  const words = linkFixWords(
    { ...LINK_FIX_DRAFTS[platform], signature: 'Alex' },
    {
      platform,
      title,
      text: `Get Horror for less with code MAYA. I earn a commission when you buy with my code.\n${origin}/games/horror?code=MAYA&s=${id}`,
    },
    { origin, ourHosts: ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN }) },
  );
  return nudgeSample(words, origin);
}

const sampleGame = 'Horror';
const samplePlaytest = { game: sampleGame, endsAt: new Date('2027-03-21T18:00:00Z') };
const sampleMoment = (origin: string) => ({
  now: new Date('2027-03-01T09:00:00Z'),
  libraryUrl: `${origin}/library`,
});

/** News of a game as a Launch; a game has no picture of its own until its art is there. */
function launchSample(words: LaunchWords, origin: string, picture = false): ReactElement {
  const keyArt = picture
    ? // Any picture of ours: a game's own is in the `assets` bucket.
      { url: `${origin}/apple-icon.png`, alt: 'Horror: a hall with one lamp' }
    : null;
  return (
    <LaunchEmail
      {...launchEmail(
        words,
        { game: samplePlaytest.game, keyArt },
        {
          company: SAMPLE_COMPANY,
          origin,
          unsubscribeUrl: `${origin}/unsubscribe?t=sample-unsubscribe-token`,
        },
      )}
    />
  );
}

/** A notice, its links as production has them, which the previews' http address does not allow. */
function noticeSample(notice: Notice<string>, origin: string): ReactElement {
  return (
    <NoticeEmail
      company={SAMPLE_COMPANY}
      origin={origin}
      dashboardUrl={`${origin}/dashboard/notices`}
      subject={notice.subject}
      body={notice.body}
      ourHosts={ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN })}
    />
  );
}

/** An order with a streamer's code, as the game's price and the terms make it (plan 5.4). */
const sampleOrder = (origin: string): ReceiptOrder => ({
  id: '0193f1c2-7a41-7c3e-9d52-4b8e6f0a1c35',
  game: 'Horror',
  // Any picture of ours: a game's own is in the `assets` bucket.
  capsuleUrl: `${origin}/apple-icon.png`,
  paidAt: new Date('2027-03-04T09:12:00Z'),
  listPriceCents: 2999n,
  code: { code: 'MAYA', discountCents: 300n },
  taxCents: 216n,
  taxIncluded: false,
  totalCents: 2915n,
});

/** The whole of that order's payment, given back because the buyer asked for it. */
function sampleRefund(origin: string, over: Partial<RefundedOrder> = {}): RefundedOrder {
  const { id, game, totalCents, taxCents } = sampleOrder(origin);
  return {
    ...{ id, game, capsuleUrl: null, paidCents: totalCents, refundedCents: totalCents, taxCents },
    ...{ cause: 'asked', to: 'card', at: new Date('2027-03-11T20:05:00Z'), keepsGame: false },
    ...over,
  };
}

const refundSample = (origin: string, over?: Partial<RefundedOrder>): ReactElement => (
  <RefundEmail
    company={SAMPLE_COMPANY}
    origin={origin}
    refund={sampleRefund(origin, over)}
    libraryUrl={`${origin}/library`}
  />
);
/** Twelve horror sales, the five launch boosts, five sales of somebody they invited, one refund. */
const samplePayout: SentPayout = {
  period: '2027-02-01',
  amountCents: 11557n,
  reference: 'SP-2027-02-0031',
  paidAt: new Date('2027-02-03T10:05:00Z'),
  sales: 12,
  commissionCents: 9144n,
  boostCents: 2540n,
  referralCents: 635n,
  takenBackCents: -762n,
};

/** One sale, one that came later, and one on the two streams before: the three in the bar. */
const sampleRecap: RecapPart = {
  ...{ platform: 'twitch', name: 'Night two', nothing: null, money: 'Pending' },
  ...{ sales: 1, cents: 762n, notes: ['1 more sale came later, through its own link.'] },
  average: { streams: 2, sales: 0.5, cents: 381n },
};

/** What every sample of the recap has. */
const recapSample = (origin: string) => ({
  company: SAMPLE_COMPANY,
  origin,
  bar: {
    label: '1 more Horror sale to your payout',
    facts: ['oldest sale turns 30 days on Feb 18, 2027'],
    ...{ cleared: 0, total: 91, clearedCents: 0n, pendingCents: 2286n, minimumCents: 2500n },
  },
  dashboardUrl: `${origin}/dashboard`,
  unsubscribeUrl: `${origin}/unsubscribe?t=sample-unsubscribe-token`,
});

/** What a streamer sends with their invite link; the worker takes it from the text kit. */
const sampleInvite = (origin: string): string =>
  `Hey, do you know StreamerPay? You play their games, and when a viewer buys one with your code you earn a commission. Joining is free, and this is my invite link:
${origin}/join?ref=MAYA

If you join with my link and people buy with your code, StreamerPay pays me 5% of each sale after sales tax and card fees. That does not reduce what you get, which is 30% of each sale after sales tax and card fees.`;

/** The words of `content/legal/withdrawal.md`, cut short; the worker prints the real ones. */
const sampleWithdrawal = (origin: string): ReceiptWithdrawal => ({
  version: '1.0',
  url: `${origin}/terms/withdrawal`,
  confirmation: [
    {
      mark: '4.1',
      text: 'When you placed this Order, you ticked a box at checkout.',
      point: false,
    },
  ],
  sections: [
    {
      number: '5',
      title: 'Information about your right to withdraw',
      lines: [
        {
          mark: '5.3',
          text: 'You can do this in any of these ways:',
          point: false,
        },
        {
          mark: '(a)',
          text: 'open your library, find the Game and press "Request refund";',
          point: true,
        },
        { mark: '(b)', text: 'send an email to hello@streamerpay.example.', point: true },
      ],
    },
    {
      number: '7',
      title: 'The withdrawal form',
      lines: [
        { mark: '7.2', text: 'I give notice that I withdraw from my contract:', point: false },
        { mark: '(a)', text: 'Name of the Game: ....................', point: true },
      ],
    },
  ],
});

/** The samples, with links and font files on `origin` (the previews pass the dev server's). */
export function emailSamples(origin: string = SAMPLE_ORIGIN): EmailSample[] {
  return [
    {
      name: 'lead-e1',
      description: 'E1, the first lead email (draft), as a Note.',
      element: leadSample(E1_DRAFT, origin),
      draft: true,
    },
    {
      name: 'lead-e2',
      description: 'E2, the second lead email (draft), as a Note.',
      element: leadSample(E2_DRAFT, origin),
      draft: true,
    },
    {
      name: 'lead-e3',
      description: 'E3, the third and last lead email, at the first playtest (draft), as a Note.',
      element: leadSample(E3_PLAYTEST_DRAFT, origin, { game: samplePlaytest.game }),
      draft: true,
    },
    {
      name: 'lead-e3-launch',
      description: 'E3 for leads who had none at a playtest, at a launch (draft), as a Note.',
      element: leadSample(E3_LAUNCH_DRAFT, origin, { game: sampleGame }),
      draft: true,
    },
    {
      name: 'lead-reply',
      description: 'The answer to a lead who wants in (draft), as a Note.',
      element: leadSample(REPLY_SIGN_IN_DRAFT, origin),
      draft: true,
    },
    {
      name: 'answer',
      description: 'A founder’s answer to a question someone wrote back with.',
      element: answerSample(origin),
    },
    {
      name: 'support',
      description: 'A founder’s answer to somebody who wrote to support.',
      element: supportSample(origin),
    },
    {
      name: 'licence-planned-end',
      description: 'We plan to end a licence: why, how to put it right, and until when.',
      element: licenceSample(origin),
    },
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
      name: 'link-fix-video',
      description: 'A video without its streamer’s link (draft), as a Note with the text to paste.',
      element: linkFixSample('youtube', 'Horror, part 1: the first night', origin),
      draft: true,
    },
    {
      name: 'link-fix-stream',
      description: 'A stream whose link nobody used (draft), as a Note with the text to paste.',
      element: linkFixSample('twitch', 'First night in the Horror game', origin),
      draft: true,
    },
    {
      name: 'playtest-invite',
      description: 'Launch: a playtest that a creator has the build of (draft).',
      element: launchSample(
        playtestInviteWords(PLAYTEST_INVITE_DRAFT, samplePlaytest, sampleMoment(origin)),
        origin,
      ),
      draft: true,
    },
    {
      name: 'playtest-moved',
      description: 'Launch: the end of a playtest has moved, with the game’s key art.',
      element: launchSample(
        playtestMovedWords(
          {
            game: samplePlaytest.game,
            endsAt: new Date('2027-03-28T18:00:00Z'),
            toldEnd: samplePlaytest.endsAt,
          },
          sampleMoment(origin),
        ),
        origin,
        true,
      ),
    },
    {
      name: 'notice-privacy',
      description:
        'Notice of a new Privacy Policy, for somebody who has an account and is no creator.',
      element: (
        <NoticeEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          dashboardUrl={null}
          {...policyNotice({
            startsOn: new Date('2027-03-01T00:00:00Z'),
            whatIsNew: 'Another company sends our emails, so it gets your email address.',
            why: 'It is in the EU, and the one we have now is not.',
            origin: SAMPLE_ORIGIN,
          })}
          ourHosts={ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN })}
        />
      ),
    },
    {
      name: 'playtest-over',
      description: 'Launch: a playtest that ended sooner than its creators were told.',
      element: launchSample(
        playtestOverWords(
          { game: samplePlaytest.game, endsAt: new Date('2027-03-10T09:30:00Z') },
          sampleMoment(origin),
        ),
        origin,
      ),
    },
    {
      name: 'stall-sold',
      description:
        'A series that stopped (draft): what it brought the streamer, and the next game.',
      element: stallSample({ sales: 3, cents: 2286n }, origin),
      draft: true,
    },
    {
      name: 'stall-next',
      description: 'A series that stopped without a sale (draft): the next game alone.',
      element: stallSample({ sales: 0, cents: 0n }, origin),
      draft: true,
    },
    {
      name: 'no-sale',
      description: 'Three streams without a sale (draft): a look at the links, and a tip.',
      element: noSaleSample(origin),
      draft: true,
    },
    {
      name: 'launch-code',
      description: 'Launch: a game is out, with the code of the streamer who brought them (draft).',
      element: launchSample(
        launchWords(
          LAUNCH_CODE_DRAFT,
          { game: sampleGame, code: 'MAYA' },
          `${origin}/games/horror?code=MAYA`,
        ),
        origin,
      ),
      draft: true,
    },
    {
      name: 'launch',
      description: 'Launch: a game is out, for somebody whom no streamer brought (draft).',
      element: launchSample(
        launchWords(LAUNCH_DRAFT, { game: sampleGame, code: null }, `${origin}/games/horror`),
        origin,
      ),
      draft: true,
    },
    {
      name: 'code',
      description: 'Code: a buyer’s sign-in code.',
      element: (
        <CodeEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          context="Here’s your code for signing in to StreamerPay."
          code="482913"
        />
      ),
    },
    {
      name: 'confirm-opt-in',
      description: 'Confirm: the notify-me double opt-in.',
      element: (
        <ConfirmEmail
          {...notifyConfirmation({
            company: SAMPLE_COMPANY,
            origin,
            gameTitle: 'Horror',
            email: 'viewer@example.com',
            confirmUrl: `${origin}/notify/confirm?t=sample-token`,
            unsubscribeUrl: `${origin}/unsubscribe?t=sample-unsubscribe-token`,
          })}
        />
      ),
    },
    {
      name: 'confirm-on-the-list',
      description: 'Confirm: a notify-me sign-up by an address that is on the list already.',
      element: (
        <ConfirmEmail
          {...notifyConfirmation({
            company: SAMPLE_COMPANY,
            origin,
            gameTitle: 'Horror',
            email: 'viewer@example.com',
            confirmUrl: null,
            unsubscribeUrl: `${origin}/unsubscribe?t=sample-unsubscribe-token`,
          })}
        />
      ),
    },
    {
      name: 'confirm-new-address',
      description: 'Confirm: a creator’s new address, after the old one bounced.',
      element: (
        <ConfirmEmail
          {...newAddressConfirmation({
            company: SAMPLE_COMPANY,
            origin,
            email: 'maya@example.com',
            confirmUrl: `${origin}/dashboard/settings/email?t=sample-token`,
          })}
        />
      ),
    },
    {
      name: 'confirm-bank-change',
      description: 'Confirm: new bank details, which count once the link is opened.',
      element: (
        <ConfirmEmail
          {...payoutDetailsConfirmation({
            company: SAMPLE_COMPANY,
            origin,
            email: 'maya@example.com',
            ending: '4821',
            ...{ first: false, sameAccount: false },
            confirmUrl: `${origin}/dashboard/settings/payout-details?t=sample-token`,
          })}
        />
      ),
    },
    {
      name: 'confirm-bank-details',
      description: 'Confirm: the first bank details, which count with the link or a week later.',
      element: (
        <ConfirmEmail
          {...payoutDetailsConfirmation({
            company: SAMPLE_COMPANY,
            origin,
            email: 'maya@example.com',
            ending: '4821',
            ...{ first: true, sameAccount: false },
            confirmUrl: `${origin}/dashboard/settings/payout-details?t=sample-token`,
          })}
        />
      ),
    },
    {
      name: 'notice-sign-in-added',
      description: 'Notice: another Google account signed in to the streamer’s account.',
      element: noticeSample(
        addedSignInNotice({ provider: 'google', hadAnother: false, others: [] }),
        origin,
      ),
    },
    {
      name: 'confirm-came-back',
      description: 'Confirm: a closed account is open again, told to the address it had before.',
      element: (
        <ConfirmEmail
          {...cameBack({ company: SAMPLE_COMPANY, origin, email: 'maya@example.com' })}
        />
      ),
    },
    {
      name: 'notice-terms',
      description: 'Notice: new Creator Terms.',
      element: noticeSample(
        termsNotice({
          startsOn: new Date('2027-04-15T00:00:00Z'),
          whatIsNew: 'we can send payouts through Wise as well as by bank transfer.',
          why: 'streamers outside Europe asked for a faster way to get paid.',
          sooner: null,
          origin: SAMPLE_ORIGIN,
        }),
        origin,
      ),
    },
    {
      name: 'notice-suspension',
      description: 'Notice: a suspended account, with the reasons and how to object.',
      element: noticeSample(
        suspensionNotice({
          reason: 'not_fixed',
          facts:
            'On March 3 we asked you to take your code off a coupon site. It was still listed there on March 18.',
          since: new Date('2027-03-19T00:00:00Z'),
          origin: SAMPLE_ORIGIN,
        }),
        origin,
      ),
    },
    {
      name: 'payout-paid',
      description: 'Numbers: a payout that was sent, and the invite for those who can.',
      element: (
        <PayoutPaidEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          payout={samplePayout}
          ending="7466"
          dashboardUrl={`${origin}/dashboard`}
          invite={{ message: sampleInvite(origin) }}
        />
      ),
    },
    {
      name: 'payout-paid-given-back',
      description: 'Numbers: a payout with money in it that a dispute had taken, and we won.',
      element: (
        <PayoutPaidEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          payout={{
            ...samplePayout,
            ...{ amountCents: 8200n, commissionCents: 7200n, sales: 3 },
            ...{ boostCents: 0n, referralCents: 0n, takenBackCents: 1000n },
          }}
          ending="7466"
          dashboardUrl={`${origin}/dashboard`}
        />
      ),
    },
    {
      name: 'payout-paid-plain',
      description: 'Numbers: a first payout, for one kind of money and without an invite.',
      element: (
        <PayoutPaidEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          payout={{
            ...samplePayout,
            ...{ amountCents: 3048n, commissionCents: 3048n, sales: 4 },
            ...{ boostCents: 0n, referralCents: 0n, takenBackCents: 0n },
          }}
          ending="7466"
          dashboardUrl={`${origin}/dashboard`}
        />
      ),
    },
    {
      name: 'first-sale-cleared',
      description: 'Numbers: the first sale that cleared, with its launch boost and the invite.',
      element: (
        <FirstSaleClearedEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          sale={{ game: 'Horror', commissionCents: 762n, boostCents: 508n, cents: 1270n }}
          bar={{
            ...{ label: '1 more Horror sale to your payout', cleared: 50, total: 81 },
            facts: ['2 of 3 different buyers', 'oldest sale turns 30 days on Feb 18, 2027'],
            ...{ clearedCents: 1270n, pendingCents: 762n, minimumCents: 2500n },
          }}
          dashboardUrl={`${origin}/dashboard/money`}
          invite={{ message: sampleInvite(origin) }}
        />
      ),
    },
    {
      name: 'bank-details',
      description: 'Numbers: money is pending, and we have no bank details to send it to.',
      element: (
        <BankDetailsEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          money={{ pendingCents: 762n, clearedCents: 0n }}
          bar={{
            ...{ label: '3 more Horror sales to your payout', cleared: 0, total: 30 },
            facts: ['1 of 3 different buyers', 'oldest sale turns 30 days on Feb 18, 2027'],
            ...{ clearedCents: 0n, pendingCents: 762n, minimumCents: 2500n },
          }}
          detailsUrl={`${origin}/dashboard/settings/payout-details`}
        />
      ),
    },
    {
      name: 'bank-details-cleared',
      description: 'Numbers: the same, once enough has cleared for a payout.',
      element: (
        <BankDetailsEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          money={{ pendingCents: 762n, clearedCents: 3810n }}
          bar={{
            label: 'You’re set for the Mar 1, 2027 batch once we have your bank details',
            ...{ facts: [], cleared: 152, total: 182 },
            ...{ clearedCents: 3810n, pendingCents: 762n, minimumCents: 2500n },
          }}
          detailsUrl={`${origin}/dashboard/settings/payout-details`}
        />
      ),
    },
    {
      name: 'recap',
      description: 'Numbers: the recap of a stream that sold something, with its averages.',
      element: <RecapEmail {...recapSample(origin)} recaps={[sampleRecap]} links={[]} />,
    },
    {
      name: 'recap-nothing',
      description: 'Numbers: the recap of a stream without a sale, on which the link was missing.',
      element: (
        <RecapEmail
          {...recapSample(origin)}
          recaps={[
            {
              ...{ ...sampleRecap, name: 'Night three', sales: 0, cents: 0n, notes: [] },
              nothing: 'No sales from this one yet. Sales can arrive for days after a stream.',
            },
          ]}
          links={[
            {
              ...{ platform: 'twitch', title: 'Night three' },
              text: `Get 10% off Horror with my code: ${origin}/games/horror?code=MAYA`,
            },
          ]}
        />
      ),
    },
    {
      name: 'recap-several',
      description: 'Numbers: one recap of a stream and a video of the same day.',
      element: (
        <RecapEmail
          {...recapSample(origin)}
          recaps={[
            {
              ...{ platform: 'youtube', name: 'Horror, part four', money: 'Pending', notes: [] },
              nothing: 'No sales from this one yet. Sales can arrive for days after a video.',
              ...{ sales: 0, cents: 0n, average: null },
            },
            sampleRecap,
          ]}
          links={[]}
        />
      ),
    },
    {
      name: 'receipt',
      description: 'Receipt: a purchase with a streamer’s code, with the game’s picture.',
      element: (
        <ReceiptEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          order={sampleOrder(origin)}
          libraryUrl={`${origin}/library`}
          withdrawal={null}
        />
      ),
    },
    {
      name: 'receipt-tax-included',
      description: 'Receipt: without a code, where the price has the tax in it.',
      element: (
        <ReceiptEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          order={{
            ...sampleOrder(origin),
            capsuleUrl: null,
            code: null,
            taxCents: 600n,
            taxIncluded: true,
            totalCents: 2999n,
          }}
          libraryUrl={`${origin}/library`}
          withdrawal={null}
        />
      ),
    },
    {
      name: 'receipt-withdrawal',
      description: 'Receipt: for a buyer in the EU or the UK, who may withdraw.',
      element: (
        <ReceiptEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          order={{ ...sampleOrder(origin), capsuleUrl: null, taxCents: 675n, totalCents: 3374n }}
          libraryUrl={`${origin}/library`}
          withdrawal={sampleWithdrawal(origin)}
        />
      ),
    },
    {
      name: 'refund',
      description: 'Refund: the buyer asked for it. With the game’s picture.',
      element: refundSample(origin, { capsuleUrl: `${origin}/apple-icon.png` }),
    },
    {
      name: 'refund-part',
      description: 'Refund: a part of the payment, which only a founder can give back.',
      element: refundSample(origin, {
        ...{ cause: 'other', refundedCents: 1000n, taxCents: 74n, keepsGame: true },
      }),
    },
    {
      name: 'refund-paid-twice',
      description: 'Refund: the buyer had paid for the game before.',
      element: refundSample(origin, { cause: 'paid_twice', keepsGame: true }),
    },
    {
      name: 'refund-stolen-card',
      description: 'Refund: a card network said that the card was probably stolen.',
      element: refundSample(origin, { cause: 'fraud_warning' }),
    },
    {
      name: 'refund-account-deleted',
      description: 'Refund: the payment came after the buyer had deleted their account.',
      element: refundSample(origin, { cause: 'account_deleted' }),
    },
    {
      name: 'refund-another-way',
      description: 'Refund: a founder paid it some other way, after the bank had sent it back.',
      element: refundSample(origin, { cause: 'other', to: 'another_way' }),
    },
    {
      name: 'refund-failed',
      description: 'Refund: the buyer’s bank sent it back.',
      element: (
        <RefundFailedEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          refund={sampleRefund(origin, { keepsGame: true })}
          libraryUrl={`${origin}/library`}
        />
      ),
    },
    {
      name: 'refund-declined',
      description: 'A refund request that a founder declined, with the reason.',
      element: (
        <RefundDeclinedEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          refund={{
            id: sampleOrder(origin).id,
            game: sampleOrder(origin).game,
            capsuleUrl: null,
            askedAt: new Date('2027-04-20T20:05:00Z'),
            why: 'The game’s own records show 31 hours of play since March, on two computers and without a crash. Version 1.0.3 fixes the save problem that you wrote about.',
          }}
          libraryUrl={`${origin}/library`}
          rightsUrl={`${origin}/terms/buyer#s23`}
        />
      ),
    },
    {
      name: 'founder-digest',
      description: 'The founders’ weekly digest of the queue.',
      element: (
        <FounderDigestEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          queueUrl={`${origin}/console/queue`}
          digest={{
            open: 6,
            kinds: [
              { label: 'Reply', count: 3 },
              { label: 'Refund review', count: 2 },
              { label: 'Unmatched item', count: 1 },
            ],
            next: [
              {
                label: 'Refund review',
                decision: 'Approve refund',
                count: 2,
                at: new Date('2027-03-04T09:00:00Z'),
              },
            ],
            decided: [{ label: 'Refund review', done: 'Refund approved', count: 3 }],
          }}
        />
      ),
    },
    {
      name: 'founder-digest-clear',
      description: 'The founders’ weekly digest when nothing waits.',
      element: (
        <FounderDigestEmail
          company={SAMPLE_COMPANY}
          origin={origin}
          queueUrl={`${origin}/console/queue`}
          digest={{ open: 0, kinds: [], next: [], decided: [] }}
        />
      ),
    },
  ];
}
