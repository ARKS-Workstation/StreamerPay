import { describe, expect, it } from 'vitest';

import {
  caseLook,
  caseStep,
  closesOn,
  fixBy,
  fixOver,
  reviewDue,
  type AccountCase,
  type ReviewWait,
  type SuspensionReason,
} from './account-cases';
import type { NoticeDelivery } from './notices';

/** Wednesday, 3 March 2027, 09:00 UTC. */
const START = new Date('2027-03-03T09:00:00Z');
const day = (days: number, hours = 0) =>
  new Date(START.getTime() + (days * 24 + hours) * 60 * 60 * 1000);

const sent = (at: Date): NoticeDelivery => ({
  createdAt: at,
  emailedAt: at,
  undelivered: false,
  shownAt: null,
});

const caseOf = (over: Partial<AccountCase> = {}): AccountCase => ({
  openedAt: START,
  warning: null,
  suspension: null,
  closing: null,
  lookedAt: START,
  ended: null,
  ...over,
});
const suspension = (
  over: Partial<NonNullable<AccountCase['suspension']>> = {},
): NonNullable<AccountCase['suspension']> => ({
  at: START,
  reason: 'fraud',
  facts: 'Twelve orders from one card.',
  withheld: false,
  waits: null,
  reviewedAt: null,
  finding: null,
  ...over,
});
const warned = caseOf({ warning: { problem: 'No disclosure.', delivery: sent(START) } });

describe('the 14 days of a warning (Creator Terms 27.5, 34.8)', () => {
  it('end with the day that the notice names, wherever they live', () => {
    const { delivery } = warned.warning ?? { delivery: sent(START) };
    expect(fixBy(delivery, day(1))).toEqual(day(14));
    expect(fixOver(delivery, day(1))).toEqual(day(15));
    expect(caseStep(warned, day(14, 23))).toEqual({ step: 'fix', until: day(14) });
    expect(caseStep(warned, day(15))).toEqual({ step: 'fix_over', since: day(15) });
  });

  it('begin only once the notice has reached them', () => {
    const waiting: NoticeDelivery = { ...sent(START), emailedAt: null };
    expect(fixBy(waiting, day(100))).toBeNull();
    // It bounced: from the day their dashboard showed it, or 30 days after it.
    const bounced: NoticeDelivery = { ...sent(START), undelivered: true };
    expect(fixBy(bounced, day(20))).toBeNull();
    expect(fixBy({ ...bounced, shownAt: day(5) }, day(20))).toEqual(day(19));
    expect(fixOver(bounced, day(50))).toEqual(day(45));
    const unread = caseOf({ warning: { problem: 'x', delivery: bounced } });
    expect(caseStep(unread, day(20))).toEqual({ step: 'fix', until: null });
  });
});

describe('the times of a review (27.12)', () => {
  it.each<[string, Parameters<typeof suspension>[0], Date | null]>([
    ['30 days from the suspension', {}, day(30)],
    [
      '30 more from the day we told them what we wait for',
      { waits: { for: 'bank', toldAt: day(25) } },
      day(55),
    ],
    ['180 days in any case', { waits: { for: 'streamer', toldAt: day(170) } }, day(180)],
    [
      'longer while an authority forbids it',
      { waits: { for: 'authority', toldAt: day(170) } },
      day(200),
    ],
    [
      'longer while a dispute is open',
      { waits: { for: 'card_processor', toldAt: day(179) } },
      day(209),
    ],
    ['none once it is over', { reviewedAt: day(12) }, null],
    ['none for somebody too young, who has rules of their own', { reason: 'age' }, null],
  ])('are %s', (_what, over, due) => {
    expect(reviewDue(suspension(over))).toEqual(due);
  });
});

