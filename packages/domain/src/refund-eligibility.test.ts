import { snapshot } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  refundEligibility,
  refundWindowEnds,
  type RefundEligibility,
  type RefundOrder,
} from './refund-eligibility';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PAID = new Date('2027-05-01T18:30:00Z');
/** So long after payment, and `ms` milliseconds more. */
const after = (days: number, ms = 0) => new Date(PAID.getTime() + days * DAY + ms);
/** Three days later, somebody asks for their money back. */
const NOW = after(3);

/** Bought in the US, played for half an hour on one computer that was online an hour ago. */
const ORDER: RefundOrder = {
  paidAt: PAID,
  snapshot: snapshot('horror'),
  country: 'US',
  timeZone: 'America/New_York',
  withdrawalConsentAt: null,
  consentConfirmedAt: null,
  downloadedAt: after(0, 10),
  askedAt: null,
  activated: true,
  played: { before: 30, since: 0 },
  refusedMinutes: 0,
  offlineDevices: [{ installId: 'desktop', lastSeen: after(3, -HOUR) }],
};

const ask = (order: Partial<RefundOrder>, now = NOW) =>
  refundEligibility({ ...ORDER, ...order }, now);
const played = (before: number, since = 0) => ({ played: { before, since } });
/** The answer and its reason in one line. */
const said = ({ answer, reason }: RefundEligibility) => `${answer}: ${reason}`;

describe('a refund for the asking (plan 6.6, P29)', () => {
  it('AT-31 is there at 119 minutes, and not at 120', () => {
    expect(said(ask(played(119)))).toBe('refund: little_played');
    expect(said(ask(played(120)))).toBe('decline: played_too_long');
  });

  it('is for a person to decide when play that did not count may come to the limit', () => {
    const unclear = (refusedMinutes: number, order: Partial<RefundOrder> = {}) =>
      said(ask({ ...played(30), refusedMinutes, ...order }));
    expect(unclear(89)).toBe('refund: little_played');
    expect(unclear(90)).toBe('review: unclear_playtime');
    // What comes before it still does: the law, the limit, the dates, and a device that is silent.
    expect(unclear(600, played(120))).toBe('decline: played_too_long');
    expect(unclear(600, { paidAt: after(-20) })).toBe('decline: too_late');
    expect(unclear(600, { offlineDevices: [{ installId: 'laptop', lastSeen: after(1) }] })).toBe(
      'sync: not_synced',
    );
    expect(unclear(600, { played: null })).toBe('sync: no_playtime');
    expect(unclear(600, { country: 'SE' })).toBe('refund: withdrawal');
  });

  it('AT-31 asks for word from an activated game that sent none, and after 48 hours a person looks', () => {
    const silent = { played: null };
    expect(ask(silent)).toEqual({
      askedAt: NOW,
      answer: 'sync',
      reason: 'no_playtime',
      installIds: [],
      reviewAt: after(5),
    });
    const waiting = { ...silent, askedAt: NOW, offlineDevices: [] };
    expect(said(ask(waiting, after(5, -1)))).toBe('sync: no_playtime');
    expect(ask(waiting, after(5))).toEqual({
      askedAt: NOW,
      answer: 'review',
      reason: 'no_playtime',
    });
    // Opened online once, it has told us something, even if that is no minutes at all.
    expect(said(ask({ ...waiting, ...played(0) }, after(4)))).toBe('refund: little_played');
  });

  it('is there for a game that was never activated', () => {
    const untouched = { activated: false, played: null, offlineDevices: [] };
    expect(said(ask(untouched))).toBe('refund: never_activated');
    expect(said(ask(untouched, after(14, 1)))).toBe('decline: too_late');
  });

  it('ends with the window, to the millisecond', () => {
    const online = { offlineDevices: [] };
    expect(said(ask(online, after(14)))).toBe('refund: little_played');
    expect(said(ask(online, after(14, 1)))).toBe('decline: too_late');
  });

  it('goes by the limits the order was placed under', () => {
    const online = {
      snapshot: { refund_window_days: 7, refund_max_play_minutes: 60 },
      offlineDevices: [],
    };
    expect(said(ask({ ...online, ...played(59) }, after(7)))).toBe('refund: little_played');
    expect(said(ask({ ...online, ...played(60) }, after(7)))).toBe('decline: played_too_long');
    expect(said(ask({ ...online, ...played(59) }, after(7, 1)))).toBe('decline: too_late');
    // An order without its limits is a fault of ours, and is not decided by a guess.
    const broken: Partial<RefundOrder['snapshot']>[] = [
      {},
      { refund_window_days: 14 },
      { refund_max_play_minutes: 120 },
    ];
    for (const terms of broken) {
      const order = { snapshot: terms as RefundOrder['snapshot'] };
      expect(() => ask(order)).toThrow('no refund terms');
    }
  });

  it('waits for each device that can play offline and was not online in the last 24 hours', () => {
    const seen = (desktop: Date, laptop: Date) => ({
      offlineDevices: [
        { installId: 'desktop', lastSeen: desktop },
        { installId: 'laptop', lastSeen: laptop },
      ],
    });
    expect(said(ask(seen(NOW, after(2))))).toBe('refund: little_played');
    expect(ask(seen(NOW, after(2, -1)))).toEqual({
      askedAt: NOW,
      answer: 'sync',
      reason: 'not_synced',
      installIds: ['laptop'],
      reviewAt: after(5),
    });
    // The laptop is broken, or sold, and never comes back.
    const waiting = { ...seen(after(5), after(1)), askedAt: NOW };
    expect(said(ask(waiting, after(5, -1)))).toBe('sync: not_synced');
    expect(said(ask(waiting, after(5)))).toBe('review: not_synced');
    // Whatever the laptop has to say, it can only be more.
    expect(said(ask({ ...seen(NOW, after(1)), ...played(120) }))).toBe('decline: played_too_long');
  });
});

