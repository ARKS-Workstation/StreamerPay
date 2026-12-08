import { listFounders, listSwitches, storedBanner } from '@sp/db';
import { formatDate } from '@sp/ui/format';
import type { Metadata } from 'next';

import { switchCopy } from '../../../../chrome/console-switches';
import { BannerForm } from '../../../../console-ui/banner-form';
import styles from '../../../../console-ui/console.module.css';
import { SwitchRows } from '../../../../console-ui/switch-rows';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Kill switches · Console · StreamerPay' };

/** Plan 3.8's order: lead waves, agent nudges, checkout per game, overlay alerts, payouts. */
const ORDER = ['lead_waves', 'agent_nudges', 'checkout:', 'overlay_alerts', 'payout_drafting'];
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
  const [switches, banner, founders, dates] = await Promise.all([
    listSwitches(sql),
    storedBanner(sql),
    listFounders(sql),
    readerDateContext(),
  ]);
  const email = new Map(founders.map((f) => [f.userId, f.email]));
  const changed = (at: Date, by: string | null) =>
    by
      ? `Changed ${formatDate(at, dates)} by ${email.get(by) ?? 'a former owner'}`
      : `Since ${formatDate(at, dates)}`;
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
