import { METRICS, REPEAT_SELLER } from '@sp/config';
import type {
  ActivationPace as Pace,
  Cohort,
  ConversionByMonth,
  EngagementWeek,
  PostingMonth,
  ReferralFigures,
} from '@sp/db';
import type { DateContext } from '@sp/ui/format';
import Link from 'next/link';

import { cohortView, engagementView, invitesView, paceView, postingView } from '../lib/metrics';
import styles from './console.module.css';
import {
  Activation,
  ActivationPace,
  FirstConversion,
  Invites,
  LeadEngagement,
  PostingStreamers,
  RepeatSellers,
} from './metrics';
import metrics from './metrics.module.css';

/**
 * The metrics pages from their figures (plan 11.8, design 7.2): the console counts them, and the
 * preview for the pictures makes them up (`/console/dev/metrics`).
 */

/** When the figures were counted, and how the reader reads dates. */
interface Counted {
  now: Date;
  dates: DateContext;
}

export function MetricsPage({
  weeks,
  activation,
  conversion,
  repeat,
  months,
  now,
  dates,
}: Counted & {
  weeks: readonly EngagementWeek[];
  activation: readonly Cohort[];
  conversion: ConversionByMonth;
  repeat: readonly Cohort[];
  months: readonly PostingMonth[];
}) {
  const { activationDays, conversionDays, repeatDays } = METRICS;
  const cohorts = (of: readonly Cohort[], label: string, over: string) =>
    cohortView(of, { label, over }, now, dates);
  const afterActivation = `within ${conversionDays} days of the activation`;
  return (
    <div className={`${styles.page} ${metrics.page}`}>
      <h1 className="t-h2">Metrics</h1>
      <p className={`t-body ${styles.muted}`}>
        Counted each time this page opens. Weeks begin on Monday and months on the 1st, in UTC. A
        rate is open until the last of its days is over.
      </p>
      <LeadEngagement {...engagementView(weeks, now, dates)} />
      <Activation
        days={activationDays}
        view={cohorts(
          activation,
          'Activation',
          `active within ${activationDays} days of their code or the first build`,
        )}
      />
      <FirstConversion
        days={conversionDays}
        before={cohorts(
          conversion.beforeLaunch,
          'Before the launch',
          `a sign-up ${afterActivation}`,
        )}
        after={cohorts(conversion.afterLaunch, 'After the launch', `a sale ${afterActivation}`)}
      />
      <RepeatSellers
        days={repeatDays}
        gap={REPEAT_SELLER.gapDays}
        view={cohorts(repeat, 'Repeat sellers', `sold again within ${repeatDays} days`)}
      />
      <PostingStreamers {...postingView(months, now, dates)} />
      <p className="t-body-sm">
        <Link href="/console/metrics/invites" className="sp-tap">
          What came of the invite links
        </Link>
      </p>
    </div>
  );
}

/** How long it takes streamers to become active: the view behind metric 2. */
export function ActivationPage({
  pace,
  now,
  dates,
}: Counted & { pace: { all: Pace; months: readonly Pace[] } }) {
  return (
    <div className={`${styles.page} ${metrics.page}`}>
      <h1 className="t-h2">Days to activation</h1>
      <p className={`t-body ${styles.muted}`}>
        From a streamer’s code, or from the first build that was out if that came later, to the day
        they became active, however long it took. The median has half of them under it and half over
        it. The <Link href="/console/metrics">activation rate</Link> counts only the first{' '}
        {METRICS.activationDays} days.
      </p>
      <ActivationPace {...paceView(pace, now, dates)} />
    </div>
  );
}

/** The referral program in figures, without a name in them. */
export function InvitesPage({ figures, now, dates }: Counted & { figures: ReferralFigures }) {
  return (
    <div className={`${styles.page} ${metrics.page}`}>
      <h1 className="t-h2">Invites</h1>
      <p className={`t-body ${styles.muted}`}>
        Streamers who signed up through another streamer’s invite link, by the month they did. An
        invitation between two accounts of one person does not count. Back to{' '}
        <Link href="/console/metrics">all metrics</Link>.
      </p>
      <Invites {...invitesView(figures, now, dates)} />
    </div>
  );
}