describe('a request that waits for its buyer (Refund Policy 3.4, 4.7)', () => {
  const online = (at: Date) => ({ offlineDevices: [{ installId: 'desktop', lastSeen: at }] });

  it('counts from the day they first asked, for a week', () => {
    const askedAt = after(13);
    const [late, tooLate] = [after(20, -1), after(20)];
    expect(ask({ askedAt, ...online(late) }, late)).toEqual({
      askedAt,
      answer: 'refund',
      reason: 'little_played',
    });
    expect(ask({ askedAt, ...online(tooLate) }, tooLate)).toEqual({
      askedAt: tooLate,
      answer: 'decline',
      reason: 'too_late',
    });
    // Asked early, it ends just the same, and the next one is in time.
    expect(ask({ askedAt: after(1), ...online(after(8)) }, after(8))).toMatchObject({
      askedAt: after(8),
      answer: 'refund',
    });
  });

  it('does not count what they play meanwhile, up to 2 hours', () => {
    const askedAt = NOW;
    const now = after(3, 5 * HOUR);
    expect(said(ask({ askedAt, ...played(119, 120) }, now))).toBe('refund: little_played');
    expect(ask({ askedAt, ...played(119, 121) }, now)).toEqual({
      askedAt: now,
      answer: 'decline',
      reason: 'played_too_long',
    });
    // Asking again is all it takes where the game gives more time.
    const generous = { snapshot: { refund_window_days: 14, refund_max_play_minutes: 300 } };
    expect(ask({ askedAt, ...generous, ...played(119, 121) }, now)).toEqual({
      askedAt: now,
      answer: 'refund',
      reason: 'little_played',
    });
  });

  it('counts the play from before that a device brings afterwards', () => {
    const askedAt = NOW;
    const now = after(3, HOUR);
    const waiting = { askedAt, offlineDevices: [{ installId: 'laptop', lastSeen: after(1) }] };
    expect(said(ask(waiting, now))).toBe('sync: not_synced');
    const back = { askedAt, ...online(now) };
    expect(said(ask({ ...back, ...played(130, 4) }, now))).toBe('decline: played_too_long');
    expect(said(ask({ ...back, ...played(90, 40) }, now))).toBe('refund: little_played');
  });
});

