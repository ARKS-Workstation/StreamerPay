import { WAVE_AHEAD_DAYS, WAVE_EVERY_DAYS, WAVE_PAUSE_BPS, WAVE_SIZE } from '@sp/config';
import {
  LEAD_STATUSES,
  leadStatusCounts,
  leadsWaitingForWave,
  listLeads,
  listSwitches,
  listWaves,
  signupsOpenByDefault,
  storedSignups,
  waveSizeRange,
  waveStarts,
  waveStatus,
} from '@sp/db';
import { Banner } from '@sp/ui/components';
import type { Metadata } from 'next';

import styles from '../../../../console-ui/console.module.css';
import { LeadImport, LeadList, type LeadListRow } from '../../../../console-ui/lead-import';
import imports from '../../../../console-ui/lead-import.module.css';
import { ReplyImport } from '../../../../console-ui/reply-import';
import { StopEmails } from '../../../../console-ui/stop-emails';
import { ScheduleWave, WaveTable, type WaveRow } from '../../../../console-ui/waves';
import waves from '../../../../console-ui/waves.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { webEnvironment } from '../../../../lib/env';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Leads · Console · StreamerPay' };

/** A count with its share of the leads emailed: "4 · 3.3%", or "0". */
const share = (count: number, of: number) =>
  count === 0 || of === 0 ? String(count) : `${count} · ${((count / of) * 100).toFixed(1)}%`;

type LeadStatus = (typeof LEAD_STATUSES)[number];

/** Each lead status as the console says it. */
const STATUS: Record<LeadStatus, { label: string; tone: LeadListRow['statusTone'] }> = {
  imported: { label: 'Imported', tone: 'info' },
  in_sequence: { label: 'In sequence', tone: 'info' },
  engaged: { label: 'Engaged', tone: 'success' },
  signed_up: { label: 'Signed up', tone: 'success' },
  unsubscribed: { label: 'Unsubscribed', tone: 'warning' },
  bounced: { label: 'Bounced', tone: 'danger' },
  complained: { label: 'Complained', tone: 'danger' },
  not_a_streamer: { label: 'Not a streamer', tone: 'warning' },
};

const PAGE = 50;

/**
 * Leads (plan 11.1, 11.2, 14.2): the CSV import with its preview, the import of old replies, the
 * waves (weekly, 100 to 300, pausing themselves on a bounce or complaint spike), a stop for whoever
 * asks one of us, and the leads with their status. Each lead's detail joins this page with M1b.37.
 */
export default async function LeadsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const sql = webSql();
  const query = await searchParams;
  const status = LEAD_STATUSES.find((s) => s === query.status);
  const before = typeof query.before === 'string' ? query.before : undefined;
  const [list, signups, waiting, switches, starts, dates, leads, counts] = await Promise.all([
    listWaves(sql),
    storedSignups(sql, signupsOpenByDefault(webEnvironment().APP_ENV)),
    leadsWaitingForWave(sql),
    listSwitches(sql),
    waveStarts(sql),
    readerDateContext(),
    // One more than a page, to know whether an older page has any.
    listLeads(sql, {
      ...(status ? { status } : {}),
      ...(before ? { before } : {}),
      limit: PAGE + 1,
    }),
    leadStatusCounts(sql),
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
  const day = new Intl.DateTimeFormat(dates.locale, { dateStyle: 'medium', timeZone: 'UTC' });
  const shown = leads.slice(0, PAGE);
  const leadRows: LeadListRow[] = shown.map((lead) => ({
    id: lead.id,
    email: lead.email,
    name: lead.name ?? '',
    formDate: lead.formDate ? day.format(new Date(`${lead.formDate}T00:00:00Z`)) : '',
    status: lead.status,
    statusLabel: STATUS[lead.status].label,
    statusTone: STATUS[lead.status].tone,
    wave: lead.waveStartsAt ? when.format(lead.waveStartsAt) : '—',
    imported: when.format(lead.createdAt),
  }));
  const total = LEAD_STATUSES.reduce((sum, s) => sum + counts[s], 0);
  const last = shown.at(-1);
  const older =
    leads.length > PAGE && last
      ? `/console/leads?${new URLSearchParams({ ...(status ? { status } : {}), before: last.id }).toString()}#leads`
      : null;
  const filterLink = (s: LeadStatus | null) => `/console/leads${s ? `?status=${s}` : ''}#leads`;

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
      {signups.isOn ? null : (
        <Banner
          level="warning"
          message="Sign-ups are closed: a streamer who follows an email’s link can’t join yet. "
          link={{ href: '/console/switches', label: 'Open sign-ups' }}
        />
      )}
      <section className={styles.section} aria-labelledby="waves">
        <div className={waves.header} data-waiting={waiting}>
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
        {waiting > 0 ? (
          <p className={`t-body-sm ${styles.muted} ${waves.waiting}`}>
            {waiting === 1 ? '1 lead is' : `${waiting} leads are`} waiting for a wave.
          </p>
        ) : null}
        <WaveTable rows={rows} switchOn={switchOn} />
      </section>
      <section className={styles.section} aria-labelledby="import">
        <h2 className="t-h3" id="import">
          Import leads
        </h2>
        <p className={`t-body-sm ${styles.muted}`}>
          Each row is checked: its address, its domain&rsquo;s mail, and whether it is already a
          lead, a creator or unsubscribed. Nothing is written until you import.
        </p>
        <LeadImport />
      </section>
      <section className={styles.section} aria-labelledby="replies">
        <h2 className="t-h3" id="replies">
          Import old replies
        </h2>
        <p className={`t-body-sm ${styles.muted}`}>
          If people answered the form&rsquo;s automatic email, export those replies from the
          mailbox. A lead without a channel link gets the one they sent. No reply makes a new lead,
          and what they wrote isn&rsquo;t kept.
        </p>
        <ReplyImport />
      </section>
      <section className={styles.section} aria-labelledby="stop">
        <h2 className="t-h3" id="stop">
          Stop emails to an address
        </h2>
        <p className={`t-body-sm ${styles.muted}`}>
          For anyone who asks us to stop, in a reply or any other way. It works like the Unsubscribe
          link in our emails.
        </p>
        <StopEmails />
      </section>
      <section className={styles.section} aria-labelledby="leads">
        <h2 className="t-h3" id="leads">
          Leads
        </h2>
        <ul className={imports.filters} aria-label="Lead status">
          <li>
            <a
              className={`t-body-sm ${imports.filter}`}
              href={filterLink(null)}
              aria-current={status ? undefined : 'true'}
            >
              All <span className="t-mono-sm">{total}</span>
            </a>
          </li>
          {LEAD_STATUSES.filter((s) => counts[s] > 0 || s === status).map((s) => (
            <li key={s}>
              <a
                className={`t-body-sm ${imports.filter}`}
                href={filterLink(s)}
                aria-current={status === s ? 'true' : undefined}
              >
                {STATUS[s].label} <span className="t-mono-sm">{counts[s]}</span>
              </a>
            </li>
          ))}
        </ul>
        <LeadList rows={leadRows} filtered={Boolean(status)} older={Boolean(before)} />
        {older ? (
          <a className="t-body-sm sp-tap" href={older}>
            Older leads
          </a>
        ) : null}
      </section>
    </div>
  );
}
