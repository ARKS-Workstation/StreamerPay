import type { EngagementWeek, PostingMonth } from '@sp/db';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { engagementView, monthStart, postingView, weekStart } from './lib/metrics';

/** What the console says of the funnel's metrics (plan 11.8, design 7.2). */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A Thursday. */
const NOW = new Date('2027-03-04T15:00:00.000Z');
/** A reader whose days begin eight hours after ours: their Monday is not the week's. */
const DATES = { locale: 'en-US', timeZone: 'America/Los_Angeles', now: NOW };

describe('the weeks and months', () => {
  it('begin on a Monday and on the first, in UTC', () => {
    expect(weekStart(NOW)).toEqual(new Date('2027-03-01T00:00:00Z'));
    expect(weekStart(new Date('2027-03-01T00:00:00Z'))).toEqual(new Date('2027-03-01T00:00:00Z'));
    expect(weekStart(new Date('2027-03-07T23:59:59Z'))).toEqual(new Date('2027-03-01T00:00:00Z'));
    expect(weekStart(NOW, 11)).toEqual(new Date('2026-12-14T00:00:00Z'));
    expect(monthStart(NOW)).toEqual(new Date('2027-03-01T00:00:00Z'));
    expect(monthStart(NOW, 3)).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(monthStart(new Date('2027-12-31T23:59:59Z'), 11)).toEqual(new Date('2027-01-01T00:00Z'));
  });
});

describe('1. lead engagement', () => {
  const week = (back: number, counts: Partial<EngagementWeek> = {}): EngagementWeek => {
    const from = weekStart(NOW, back);
    return { from, lastSent: from, leads: 100, fast: 4, engaged: 9, ...counts };
  };
  const open = (now: Date, one: EngagementWeek) => {
    const [row] = engagementView([one], now, DATES).rows;
    return [row?.fastRate === null, row?.rate === null];
  };

  it('has no rate for a week before the window of its last email is over, nor before it ends', () => {
    const { from } = week(0);
    const at = (ms: number) => new Date(from.getTime() + ms);
    // One wave on Monday: its 72 hours are over on Thursday, but more may go until Sunday.
    expect(open(at(7 * DAY - 1), week(0))).toEqual([true, true]);
    expect(open(at(7 * DAY), week(0))).toEqual([false, true]);
    expect(open(at(14 * DAY - 1), week(0))).toEqual([false, true]);
    expect(open(at(14 * DAY), week(0))).toEqual([false, false]);
    // And one late on Sunday.
    const late = week(0, { lastSent: at(6 * DAY + 20 * HOUR) });
    expect(open(at((6 + 3) * DAY + 20 * HOUR - 1), late)).toEqual([true, true]);
    expect(open(at((6 + 3) * DAY + 20 * HOUR), late)).toEqual([false, true]);
    expect(open(at((6 + 14) * DAY + 20 * HOUR), late)).toEqual([false, false]);
  });

  it('sums the weeks whose window is over in a tile, and leaves the others out of it', () => {
    const weeks = [
      week(0, { fast: 50, engaged: 50 }),
      week(1, { leads: 300, fast: 30, engaged: 60 }),
      week(3, { leads: 200, fast: 5, engaged: 15 }),
      week(4, { leads: 212, fast: 6, engaged: 16 }),
    ];
    const view = engagementView(weeks, NOW, DATES);
    expect(view.tiles).toEqual([
      {
        label: 'Lead engagement',
        value: '7.5%',
        over: 'engaged within 14 days of E1: 31 of 412 leads',
      },
      {
        label: 'Fast signals',
        value: '5.8%',
        over: 'engaged within 72 hours of E1: 41 of 712 leads',
      },
    ]);
    expect(view.rows.map((row) => [row.week, row.leads, row.fastRate, row.rate])).toEqual([
      ['Mar 1', 100, null, null],
      ['Feb 22', 300, '10.0%', null],
      ['Feb 8', 200, '2.5%', '7.5%'],
      ['Feb 1', 212, '2.8%', '7.5%'],
    ]);
  });

  it('says when the first rate comes while every week is open', () => {
    const { tiles } = engagementView([week(0), week(1)], NOW, DATES);
    expect(tiles.map(({ value, over }) => [value, over])).toEqual([
      // The Monday two weeks after the email, as the evening before it in Los Angeles.
      [null, 'engaged within 14 days of E1: the first week closes Mar 7'],
      ['4.0%', 'engaged within 72 hours of E1: 4 of 100 leads'],
    ]);
    expect(engagementView([], NOW, DATES)).toMatchObject({ tiles: [], rows: [] });
  });
});

describe('5. posting streamers', () => {
  const month = (back: number, streamers: number, sales = 0): PostingMonth => ({
    from: monthStart(NOW, back),
    streamers,
    sales,
  });

  afterEach(() => vi.unstubAllEnvs());

  it('shows every month since the first, the last one that is over in a tile', () => {
    // A server whose own months begin later than ours names them the same.
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const view = postingView([month(0, 2), month(1, 7), month(3, 4)], NOW, DATES);
    expect(view.sold).toBe(false);
    expect(view.tiles).toEqual([{ label: 'Posting streamers', value: '7', over: 'in February' }]);
    expect(view.rows.map((row) => [row.id, row.month, row.streamers, row.open])).toEqual([
      ['2027-03', 'March', 2, true],
      ['2027-02', 'February', 7, false],
      ['2027-01', 'January', 0, false],
      ['2026-12', 'December 2026', 4, false],
    ]);
  });

  it('counts a last month in which nobody posted', () => {
    const { tiles } = postingView([month(3, 4)], NOW, DATES);
    expect(tiles).toEqual([{ label: 'Posting streamers', value: '0', over: 'in February' }]);
  });

  it('shows the days so far in the first month, and nothing before it', () => {
    expect(postingView([month(0, 2)], NOW, DATES)).toMatchObject({
      tiles: [{ value: '2', over: 'in March so far' }],
      rows: [{ month: 'March', open: true }],
    });
    expect(postingView([], NOW, DATES)).toEqual({ tiles: [], sold: false, rows: [] });
  });

  it('sets the credited sales beside them once there is one, with no rate for a month that runs', () => {
    const months = [month(0, 3, 1), month(1, 40, 90), month(2, 0, 2), month(3, 8, 0)];
    const view = postingView(months, NOW, DATES);
    expect(view.sold).toBe(true);
    expect(view.tiles[1]).toEqual({
      label: 'Sales per posting streamer',
      value: '2.25',
      over: 'credited, in February: 90 in all',
    });
    expect(view.rows.map((row) => [row.sales, row.salesEach])).toEqual([
      [1, null],
      [90, '2.25'],
      [2, '—'],
      [0, '0.00'],
    ]);
  });
});