describe('the right to withdraw in the EU and the UK (content/legal/withdrawal.md)', () => {
  /** Finished the game, and asks on the last day. */
  const FINISHED = { country: 'FR', timeZone: 'Europe/Paris', ...played(2400) };
  const waived = { withdrawalConsentAt: PAID, consentConfirmedAt: after(0, 5) };

  it('is there however long they played, if the box was not ticked or the receipt did not say so', () => {
    for (const box of [
      { withdrawalConsentAt: null, consentConfirmedAt: null },
      { ...waived, consentConfirmedAt: null },
      { ...waived, withdrawalConsentAt: null },
    ]) {
      expect(ask({ ...FINISHED, ...box }, after(14))).toEqual({
        askedAt: after(14),
        answer: 'refund',
        reason: 'withdrawal',
      });
    }
  });

  it('ends with the download for those who agreed to that, and then the other rules apply', () => {
    const order = { ...FINISHED, ...waived };
    expect(said(ask({ ...order, downloadedAt: null }))).toBe('refund: withdrawal');
    expect(said(ask(order))).toBe('decline: played_too_long');
    expect(said(ask({ ...order, ...played(119) }))).toBe('refund: little_played');
  });

  it('is for those who live there', () => {
    expect(said(ask({ ...FINISHED, country: 'GB' }))).toBe('refund: withdrawal');
    expect(said(ask({ ...FINISHED, country: 'MQ' }))).toBe('refund: withdrawal');
    expect(said(ask({ ...FINISHED, country: 'US' }))).toBe('decline: played_too_long');
    expect(said(ask({ ...FINISHED, country: 'CH' }))).toBe('decline: played_too_long');
  });

  // Paid at 23:30 UTC on the first of March, which is the second in Paris already.
  const paidAt = new Date('2027-03-01T23:30:00Z');
  it.each([
    ['Europe/London', '2027-03-16T00:00:00Z'],
    ['Europe/Paris', '2027-03-16T23:00:00Z'],
    ['Atlantic/Azores', '2027-03-16T01:00:00Z'],
    ['America/Martinique', '2027-03-16T04:00:00Z'],
    // On a journey: the day ends where their clock says so, on the half hour of ours.
    ['Asia/Kolkata', '2027-03-16T18:30:00Z'],
    // The clocks go forward on the 28th, so the last day begins and ends an hour earlier.
    ['Europe/Athens', '2027-03-29T21:00:00Z', '2027-03-15T10:00:00Z'],
    // Nobody told us where.
    [null, '2027-03-17T01:30:00Z'],
  ])('lasts to the end of the 14th day after the order in %s', (timeZone, end, paid?: string) => {
    const order = { ...FINISHED, timeZone, paidAt: paid ? new Date(paid) : paidAt };
    const over = new Date(end);
    expect(said(ask(order, new Date(over.getTime() - 1)))).toBe('refund: withdrawal');
    expect(said(ask(order, over))).toBe('decline: too_late');
  });

  it('ends no later in any time zone than where we do not know it', () => {
    const later: string[] = [];
    // Before the clocks go back in the north, and in the south.
    for (const day of ['2026-10-20T00:00:00Z', '2027-03-25T00:00:00Z']) {
      for (const timeZone of Intl.supportedValuesOf('timeZone')) {
        const clock = new Intl.DateTimeFormat('en-GB', { timeZone, timeStyle: 'short' });
        const [hours = 0, minutes = 0] = clock.format(new Date(day)).split(':').map(Number);
        // Paid at midnight there, so that the whole day is still to come.
        const paid = Date.parse(day) - (hours * 60 + minutes) * 60_000;
        const unknown = { ...FINISHED, timeZone: null, paidAt: new Date(paid) };
        const over = new Date(paid + 15 * DAY + 2 * HOUR);
        expect(ask(unknown, new Date(over.getTime() - 1)).reason).toBe('withdrawal');
        if (ask({ ...unknown, timeZone }, over).reason === 'withdrawal') later.push(timeZone);
      }
    }
    expect(later).toEqual([]);
  });

  it('counts from the day they first asked, and what they play after that does not matter', () => {
    const order = { ...FINISHED, askedAt: after(14) };
    expect(said(ask({ ...order, ...played(2400, 500) }, after(17)))).toBe('refund: withdrawal');
    // After a week without an answer that request has ended.
    expect(said(ask(order, after(21)))).toBe('decline: too_late');
  });
});

describe('the end of the window (Refund Policy 3.2)', () => {
  const NEW_YORK = { timeZone: 'America/New_York', offlineDevices: [] };

  it.each([
    // The clocks go back on 1 November: at the same time of day, 14 days and an hour later.
    ['2026-10-25T22:30:00Z', '2026-11-08T23:30:00Z'],
    // They go forward on 14 March: the same time of day comes an hour sooner, and is not the end.
    ['2027-03-07T23:30:00Z', '2027-03-21T23:30:00Z'],
    ['2027-05-01T18:30:00Z', '2027-05-15T18:30:00Z'],
  ])('is at the same time of day, or later when the clocks changed: %s', (paid, end) => {
    const order = { ...NEW_YORK, paidAt: new Date(paid) };
    const last = new Date(end);
    expect(said(ask(order, last))).toBe('refund: little_played');
    expect(said(ask(order, new Date(last.getTime() + 1)))).toBe('decline: too_late');
  });

  it('is the last hour that it can be where nobody told us the zone', () => {
    // Bought in New York at 6:30 PM and asked for at 6 PM on the last day, after the clocks went back.
    const paidAt = new Date('2027-10-28T22:30:00Z');
    const askedAt = new Date('2027-11-11T23:00:00Z');
    const order = { ...NEW_YORK, paidAt, played: null };
    expect(said(ask(order, askedAt))).toBe('sync: no_playtime');
    // Two days later the worker looks, which knows no zone.
    const worker = { ...order, askedAt, timeZone: null };
    expect(said(ask(worker, new Date(askedAt.getTime() + 2 * DAY)))).toBe('review: no_playtime');

    const unknown = { ...NEW_YORK, timeZone: null };
    expect(said(ask(unknown, after(14, 2 * HOUR)))).toBe('refund: little_played');
    expect(said(ask(unknown, after(14, 2 * HOUR + 1)))).toBe('decline: too_late');
    // No page says so.
    expect(refundWindowEnds({ ...ORDER, timeZone: null })).toEqual(after(14));
  });
});
