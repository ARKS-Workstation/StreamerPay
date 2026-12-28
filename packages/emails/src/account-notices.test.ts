import { NOTICE_DAYS, ourHosts } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  addedSignInNotice,
  closedNotice,
  disputeHoldEndedNotice,
  flagsClearedNotice,
  limitedTierNotice,
  closingOffNotice,
  reinstatedNotice,
  reviewEndNotice,
  reviewWaitNotice,
  secondAccountNotices,
  signInNotice,
  warningSettledNotice,
  type Closed,
  type ReinstateReason,
  type ReviewWaitNews,
} from './account-notices';
import { checkDraft } from './draft-check';
import type { Notice, SuspensionReason } from './notices';

const origin = 'https://streamerpay.example';
const march = (day: number) => new Date(Date.UTC(2027, 2, day, 9));
const april = (day: number) => new Date(Date.UTC(2027, 3, day, 9));

const SUSPENSIONS: SuspensionReason[] = ['not_fixed', 'fraud', 'law', 'age'];
const WAITS: ReviewWaitNews['waitsFor'][] = ['streamer', 'bank', 'card_processor', 'authority'];
const REINSTATED: ReinstateReason[] = ['fixed', 'nothing_wrong', 'law_over', 'old_enough'];
const CLOSED: Closed['reason'][] = [
  ...(['program_ends', 'law', 'bank', 'card_processor', 'not_fixed'] as const),
  ...(['serious_case', 'asked'] as const),
];
const waits = (waitsFor: ReviewWaitNews['waitsFor']) =>
  reviewWaitNotice({
    ...{
      waitsFor,
      details: 'the invoice for the art.',
      since: march(3),
      nextBy: april(20),
      origin,
    },
  });
const second = secondAccountNotices({ stays: 'maya', closes: 'maya2' });

const BOTH = [true, false];
/** Good news, or something that they asked for: nothing to object to. */
const settled: Notice<string>[] = [
  ...(['fixed', 'dropped'] as const).map(warningSettledNotice),
  ...REINSTATED.flatMap((why) =>
    BOTH.flatMap((closed) => BOTH.map((held) => reinstatedNotice({ why, closed, held }))),
  ),
  ...BOTH.flatMap((suspended) => BOTH.map((toFix) => closingOffNotice({ suspended, toFix }))),
];
const asked: Notice<string>[] = [
  ...BOTH.map((suspended) => closedNotice({ reason: 'asked', suspended, on: march(3), origin })),
  signInNotice({ address: true, forgotten: true }),
  signInNotice({ address: true, forgotten: false }),
  signInNotice({ address: false, forgotten: true }),
  ...[second.stays, second.closes],
];
/** Somebody got in, which is nobody's decision. */
const gotIn = BOTH.flatMap((hadAnother) =>
  (['twitch', 'google'] as const).flatMap((provider) =>
    ([[], ['twitch'], ['google', 'twitch', 'google']] as const).map((others) =>
      addedSignInNotice({ provider, hadAnother, others }),
    ),
  ),
);
/** Decisions, which say how to object (28). */
const decided: Notice<string>[] = [
  ...WAITS.map(waits),
  ...SUSPENSIONS.flatMap((reason) =>
    BOTH.flatMap((closed) =>
      BOTH.map((held) => reviewEndNotice({ reason, facts: null, closed, held, origin })),
    ),
  ),
  ...CLOSED.filter((reason) => reason !== 'asked').map((reason) =>
    closedNotice({ reason, on: march(3), origin }),
  ),
];

describe('a Twitch or Google account that got into somebody’s account by its address (13)', () => {
  it('is named, with what to do if it was not them', () => {
    const { kind, subject, body } = addedSignInNotice({
      ...{ provider: 'google', hadAnother: false, others: [] },
    });
    expect([kind, subject]).toEqual(['sign_in', 'A Google account signed in to yours']);
    expect(body).toContain('It can sign in from now on.');
    expect(body).toContain('If it wasn’t, reply to our email right away.');
    expect(body).toContain('change the password of your mailbox too');
    expect(body).not.toContain('another StreamerPay account');
    expect(body).not.toContain('also opens');
  });

  it('names the others that open it, since one of those can be the stranger', () => {
    const said = (others: ('twitch' | 'google')[]) =>
      addedSignInNotice({ provider: 'twitch', hadAnother: false, others }).body;
    const one = said(['google']);
    expect(one).toContain('Your account also opens with a Google account.');
    expect(one).toContain('If both are yours, there’s nothing to do. If one isn’t, reply');
    expect(one).toContain('change the password of your mailbox too');
    const three = said(['google', 'twitch', 'google']);
    expect(three).toContain('also opens with a Twitch account and 2 Google accounts.');
    expect(three).toContain('If all of these are yours, there’s nothing to do.');
  });

  it('says how to have back the account that it had itself', () => {
    const { body } = addedSignInNotice({ provider: 'twitch', hadAnother: true, others: [] });
    expect(body).toMatch(/It had another StreamerPay account, which was closed\./);
    expect(body).toContain('close this one in Settings and sign in with Twitch again');
    expect(body).not.toContain('It can sign in from now on');
  });
});