describe('an announced closing (30.10)', () => {
  it('may happen 30 days after its notice reached them, and not before', () => {
    const closing = { reason: 'bank' as const, delivery: sent(START) };
    expect(closesOn(closing.delivery, START)).toEqual(day(30));
    expect(caseStep(caseOf({ closing }), day(29, 23))).toEqual({ step: 'closing', on: day(30) });
    expect(caseStep(caseOf({ closing }), day(30))).toEqual({
      step: 'closing_due',
      since: day(30),
    });
    const waiting = { ...closing, delivery: { ...closing.delivery, emailedAt: null } };
    expect(caseStep(caseOf({ closing: waiting }), day(90))).toEqual({ step: 'closing', on: null });
  });

  it('comes before what else is open in the case, and nothing comes after its end', () => {
    const both = caseOf({
      suspension: suspension({ reason: 'not_fixed', reviewedAt: day(5) }),
      closing: { reason: 'not_fixed', delivery: sent(day(5)) },
    });
    expect(caseStep(both, day(6))).toEqual({ step: 'closing', on: day(35) });
    const ended = { ...both, ended: { at: day(8), outcome: 'lifted' as const } };
    expect(caseStep(ended, day(90))).toEqual({ step: 'ended', at: day(8), outcome: 'lifted' });
  });
});

describe('what a case asks of the founders (27.3)', () => {
  /** The Mondays after `START`, at 05:37, when the job runs. */
  const mondays = [day(5, -3.4), day(12, -3.4)] as const;

  it('nothing while they have time to fix it, and a look as soon as that is over', () => {
    expect(caseLook(warned, mondays[1])).toBeNull();
    expect(caseLook(warned, day(15))).toBe('look');
    // Looked at on that day: again the next week.
    const looked = { ...warned, lookedAt: day(15, 2) };
    expect(caseLook(looked, day(16))).toBeNull();
    expect(caseLook(looked, day(18, 14))).toBeNull();
    expect(caseLook(looked, day(18, 21))).toBe('look');
  });

  it('a look every week while an account is suspended, reviewed or not', () => {
    for (const reviewedAt of [null, day(2)]) {
      const one = caseOf({ suspension: suspension({ reviewedAt }), lookedAt: day(2) });
      expect(caseLook(one, day(3))).toBeNull();
      expect(caseLook(one, mondays[0])).toBe('look');
      expect(caseLook({ ...one, lookedAt: mondays[0] }, day(9))).toBeNull();
      expect(caseLook({ ...one, lookedAt: mondays[0] }, mondays[1])).toBe('look');
    }
  });

  it('says so a week before a review has to be over, a day before, and on the day', () => {
    const one = caseOf({ suspension: suspension(), lookedAt: day(22) });
    expect(caseLook(one, day(22, 23))).toBeNull();
    expect(caseLook(one, day(23))).toBe('deadline');
    expect(caseLook({ ...one, lookedAt: day(23, 1) }, day(24))).toBeNull();
    expect(caseLook({ ...one, lookedAt: day(28) }, day(29))).toBe('deadline');
    expect(caseLook({ ...one, lookedAt: day(29, 1) }, day(30))).toBe('deadline');
    // We wrote to them what we wait for: 30 more days.
    const told = { for: 'bank', toldAt: day(29) } satisfies { for: ReviewWait; toldAt: Date };
    const waits = caseOf({ suspension: suspension({ waits: told }), lookedAt: day(29) });
    expect(caseLook(waits, day(30))).toBeNull();
    expect(caseLook(waits, day(52))).toBe('deadline');
  });

  it('a look on the day of a closing, and each week before it while they can still fix it', () => {
    const closes = (reason: 'bank' | 'not_fixed') =>
      caseOf({
        suspension:
          reason === 'not_fixed' ? suspension({ reason, reviewedAt: START }) : suspension(),
        closing: { reason, delivery: sent(START) },
      });
    expect(caseLook(closes('bank'), mondays[1])).toBeNull();
    expect(caseLook(closes('not_fixed'), mondays[1])).toBe('look');
    for (const reason of ['bank', 'not_fixed'] as const) {
      const one = { ...closes(reason), lookedAt: day(29) };
      expect(caseLook(one, day(29, 12))).toBeNull();
      expect(caseLook(one, day(30))).toBe('look');
    }
  });

  it('nothing for somebody too young, and nothing once it has ended', () => {
    const young: SuspensionReason = 'age';
    expect(caseLook(caseOf({ suspension: suspension({ reason: young }) }), day(400))).toBeNull();
    const ended = { at: day(3), outcome: 'fixed' as const };
    expect(caseLook({ ...warned, ended }, day(400))).toBeNull();
  });
});
