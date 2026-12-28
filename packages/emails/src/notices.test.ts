import { DISPUTE_HOLD, NOTICE_DAYS, ourHosts } from '@sp/config';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

import { checkDraft } from './draft-check';
import {
  closingNotice,
  holdNotice,
  payoutArrivedNotice,
  payoutFailedNotice,
  referralQuestion,
  suspensionNotice,
  policyNotice,
  termsNotice,
  transferNotice,
  warningNotice,
  type AnnouncedClosing,
  type HoldReason,
  type Notice,
  type SuspensionReason,
} from './notices';
import { renderEmail } from './render';
import { NoticeEmail } from './templates/notice';

const origin = 'https://streamerpay.example';
const OURS = ourHosts({ PUBLIC_ORIGIN: origin });
const march = (day: number) => new Date(Date.UTC(2027, 2, day, 9));

const HOLD_REASONS: HoldReason[] = [
  'disputes',
  'terms_check',
  'bank_change',
  'details_check',
  'sanctions_match',
  'tax_information',
  'referral',
];
const SUSPENSIONS: SuspensionReason[] = ['not_fixed', 'fraud', 'law', 'age'];
const CLOSINGS: AnnouncedClosing[] = ['program_ends', 'law', 'bank', 'card_processor', 'not_fixed'];

/** One of every notice we can send. */
const everyNotice: Notice<string>[] = [
  ...(['better_for_you', 'law', null] as const).map((sooner) =>
    termsNotice({ startsOn: march(31), whatIsNew: 'new words.', why: 'a reason.', sooner, origin }),
  ),
  ...HOLD_REASONS.map((reason) => holdNotice({ reason, since: march(3), origin })),
  holdNotice({ reason: 'bank_change', since: march(3), first: true, origin }),
  holdNotice({ reason: 'details_check', since: march(3), unreached: true, origin }),
  warningNotice({ problem: 'No disclosure in your last video.', now: march(3), origin }),
  ...SUSPENSIONS.map((reason) =>
    suspensionNotice({ reason, facts: null, since: march(3), origin }),
  ),
  ...CLOSINGS.map((reason) => closingNotice({ reason, closesOn: march(31), origin })),
  ...(['returned', 'not_sent'] as const).flatMap((failure) =>
    (['needed', 'newer', 'blocked', null] as const).flatMap((details) =>
      (['all', 'some', null] as const).flatMap((held) =>
        [true, false].flatMap((closed) =>
          [true, false].map((less) =>
            payoutFailedNotice({
              ...{ period: '2027-02-01', failure, details, held, closed, less },
              ...{ next: march(1), origin, reason: 'The account is closed.' },
            }),
          ),
        ),
      ),
    ),
  ),
  ...[true, false].map((detailsWork) =>
    payoutArrivedNotice({ period: '2027-02-01', reference: 'SP-0031', detailsWork, origin }),
  ),
  referralQuestion({ common: ['card'], since: march(3), until: march(17), origin }),
];