describe('notices about how a case goes on (Creator Terms 27.12 to 30.10)', () => {
  it('a warning that is settled: nothing changes, and a repeat is not asked about again (27.6)', () => {
    const fixed = warningSettledNotice('fixed').body;
    expect(fixed).toContain('Nothing changes for your code, your sales or your payouts.');
    expect(fixed).toContain('we may suspend your account without asking you first');
    const dropped = warningSettledNotice('dropped');
    expect(dropped.subject).toBe('You don’t have to change anything');
    expect(dropped.body).not.toContain('suspend');
  });

  it('a review that takes longer: whom we wait for, and until when (27.12 (b))', () => {
    const you = waits('streamer');
    expect(you.body).toContain('We suspended your creator account on Mar 3, 2027');
    expect(you.body).toContain('We’re waiting for you.');
    expect(you.body).toContain('What we need from you: the invoice for the art.');
    expect(you.body).toContain('By Apr 20, 2027 we finish it or write to you again.');
    expect(waits('bank').body).not.toContain('need from you');
    const named = WAITS.map((one) => waits(one).body.split('\n\n')[0]);
    expect(new Set(named).size).toBe(WAITS.length);
  });

  it('a review that is finished: the reasons, what goes on and what we keep back (27.10, 27.13)', () => {
    const end = (reason: SuspensionReason, more = {}) =>
      reviewEndNotice({
        reason,
        facts: 'Seven orders were yours.',
        ...{ closed: false, held: false, origin },
        ...more,
      });
    for (const reason of ['not_fixed', 'fraud', 'law'] as const) {
      const { subject, body } = end(reason);
      expect(subject).toBe('Our review is finished');
      expect(body).toContain('your payouts go on');
      expect(body).toContain('Seven orders were yours.');
      expect(body).toContain(
        'only commission on sales that were refunded, lost in a dispute, your own purchases or part of a fraud',
      );
      expect(body).toContain('Your account stays suspended');
      expect(body).toMatch(/may close your account/);
      expect(end(reason, { facts: null }).body).toContain('There are details we can’t tell you');
      const closed = end(reason, { closed: true }).body;
      expect(closed).toContain('Your account is closed. We send what’s left in one last payout');
      expect(closed).not.toMatch(/stays suspended|may close/);
    }
    expect(end('not_fixed').body).toContain(`at least ${NOTICE_DAYS.closing} days before`);
    // Too young: no review, and no reason to keep anything (3.7).
    const young = end('age', { facts: null });
    expect(young.subject).toBe('Your parent or guardian agreed');
    expect(young.body).toContain('agreed in writing that we pay you, and your payouts go on.');
    expect(young.body).not.toMatch(/keep back|details we can’t/);
  });

  it('never says that payouts go on while another hold keeps them back', () => {
    const still = [
      ...SUSPENSIONS.map((reason) =>
        reviewEndNotice({ reason, facts: null, closed: false, held: true, origin }),
      ),
      ...BOTH.map((closed) => reinstatedNotice({ why: 'fixed', closed, held: true })),
    ];
    for (const { subject, body } of still) {
      expect(body).toContain('Your payouts are still on hold for another reason');
      expect(`${subject} ${body}`).not.toMatch(/payouts go on/i);
    }
    // Nothing changes: that is true whatever else is going on.
    for (const { body } of [warningSettledNotice('fixed'), warningSettledNotice('dropped')]) {
      expect(body).not.toMatch(/go on|works/);
    }
  });

  it('the end of a suspension: what works again, and why (27.14)', () => {
    const open = REINSTATED.map((why) => reinstatedNotice({ why, closed: false, held: false }));
    expect(new Set(open.map(({ body }) => body)).size).toBe(REINSTATED.length);
    for (const { subject, body } of open) {
      expect(subject).toBe('Your account works again');
      expect(body).toContain('Your code is accepted at checkout again, and your payouts go on.');
    }
    const closed = reinstatedNotice({ why: 'nothing_wrong', closed: true, held: false });
    expect(closed.body).toContain('one last payout');
    expect(closed.body).not.toMatch(/code|suspended/);
  });

  it('a closing that is called off, and what stands beside it', () => {
    const off = (suspended: boolean, toFix: boolean) => closingOffNotice({ suspended, toFix }).body;
    expect(off(false, false)).toContain('Nothing changes for your code');
    expect(off(true, true)).toContain('Once the problem is fixed, your code works again.');
    expect(off(true, false)).toMatch(
      /It’s still suspended, so your code isn’t accepted at checkout\.$/,
    );
  });

  it('a closing: which reason it is, what stops, the last payout, and how to come back (30)', () => {
    const first = CLOSED.map(
      (reason) => closedNotice({ reason, on: march(3), origin }).body.split('\n\n')[0],
    );
    expect(new Set(first).size).toBe(CLOSED.length);
    const serious = closedNotice({
      ...{ reason: 'serious_case', facts: 'Twelve orders were paid with stolen cards.' },
      ...{ on: march(3), origin },
    });
    expect(serious.body).toMatch(/^We closed your creator account on Mar 3, 2027\. Our review/);
    expect(serious.body).toContain('Twelve orders were paid with stolen cards.');
    expect(serious.body).toContain('Money from honest sales is still yours.');
    expect(serious.body).toContain('If you want to come back, write to us.');
    const theirs = closedNotice({ reason: 'asked', on: march(3), origin });
    expect(theirs.body).toMatch(/^You asked us to close your creator account/);
    expect(theirs.body).toContain('sign in with the same Twitch or Google account');
    expect(theirs.body).not.toContain('suspended');
    const held = closedNotice({ reason: 'asked', suspended: true, on: march(3), origin });
    expect(held.body).toContain('Your account is still suspended then.');
    for (const reason of CLOSED) {
      const { body } = closedNotice({ reason, on: march(3), origin });
      expect(body).toMatch(/one last payout, with no minimum/);
      expect(body).toContain('New orders earn no commission any more');
    }
  });

  it('how they sign in: never the new address, and what to do if it was not them (4.8, 4.10)', () => {
    const both = signInNotice({ address: true, forgotten: true }).body;
    expect(both).toContain('the email address you gave us');
    expect(both).toContain('doesn’t open it any more');
    expect(signInNotice({ address: true, forgotten: false }).body).not.toContain('any more');
    expect(signInNotice({ address: false, forgotten: true }).body).not.toContain('you gave us');
    expect(second.stays.body).toContain('We closed the one with the page @maya2');
    expect(second.closes.body).toContain('you go on with @maya.');
    for (const { body } of asked) {
      expect(body).toContain('If you didn’t ask for this, reply to our email right away.');
    }
  });

  it('every decision says how to object, and good news does not', () => {
    for (const { body } of decided) {
      expect(body).toContain(`write to us at ${origin}/contact`);
      expect(body).toContain(`within ${NOTICE_DAYS.objection} days`);
    }
    for (const { body } of [...settled, ...asked, ...gotIn]) {
      expect(body).not.toContain('/contact');
    }
  });

  it('are plain sentences: nothing left unfilled, no link but ours, no shouting', () => {
    for (const { subject, body } of [...settled, ...asked, ...gotIn, ...decided]) {
      const text = `${subject}\n${body}`;
      expect(text).not.toMatch(/undefined|null|NaN|Invalid|\{\{|!|\n{3}|\s\s$/);
      expect(subject.length, subject).toBeLessThanOrEqual(80);
      const problems = checkDraft(body, { ourHosts: ourHosts({ PUBLIC_ORIGIN: origin }) });
      expect(problems.filter(({ kind }) => kind === 'link')).toEqual([]);
    }
  });
});

describe('notices about a hold that is over, and about the tier', () => {
  it('payouts go on, and why; or something else still keeps them back (27.2, 27.4)', () => {
    const rate = disputeHoldEndedNotice({ by: 'rate', still: false });
    expect(rate.subject).toBe('Your payouts go on');
    expect(rate.body).toContain('is back at 1% or below, so your payouts are no longer on hold.');
    const review = disputeHoldEndedNotice({ by: 'review', still: true });
    expect(review.subject).toBe('One hold on your payouts is over');
    expect(review.body).toContain(
      'found nothing wrong on your side. Your payouts are still on hold',
    );
    expect(review.body).not.toContain('next payout');
  });

  it('the limited tier: what they lose, what stays, and how to object (5.2 to 5.4, 28)', () => {
    const { subject, body } = limitedTierNotice({ origin });
    expect(subject).toBe('Your account moves to the limited tier');
    expect(body).toContain('no playtest builds');
    expect(body).toContain('Your code, your commission and your payouts stay as they are.');
    expect(body).toContain(`write to us at ${origin}/contact`);
    const cleared = flagsClearedNotice();
    expect(cleared.body).toContain('We looked again, and we were wrong.');
    expect(cleared.body).not.toContain('/contact');
  });
});
