import type { ActivationPace, Cohort, EngagementWeek, PostingMonth } from '@sp/db';

import { ActivationPage, InvitesPage, MetricsPage } from '../../../../../console-ui/metrics-pages';
import { monthStart, weekStart } from '../../../../../lib/metrics';

/** A Thursday in March. */
const NOW = new Date('2027-03-04T15:00:00Z');
const DATES = { locale: 'en-US', timeZone: 'UTC', now: NOW };
const DAY = 86_400_000;

const week = (back: number, leads: number, fast: number, engaged: number): EngagementWeek => {
  const from = weekStart(NOW, back);
  return { from, lastSent: from, leads, fast, engaged };
};

/** A month of which `closed` streamers have had their `days`, counted from its middle. */
const cohort = (
  back: number,
  days: number,
  [streamers, made, closed, closedMade]: readonly [number, number, number, number],
): Cohort => {
  const from = monthStart(NOW, back);
  const closes = new Date(from.getTime() + (20 + days) * DAY);
  return { from, streamers, made, closed, closedMade, closes };
};

const posted = (back: number, streamers: number, sales: number): PostingMonth => ({
  from: monthStart(NOW, back),
  streamers,
  sales,
});

const pace = (
  back: number | null,
  streamers: number,
  active: number,
  medianDays: number | null,
): ActivationPace => ({
  from: back === null ? null : monthStart(NOW, back),
  ...{ streamers, active, medianDays },
});

/**
 * The console's metrics pages with made-up figures, for the pictures (development only): what other
 * checks put into the database would change the real ones. `?of=activation` and `?of=invites` are
 * the pages behind the first.
 */
export default async function MetricsPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { of } = await searchParams;
  if (of === 'activation') {
    const months = [
      ...[pace(0, 6, 0, null), pace(1, 41, 9, 6.25), pace(2, 38, 14, 11.5), pace(3, 57, 22, 13)],
    ];
    return (
      <ActivationPage pace={{ all: pace(null, 142, 45, 10.75), months }} now={NOW} dates={DATES} />
    );
  }
  if (of === 'invites') {
    const invited = (back: number, joined: number, came: number, active: number, sold: number) => ({
      ...{ from: monthStart(NOW, back), joined, invited: came, active, sold },
    });
    const figures = {
      months: [invited(0, 6, 2, 0, 0), invited(1, 41, 11, 3, 1), invited(2, 38, 7, 4, 2)],
      ...{ inviters: 14, withActive: 5, sales: 23, shareCents: 2_921n },
    };
    return <InvitesPage figures={figures} now={NOW} dates={DATES} />;
  }
  return (
    <MetricsPage
      weeks={[week(1, 120, 6, 6), week(3, 160, 11, 17), week(5, 140, 8, 13)]}
      activation={[
        cohort(0, 30, [6, 0, 0, 0]),
        cohort(1, 30, [41, 9, 5, 2]),
        cohort(2, 30, [38, 14, 38, 14]),
        cohort(3, 30, [57, 19, 57, 19]),
      ]}
      conversion={{
        beforeLaunch: [cohort(2, 14, [12, 7, 12, 7]), cohort(3, 14, [9, 4, 9, 4])],
        afterLaunch: [cohort(0, 14, [2, 0, 0, 0]), cohort(1, 14, [15, 6, 9, 5])],
      }}
      repeat={[cohort(0, 60, [3, 0, 0, 0]), cohort(1, 60, [8, 1, 0, 0])]}
      months={[posted(0, 5, 3), posted(1, 9, 21), posted(3, 4, 0)]}
      now={NOW}
      dates={DATES}
    />
  );
}