describe('notices about our terms and somebody’s account (Creator Terms 26 to 30)', () => {
  it('new terms: the day, what is new and why, what they can do, and what does not change', () => {
    const { kind, subject, body } = termsNotice({
      startsOn: march(31),
      whatIsNew: 'the horror share changes.\nThe rest stays.',
      why: 'our costs went up by 4%.',
      sooner: null,
      origin,
    });
    expect(kind).toBe('terms');
    expect(subject).toBe('Our Creator Terms change on Mar 31, 2027');
    expect(body).toContain('What’s new: the horror share changes.\nThe rest stays.');
    expect(body).toContain('Why: our costs went up by 4%.');
    expect(body).toContain(`${origin}/terms/creator`);
    expect(body).toMatch(/When you next sign in, we ask you to accept it/);
    expect(body).toMatch(/your code keeps working, and the new version applies to orders/);
    expect(body).toMatch(/earned by then stays as it is/);
    expect(body).toMatch(/close your account before Mar 31, 2027/);
    expect(body).not.toMatch(/this soon/);
    for (const [sooner, says] of [
      ['better_for_you', 'only makes things better for you'],
      ['law', 'the law requires it'],
    ] as const) {
      const early = termsNotice({ startsOn: march(9), whatIsNew: 'x', why: 'y', sooner, origin });
      expect(early.body).toContain(`It starts this soon because`);
      expect(early.body).toContain(says);
    }
  });

  it('a new Privacy Policy: the day, what is new and why, and what they can do (policy 25.2)', () => {
    const { kind, subject, body } = policyNotice({
      ...{ startsOn: march(31), whatIsNew: 'a new company sends our email.', why: 'it is nearer.' },
      origin,
    });
    expect([kind, subject]).toEqual(['terms', 'Our Privacy Policy changes on Mar 31, 2027']);
    expect(body).toContain('What’s new: a new company sends our email.\n\nWhy: it is nearer.');
    expect(body).toContain(`the new version at ${origin}/privacy`);
    expect(body).toContain('you can delete your account before Mar 31, 2027');
    // Players read it too: nothing about codes or a dashboard.
    expect(body).not.toMatch(/\bcode\b|dashboard|commission/i);
  });

  it('a game that moves: to whom, from when, and that their rights stay (Buyer Terms 24.4)', () => {
    const move = (words: string) =>
      transferNotice({
        ...{ game: 'Hollow Hour', company: 'Night Shift Games AB', startsOn: march(31) },
        ...{ words, origin },
      });
    const { subject, body } = move('');
    expect(subject).toBe('Hollow Hour moves to another company on Mar 31, 2027');
    expect(body).toContain('Night Shift Games AB takes over Hollow Hour from us on Mar 31, 2027');
    expect(body).toContain('Your game, its licence and your rights stay the same');
    expect(body).toContain('We stay responsible for anything that went wrong before that day.');
    expect(body).not.toMatch(/\n{3}/);
    expect(move('Updates come from their site.').body).toContain(
      '\n\nUpdates come from their site.\n\n',
    );
  });

  it('a hold: what waits since when and why, what we need, when it ends, and that it is no penalty', () => {
    const disputes = holdNotice({ reason: 'disputes', since: march(3), origin });
    expect(disputes.subject).toBe('Your payouts are on hold');
    expect(disputes.body).toMatch(
      new RegExp(
        `^Your payouts have been on hold since Mar 3, 2027\\. More than ${DISPUTE_HOLD.percent}% of your sales in the last ${DISPUTE_HOLD.days} days were disputed, and at least ${DISPUTE_HOLD.atLeast} of them\\.`,
      ),
    );
    expect(disputes.body).toMatch(/or when our review finds nothing wrong, whichever comes first/);
    expect(disputes.body).toContain(`within ${NOTICE_DAYS.review} days`);
    expect(disputes.body).not.toContain('What we need from you');

    const tax = holdNotice({
      reason: 'tax_information',
      since: march(3),
      ask: 'your tax number, in Settings.',
      origin,
    });
    expect(tax.body).toContain('What we need from you: your tax number, in Settings.');

    // The next payout only, for the days the terms name, counted from the change.
    const bank = holdNotice({ reason: 'bank_change', since: march(28), origin });
    expect(bank.subject).toBe('Your next payout is on hold');
    expect(bank.body).toContain('Your next payout has been on hold since Mar 28, 2027.');
    expect(bank.body).toContain('after 7 days, on Apr 4, 2027');
    expect(bank.body).toContain('Your bank details changed');
    expect(bank.body).not.toContain('on its way already');
    // Their first details, after a new sign-in, and a payout that still goes to the old account.
    const about = { reason: 'bank_change', since: march(28), origin } as const;
    const first = holdNotice({ ...about, first: true }).body;
    expect(first).toContain('your first bank details after something else changed on your account');
    expect(first).toContain('If you didn’t give them, reply to our email right away.');
    expect(first).not.toMatch(/bank details changed|didn’t change/);
    const leaving = holdNotice({ ...about, underWay: true }).body;
    expect(leaving).toContain('Another payout was on its way already when you changed them.');
    expect(leaving).toContain('If that account isn’t yours, reply to our email right away.');
    // What is stored of a notice never has any of the account in it.
    expect(first + leaving).not.toMatch(/••••/);

    // Nothing is said to have changed when only our email did not arrive, and there is a way out.
    const doubt = { reason: 'details_check', since: march(3), origin } as const;
    const unreached = holdNotice({ ...doubt, unreached: true }).body;
    expect(unreached).toContain('Our email to confirm your bank details didn’t reach you');
    expect(unreached).toContain(
      `give us another email address in Settings, then tell us at ${origin}/contact`,
    );
    expect(unreached).not.toMatch(/changed/);
    expect(holdNotice(doubt).body).not.toContain('What we need from you');

    // Only the shares: their own commission is no part of the check (36.23).
    const referral = holdNotice({ reason: 'referral', since: march(3), origin });
    expect(referral.subject).toBe('Your referral shares are on hold');
    expect(referral.body).toContain('Your own commission isn’t part of it');

    for (const reason of HOLD_REASONS) {
      const { body } = holdNotice({ reason, since: march(3), origin });
      expect(body, reason).toMatch(/The hold ends /);
      expect(body, reason).toContain('A hold is not a penalty');
    }
  });

  it('a warning: the problem, 14 days to fix it, and what happens after', () => {
    const { subject, body } = warningNotice({
      problem: 'Your code is on couponsite.example. Please have it taken off.',
      now: march(3),
      origin,
    });
    expect(subject).toBe('Please fix this by Mar 17, 2027');
    expect(body).toContain('Your code is on couponsite.example. Please have it taken off.');
    expect(body).toContain('You have 14 days to fix it, until Mar 17, 2027.');
    expect(body).toContain('nothing changes for your code, your sales or your payouts');
    expect(body).toContain('we may suspend your account');
  });

  it('a suspension: the reason, the facts or that we keep some back, what is held, and the review', () => {
    const told = suspensionNotice({
      reason: 'not_fixed',
      facts: 'The listing was still there on March 18.',
      since: march(19),
      origin,
    });
    expect(told.body).toMatch(/^We suspended your creator account on Mar 19, 2027\. A problem/);
    expect(told.body).toContain('The listing was still there on March 18.');
    expect(told.body).toContain('Once the problem is fixed, your code works again.');
    expect(told.body).not.toContain('details we can’t tell you');

    const kinds = new Set<string>();
    for (const reason of SUSPENSIONS) {
      const { body } = suspensionNotice({ reason, facts: null, since: march(19), origin });
      // Even then, the kind of reason (27.8).
      kinds.add(body.split('\n\n')[0] ?? '');
      expect(body).toContain('There are details we can’t tell you');
      expect(body).toMatch(/your code isn’t accepted at checkout and your payouts are on hold/);
      expect(body).toMatch(/You can still sign in to see your money and your data/);
      if (reason === 'age') continue;
      expect(body).toMatch(/we pay you for your honest sales, whether you come back or not/);
    }
    expect(kinds.size).toBe(SUSPENSIONS.length);

    // Somebody too young has no review to wait for: a parent, or a birthday (3.7).
    const young = suspensionNotice({
      reason: 'age',
      facts: 'You told us.',
      since: march(3),
      origin,
    });
    expect(young.body).toContain('We pay it once a parent or guardian agrees in writing');
    expect(young.body).not.toMatch(/review/);
  });

  it('a closing: the day, which reason it is, what stops, and the last payout', () => {
    const { subject, body } = closingNotice({ reason: 'bank', closesOn: march(31), origin });
    expect(subject).toBe('Your account closes on Mar 31, 2027');
    expect(body).toMatch(/^We’re closing your creator account on Mar 31, 2027\. Our bank /);
    expect(body).toMatch(/new orders earn no commission/);
    expect(body).toMatch(/one last payout, with no minimum/);
    expect(body).toContain('Save your payout details and download your data before that day.');

    const unfixed = closingNotice({ reason: 'not_fixed', closesOn: march(31), origin });
    expect(unfixed.body).toContain('If you fix it before that day, your account stays open.');

    const law = closingNotice({ reason: 'law', facts: 'A new law.', closesOn: march(31), origin });
    expect(law.body).toContain('A new law.');
    expect(law.body).not.toContain('If you fix it');

    const first = CLOSINGS.map(
      (reason) => closingNotice({ reason, closesOn: march(31), origin }).body.split('\n\n')[0],
    );
    expect(new Set(first).size).toBe(CLOSINGS.length);
  });

  it('a payout that did not arrive: why, where the money is, and when it comes (15.9, 17)', () => {
    const failed = {
      ...{ period: '2027-02-01', next: march(1), origin },
      ...{ details: null, held: null, closed: false, less: false },
    } as const;
    const back = payoutFailedNotice({
      ...failed,
      ...{ failure: 'returned', details: 'needed', reason: 'The account is closed.' },
    });
    expect(back).toMatchObject({ kind: 'payout', subject: 'Your February 2027 payout came back' });
    expect(back.body).toContain('What the bank told us: The account is closed.');
    expect(back.body).toContain('The money is in your balance again.');
    expect(back.body).toMatch(/any fee our bank charges for it is ours to pay/);
    expect(back.body).toMatch(/check your payout details in your dashboard settings/);
    expect(back.body).toContain(`wait ${NOTICE_DAYS.bankChange} days`);
    expect(back.body).toContain('the next monthly batch on Mar 1, 2027');

    const stopped = payoutFailedNotice({
      ...failed,
      ...{ failure: 'not_sent', reason: 'Our bank was down that day.' },
    });
    expect(stopped.subject).toBe('Your February 2027 payout wasn’t sent');
    expect(stopped.body).toContain('Here’s why: Our bank was down that day.');
    expect(stopped.body).toContain('There’s nothing you need to do.');
    expect(stopped.body).toContain('which we prepare on Mar 1, 2027');
    expect(stopped.body).not.toMatch(/check your payout details/);
    // Emails and the dashboard are on screen while people stream.
    for (const { subject, body } of [back, stopped]) expect(subject + body).not.toMatch(/[$€£]/);
  });

  it('a payout that did not arrive promises only what is so for whoever reads it', () => {
    const about = (more: Partial<Parameters<typeof payoutFailedNotice>[0]>) =>
      payoutFailedNotice({
        ...{ period: '2027-02-01', failure: 'returned', reason: 'x', next: march(1), origin },
        ...{ details: null, held: null, closed: false, less: false },
        ...more,
      }).body;
    // Saved again, new details would only wait 7 days more.
    const newer = about({ details: 'newer' });
    expect(newer).toContain('saved other payout details since, so there’s nothing you need to do');
    expect(newer).toContain(`wait ${NOTICE_DAYS.bankChange} days`);
    expect(newer).not.toMatch(/check your payout details/);

    // Where the law forbids it, nothing is promised and nothing asked for.
    const blocked = about({ details: 'blocked' });
    expect(blocked).toContain('Your money stays on record in your name until it does.');
    expect(blocked).not.toMatch(/Mar 1, 2027|check your payout details|next payout/);

    // On hold, no day is promised (27.4), whatever else is so.
    for (const details of ['needed', 'newer', null] as const) {
      const held = about({ details, held: 'all' });
      expect(held).toContain('Your payouts are on hold at the moment.');
      expect(held).toContain('after the hold has ended');
      expect(held).not.toContain('Mar 1, 2027');
    }
    expect(about({ held: 'some' })).toMatch(/on Mar 1, 2027\. Some of the sales in it are on hold/);

    // A closed account cannot open its dashboard, and nobody sends bank details by email (16.2).
    const closed = about({ details: 'needed', closed: true });
    expect(closed).not.toContain('dashboard');
    expect(closed).toContain('Reply to this email, without any bank details in it');
    expect(about({ closed: true })).toContain('There’s nothing you need to do.');

    // What was refunded or taken back while it was out is not in their balance again.
    const less = about({ less: true });
    expect(less).toContain('less the sales that were refunded or taken back since. Any fee');
    expect(less).toContain('What’s left goes out with the next monthly batch');
    expect(less).not.toMatch(/You lose nothing|Your payout goes out/);
    expect(about({ less: true, held: 'all' })).toContain('What’s left of this one goes out with');
    expect(about({ less: true, details: 'newer' })).toContain('what’s left goes out with it');
  });

  it('a payout that did arrive, though we had said that it did not: where the money is (13.6, 15.1)', () => {
    const arrived = { period: '2027-02-01', reference: 'SP-0031', origin } as const;
    const { kind, subject, body } = payoutArrivedNotice({ ...arrived, detailsWork: true });
    expect([kind, subject]).toEqual(['payout', 'Your February 2027 payout did arrive']);
    expect(body).toContain('We were wrong: our bank made the transfer');
    expect(body).toContain('ask your bank for the reference SP-0031');
    expect(body).toContain('isn’t in your balance any more');
    expect(body).toContain('you don’t have to save others');
    expect(subject + body).not.toMatch(/[$€£]/);
    // Nobody had asked them for any.
    const plain = payoutArrivedNotice({ ...arrived, detailsWork: false });
    expect(plain.body).not.toContain('payout details');
  });

  it('an inviter: what matches but not with whom, and until when they can explain it (36.24)', () => {
    const common = ['payout name', 'device', 'internet address'];
    const asked = referralQuestion({ common, since: march(3), until: march(17), origin });
    expect(asked.subject).toBe('Your referral shares are on hold');
    expect(asked.body).toContain('What we need from you: an explanation by Mar 17, 2027.');
    expect(asked.body).toContain('have the same payout name, device and internet address.');
    expect(asked.body).toContain('Your own commission isn’t part of it.');
    const one = referralQuestion({ common: ['card'], since: march(3), until: march(17), origin });
    expect(one.body).toContain('have the same card. That can happen');
  });

  it('every decision says how to object, free of charge, and when we answer (28)', () => {
    for (const { kind, body } of everyNotice) {
      const objects = body.includes(`write to us at ${origin}/contact`);
      expect(objects, body).toBe(kind !== 'terms');
      if (!objects) continue;
      expect(body).toContain('it costs nothing');
      expect(body).toContain(`within ${NOTICE_DAYS.objection} days`);
    }
  });

  it('are plain sentences: nothing left unfilled, no link but ours, no shouting', () => {
    for (const { subject, body } of everyNotice) {
      const text = `${subject}\n${body}`;
      expect(text).not.toMatch(/undefined|null|NaN|Invalid|\{\{|!|\n{3}|\s\s$/);
      expect(subject.length, subject).toBeLessThanOrEqual(80);
      const problems = checkDraft(body, { ourHosts: OURS });
      expect(problems.filter(({ kind }) => kind === 'link')).toEqual([]);
    }
  });

  it('go out as they stand on the dashboard, with one button to it and no unsubscribe link', async () => {
    const notice = suspensionNotice({
      reason: 'fraud',
      facts: 'See <b>this</b> & https://couponsite.example/maya',
      since: march(3),
      origin,
    });
    const { html, text } = await renderEmail(
      createElement(NoticeEmail, {
        ...notice,
        company: { legalName: 'StreamerPay Games AB', postalAddress: 'Exempelgatan 1' },
        origin,
        dashboardUrl: `${origin}/dashboard/notices`,
        ourHosts: OURS,
      }),
    );
    for (const paragraph of notice.body.split('\n\n')) {
      expect(text.replace(/\s+/g, ' ')).toContain(paragraph.replace(/\s+/g, ' '));
    }
    expect(html).toContain('&lt;b&gt;this&lt;/b&gt;');
    const links = [...html.matchAll(/<a[^>]*href="([^"]*)"/g)].map((match) => match[1]);
    expect(links).toEqual([`${origin}/contact`, `${origin}/dashboard/notices`]);
    expect(text).toContain('Open your dashboard');
    expect(html).not.toMatch(/unsubscribe\?/);
  });
});
