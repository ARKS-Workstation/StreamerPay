import { addressMail, getLead, leadNextStep, personEvents, personHistory, personOf } from '@sp/db';
import { channelUrlHint } from '@sp/domain';
import { StatusChip } from '@sp/ui/components';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { eventName, eventSource } from '../../../../../chrome/history-copy';
import { canStop, LEAD_STATUS, leadNextWords, mailWords } from '../../../../../chrome/lead-copy';
import styles from '../../../../../console-ui/console.module.css';
import { EventTable } from '../../../../../console-ui/event-table';
import { LEAD_STATUS_ICON } from '../../../../../console-ui/lead-icons';
import { PersonHistory } from '../../../../../console-ui/person-history';
import { StopEmailsButton } from '../../../../../console-ui/stop-emails';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { consoleMoment, formDay } from '../../../../../lib/leads';
import { readerDateContext } from '../../../../../lib/reader';
import { webSealing } from '../../../../../lib/sealing';

export const metadata: Metadata = { title: 'Lead · Console · StreamerPay' };

/** Messages on a page of the history. */
const PAGE = 20;
/** Each stage is recorded once, so this is all of them but for somebody who pauses all the time. */
const EVENTS = 50;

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
  const from = typeof before === 'string' ? before : null;
  const [next, mail, history, events, dates] = await Promise.all([
    leadNextStep(sql, lead.id, now),
    Promise.all(person.emails.map((email) => addressMail(sql, email, now))),
    // One more than a page, to know whether there is an earlier one.
    personHistory(sql, webSealing(), person, { before: from, limit: PAGE + 1 }),
    personEvents(sql, person, EVENTS),
    readerDateContext(),
  ]);
  const when = consoleMoment(dates);
  const path = `/console/leads/${lead.id}`;
  const last = history.length > PAGE ? history[PAGE - 1] : undefined;
  const several = mail.length > 1;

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
          <dt>Emails to them</dt>
          {mail.map((address) => (
            <dd key={address.email}>
              {several ? (
                <>
                  <bdi>{address.email}</bdi>:{' '}
                </>
              ) : null}
              {mailWords(address)}
            </dd>
          ))}
        </dl>
        <StopEmailsButton address={lead.email} stops={mail.some(canStop)} />
      </div>
      <section className={styles.section} aria-labelledby="messages">
        <h2 className="t-h3" id="messages">
          Messages
        </h2>
        <PersonHistory
          entries={history.slice(0, PAGE)}
          older={last ? `${path}?before=${last.id}#messages` : null}
          newest={from ? `${path}#messages` : null}
          date={when}
          several={several}
        />
      </section>
      <section className={styles.section} aria-labelledby="events">
        <h2 className="t-h3" id="events">
          Events
        </h2>
        <EventTable
          rows={events.map((event) => ({
            id: event.id,
            event: eventName(event),
            at: when(event.at),
            source: eventSource(event),
          }))}
        />
      </section>
    </div>
  );
}
