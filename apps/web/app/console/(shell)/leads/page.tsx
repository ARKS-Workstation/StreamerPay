import { WAVE_AHEAD_DAYS, WAVE_EVERY_DAYS, WAVE_PAUSE_BPS, WAVE_SIZE } from '@sp/config';
import {
  leadsWaitingForWave,
  listSwitches,
  listWaves,
  waveSizeRange,
  waveStarts,
  waveStatus,
} from '@sp/db';
import { Banner } from '@sp/ui/components';
import type { Metadata } from 'next';

import styles from '../../../../console-ui/console.module.css';
import { ScheduleWave, WaveTable, type WaveRow } from '../../../../console-ui/waves';
import waves from '../../../../console-ui/waves.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Leads · Console · StreamerPay' };

/** A count with its share of the leads emailed: "4 · 3.3%", or "0". */
const share = (count: number, of: number) =>
  count === 0 || of === 0 ? String(count) : `${count} · ${((count / of) * 100).toFixed(1)}%`;

/**
 * Leads (plan 14.2): wave scheduling for now (plan 11.2, P21). Leads go out in weekly waves of 100
 * to 300; a wave pauses itself on a bounce or complaint spike, and a founder can pause or resume
 * one, or unschedule one that has not started. The CSV import and the lead list join this page
 * with M1a.20 and M1b.37.
 */
export default async function LeadsPage() {
  await requireConsoleViewer();
  const sql = webSql();
  const [list, waiting, switches, starts, dates] = await Promise.all([
    listWaves(sql),
    leadsWaitingForWave(sql),
    listSwitches(sql),
    waveStarts(sql),
    readerDateContext(),
  ]);
  const now = new Date();
  const switchOn = switches.find((s) => s.name === 'lead_waves')?.isOn ?? false;
  const when = new Intl.DateTimeFormat(dates.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: dates.timeZone,
  });
  const range = waveSizeRange(waiting);
  const rows: WaveRow[] = list.map((w) => {
    const status = waveStatus(w, now);
    const by = (founder: string | null, email: string | null) =>
      founder ? `${email ?? 'A founder'}: ` : '';
    return {
      id: w.id,
      starts: when.format(w.startsAt),
      started: w.startsAt.getTime() <= now.getTime(),
      unschedulable: w.unschedulable,
      leads: w.leads,
      e1Sent: w.e1Sent,
      e2Sent: w.e2Sent,
      bounces: share(w.bounces, w.e1Sent),
      complaints: share(w.complaints, w.e1Sent),
      status,
      note:
        status === 'unscheduled' && w.cancelReason
          ? `${by(w.cancelledBy, w.cancelledByEmail)}${w.cancelReason}`
          : status === 'paused' && w.pauseReason
            ? `${by(w.pausedBy, w.pausedByEmail)}${w.pauseReason}`
            : null,
    };
  });
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Leads</h1>
      <p className={`t-body ${styles.muted}`}>
        Leads are sent in weekly waves of {WAVE_SIZE.min} to {WAVE_SIZE.max}, from the lead mail
        subdomain. A wave pauses itself when its bounces pass {WAVE_PAUSE_BPS.bounce / 100}% or its
        complaints pass {WAVE_PAUSE_BPS.complaint / 100}% of the leads it has emailed; resume it
        here once it is safe.
      </p>
      {switchOn ? null : (
        <Banner
          level="warning"
          message="Lead waves are paused with the kill switch: nothing goes out until it is back on. "
          link={{ href: '/console/switches', label: 'Kill switches' }}
        />
      )}
      <section className={styles.section} aria-labelledby="waves">
        <div className={waves.header}>
          <h2 className="t-h3" id="waves">
            Waves
          </h2>
          <ScheduleWave
            waiting={waiting}
            min={range.min}
            max={range.max}
            starts={starts.map((s) => s.toISOString())}
            everyDays={WAVE_EVERY_DAYS}
            aheadDays={WAVE_AHEAD_DAYS}
          />
        </div>
        <p className={`t-body-sm ${styles.muted} ${waves.waiting}`} data-waiting={waiting}>
          {waiting === 1 ? '1 lead is' : `${waiting} leads are`} waiting for a wave.
        </p>
        <WaveTable rows={rows} switchOn={switchOn} />
      </section>
    </div>
  );
}
