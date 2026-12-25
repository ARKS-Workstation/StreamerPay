import {
  listFounders,
  listSwitches,
  SIGNUPS_OPEN,
  signupsOpenByDefault,
  storedBanner,
  storedSignups,
} from '@sp/db';
import { formatDate } from '@sp/ui/format';
import type { Metadata } from 'next';

import { switchCopy } from '../../../../chrome/console-switches';
import { BannerForm } from '../../../../console-ui/banner-form';
import styles from '../../../../console-ui/console.module.css';
import { SwitchRows } from '../../../../console-ui/switch-rows';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { webEnvironment } from '../../../../lib/env';
import { LEGAL_PLACES, legalTexts } from '../../../../lib/legal';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Kill switches · Console · StreamerPay' };

/** Plan 3.8's order: lead waves, agent nudges, checkout per game, overlay alerts, payouts. */
const ORDER = [
  'lead_waves',
  'agent_nudges',
  'checkout:',
  'overlay_alerts',
  'payout_drafting',
  'assistant',
];
const planOrder = (name: string) => {
  const at = ORDER.findIndex(
    (prefix) => name === prefix || (prefix.endsWith(':') && name.startsWith(prefix)),
  );
  return at === -1 ? ORDER.length : at;
};

/**
 * The kill switches and the status banner (plan 3.8, 14.2): each change needs a reason, goes in
 * the audit log, and reaches every service within 10 seconds.
 */
export default async function SwitchesPage() {
  await requireConsoleViewer();
  const sql = webSql();
  const [switches, banner, signups, founders, dates] = await Promise.all([
    listSwitches(sql),
    storedBanner(sql),
    storedSignups(sql, signupsOpenByDefault(webEnvironment().APP_ENV)),
    listFounders(sql),
    readerDateContext(),
  ]);
  const email = new Map(founders.map((f) => [f.userId, f.email]));
  const changed = (at: Date, by: string | null) =>
    by
      ? `Changed ${formatDate(at, dates)} by ${email.get(by) ?? 'a former owner'}`
      : `Since ${formatDate(at, dates)}`;
  // What a new streamer agrees to and is told; both should be final before anyone joins (17.2).
  const texts = legalTexts();
  const drafts = (['creator', 'privacy'] as const).filter((name) => texts[name].status === 'draft');
  const draftNote =
    drafts.length === 0
      ? ''
      : ` The ${drafts.map((name) => LEGAL_PLACES[name].title).join(' and the ')} ${drafts.length > 1 ? 'are still drafts' : 'is still a draft'}.`;
  const signupCopy = switchCopy(SIGNUPS_OPEN);
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Kill switches</h1>
      <section className={styles.section} aria-labelledby="switches">
        <h2 className="sp-visually-hidden" id="switches">
          Switches
        </h2>
        <p className={`t-body ${styles.muted}`}>
          A switch that is on lets its feature run. Pausing one takes effect everywhere within 10
          seconds and needs a reason, which goes in the audit log.
        </p>
        <SwitchRows
          rows={[...switches]
            .sort((a, b) => planOrder(a.name) - planOrder(b.name))
            .map((s) => ({
              name: s.name,
              ...switchCopy(s.name),
              isOn: s.isOn,
              changed: changed(s.changedAt, s.changedBy),
            }))}
        />
      </section>
      <section className={styles.section} aria-labelledby="signups">
        <h2 className="t-h3" id="signups">
          Sign-ups
        </h2>
        <p className={`t-body ${styles.muted}`}>
          Whether new streamers can join. In production they start closed.{draftNote}
        </p>
        <SwitchRows
          label="Sign-ups"
          rows={[
            {
              name: SIGNUPS_OPEN,
              ...signupCopy,
              running: signups.isOn ? signupCopy.running : `${signupCopy.running}${draftNote}`,
              isOn: signups.isOn,
              changed: signups.changedBy
                ? changed(signups.changedAt, signups.changedBy)
                : 'Not set yet',
              words: {
                on: 'Open',
                off: 'Closed',
                turnOn: 'Open sign-ups',
                turnOff: 'Close sign-ups',
              },
            },
          ]}
        />
      </section>
      <section className={styles.section} aria-labelledby="banner">
        <h2 className="t-h3" id="banner">
          Status banner
        </h2>
        <p className={`t-body ${styles.muted}`}>
          {banner.shown
            ? `On every page now. ${changed(banner.changedAt, null).replace('Since', 'Shown since')}.`
            : 'Hidden. Show one sentence under the header on every page, for an incident or maintenance.'}
        </p>
        <BannerForm
          shown={banner.shown}
          message={banner.banner?.message ?? ''}
          level={banner.banner?.level ?? 'info'}
          link={banner.banner?.link ?? ''}
        />
      </section>
    </div>
  );
}
