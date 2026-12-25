import { describe, expect, it } from 'vitest';

import { earliestTermsStart, noticeStart, TERMS_RULES, type NoticeDelivery } from './notices';

const at = (day: number) => new Date(Date.UTC(2027, 0, day, 12));

describe('when a period that begins with a notice begins (Creator Terms 34.8)', () => {
  const notice = (over: Partial<NoticeDelivery> = {}): NoticeDelivery => ({
    createdAt: at(1),
    emailedAt: at(2),
    undelivered: false,
    shownAt: null,
    ...over,
  });

  it('is the day we emailed it, whenever they open their dashboard', () => {
    expect(noticeStart(notice(), at(3))).toEqual(at(2));
    expect(noticeStart(notice({ shownAt: at(1) }), at(3))).toEqual(at(2));
    expect(noticeStart(notice({ shownAt: at(9) }), at(10))).toEqual(at(2));
  });

  it('has not come while the email waits to go', () => {
    expect(noticeStart(notice({ emailedAt: null }), at(1))).toBeNull();
    expect(noticeStart(notice({ emailedAt: null, shownAt: at(1) }), at(2))).toBeNull();
  });

  it('is the day their dashboard showed it, when we know the email did not reach them', () => {
    const lost = notice({ undelivered: true });
    expect(noticeStart(lost, at(20))).toBeNull();
    expect(noticeStart({ ...lost, shownAt: at(9) }, at(20))).toEqual(at(9));
  });

  it('is 30 days after the email, when it did not reach them and they opened nothing by then', () => {
    const lost = notice({ undelivered: true });
    // January 2, and 30 days later.
    const end = at(32);
    expect(noticeStart(lost, new Date(end.getTime() - 1))).toBeNull();
    expect(noticeStart(lost, end)).toEqual(end);
    expect(noticeStart({ ...lost, shownAt: at(40) }, at(41))).toEqual(end);
    // Never sent at all, since the address was blocked before: from when it was written.
    expect(noticeStart({ ...lost, emailedAt: null }, at(31))).toEqual(at(31));
  });
});

describe('how soon new Creator Terms can start (29.2, 29.3, 29.5)', () => {
  it('is after the whole notice that each rule promises, whatever the hour', () => {
    for (const hour of ['00:00:00', '23:59:59']) {
      const now = new Date(`2027-01-10T${hour}Z`);
      const first = Object.fromEntries(
        TERMS_RULES.map((rule) => [rule, earliestTermsStart(rule, now)]),
      );
      expect(first).toEqual({
        // February 9 and April 10 are the 30th and the 90th day after it.
        usual: '2027-02-11',
        lower_rate: '2027-04-12',
        better_for_you: '2027-01-10',
        law: '2027-01-10',
      });
    }
  });
});
