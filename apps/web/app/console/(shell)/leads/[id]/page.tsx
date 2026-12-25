import { addressMail, getLead, leadNextStep, personOf } from '@sp/db';
import { channelUrlHint } from '@sp/domain';
import { StatusChip } from '@sp/ui/components';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { canStop, LEAD_STATUS, leadNextWords } from '../../../../../chrome/lead-copy';
import styles from '../../../../../console-ui/console.module.css';
import { LEAD_STATUS_ICON } from '../../../../../console-ui/lead-icons';
import { AddressFacts, PersonRecord } from '../../../../../console-ui/person-record';
import { StopEmailsButton } from '../../../../../console-ui/stop-emails';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { consoleMoment, formDay } from '../../../../../lib/leads';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Lead · Console · StreamerPay' };

/** The channel they named, as text; a link once it is one to a channel on Twitch or YouTube. */
function Channel({ value }: { value: string | null }) {
  if (!value) return '—';
  if (channelUrlHint(value) !== value) return <bdi>{value}</bdi>;
  return (
    <a href={value} target="_blank" rel="noopener noreferrer" className="sp-tap">
      {value}
    </a>
  );
}

/**
 * A lead's own page (plan 11.1, 11.2, 14.2): where they stand and what goes out next, what we know
 * about them, a stop for their emails, everything that went between us, and the stages that they
 * reached. A lead who signed up is shown with what went to the creator they became.
 */
export default async function LeadPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const { id } = await params;
  const { before } = await searchParams;
  const sql = webSql();
  const [lead, person] = await Promise.all([getLead(sql, id), personOf(sql, id)]);
  if (!lead || !person) notFound();
  const now = new Date();
  const [next, mail, dates] = await Promise.all([
    leadNextStep(sql, lead.id, now),
    Promise.all(person.emails.map((email) => addressMail(sql, email, now))),
    readerDateContext(),
  ]);
  const when = consoleMoment(dates);

  return (
    <div className={styles.page} data-lead={lead.status}>
      <p className={`t-body-sm ${styles.address}`}>
        <Link href="/console/leads#leads" className="sp-tap">
          Leads
        </Link>{' '}
        / <bdi>{lead.name ?? lead.email}</bdi>
      </p>
      <div className={styles.section}>
        <h1 className={`t-h2 ${styles.address}`}>
          <bdi>{lead.email}</bdi>
        </h1>
        <p className={`t-body ${styles.stands}`}>
          <StatusChip {...LEAD_STATUS[lead.status]} icon={LEAD_STATUS_ICON[lead.status]} />
          {next ? <span data-next={next.state}>{leadNextWords(next, when, now)}</span> : null}
        </p>
        <dl className={`t-body ${styles.facts}`}>
          <dt>Name</dt>
          <dd>
            <bdi>{lead.name ?? '—'}</bdi>
          </dd>
          <dt>Channel</dt>
          <dd>
            <Channel value={lead.channelUrlHint} />
          </dd>
          {lead.creator ? (
            <>
              <dt>Signed up as</dt>
              <dd>
                <Link href={`/console/creators/${lead.creator.id}`} className="sp-tap">
                  <bdi>@{lead.creator.handle}</bdi>
                </Link>
              </dd>
            </>
          ) : null}
          <dt>Form date</dt>
          <dd>{lead.formDate ? formDay(lead.formDate, dates) : '—'}</dd>
          <dt>Wave</dt>
          <dd>{lead.waveStartsAt ? when(lead.waveStartsAt) : 'None yet'}</dd>
          <dt>Imported</dt>
          <dd data-when="">{when(lead.createdAt)}</dd>
          <AddressFacts mail={mail} />
        </dl>
        <StopEmailsButton address={lead.email} stops={mail.some(canStop)} />
      </div>
      <PersonRecord
        person={person}
        path={`/console/leads/${lead.id}`}
        before={before}
        dates={dates}
      />
    </div>
  );
}
