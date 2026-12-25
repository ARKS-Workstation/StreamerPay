import { addressMail, lastSignature, personFacts, personLicences, personOf } from '@sp/db';
import { noticeDay } from '@sp/emails';
import { StatusChip } from '@sp/ui/components';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { canStop, LEAD_STATUS } from '../../../../../../chrome/lead-copy';
import { creatorStatus } from '../../../../../../chrome/person-copy';
import styles from '../../../../../../console-ui/console.module.css';
import { DeleteAccount } from '../../../../../../console-ui/delete-account';
import { LEAD_STATUS_ICON } from '../../../../../../console-ui/lead-icons';
import { PersonLicences } from '../../../../../../console-ui/person-licences';
import { AddressFacts, PersonRecord } from '../../../../../../console-ui/person-record';
import { StopEmailsButton } from '../../../../../../console-ui/stop-emails';
import { requireConsoleViewer } from '../../../../../../lib/console-viewer';
import { webSql } from '../../../../../../lib/db';
import { webPublicOrigin } from '../../../../../../lib/env';
import { consoleMoment } from '../../../../../../lib/leads';
import { personPath } from '../../../../../../lib/paths';
import { readerDateContext } from '../../../../../../lib/reader';

export const metadata: Metadata = { title: 'Person · Console · StreamerPay' };

/**
 * Anybody we write to or who writes to us (plan 14.2 Messages), by the ID of the creator, lead,
 * notify-me sign-up or account that they are: what they are to us, what mail still goes to each of
 * their addresses, with a stop and the way to undo a block, the games they have, with what a founder
 * decides about a licence, and everything that went between us.
 */
export default async function PersonPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { founder } = await requireConsoleViewer();
  const { id } = await params;
  const { before } = await searchParams;
  const sql = webSql();
  const person = await personOf(sql, id);
  if (!person) notFound();
  const now = new Date();
  const [facts, mail, licences, signature, dates] = await Promise.all([
    personFacts(sql, person),
    Promise.all(person.emails.map((email) => addressMail(sql, email, now))),
    personLicences(sql, person.userIds),
    lastSignature(sql, founder.userId),
    readerDateContext(),
  ]);
  const { creator, account, leads, waitsFor } = facts;
  const when = consoleMoment(dates);
  const [address] = person.emails;
  const [accountId] = person.userIds;
  const name = creator ? `@${creator.handle}` : (person.name ?? address ?? 'No address left');

  return (
    <div className={styles.page} data-person="">
      <p className={`t-body-sm ${styles.address}`}>
        <Link href="/console/messages" className="sp-tap">
          Messages
        </Link>{' '}
        / <bdi>{name}</bdi>
      </p>
      <div className={styles.section}>
        <h1 className={`t-h2 ${styles.address}`}>
          <bdi>{name}</bdi>
        </h1>
        <dl className={`t-body ${styles.facts}`}>
          {creator ? (
            <>
              <dt>Creator</dt>
              <dd>
                Signed up <span data-when="">{when(creator.since)}</span>. The account is{' '}
                {creatorStatus(creator)}.{' '}
                <Link href={`/console/creators/${person.creatorId}`} className="sp-tap">
                  Look at it
                </Link>
              </dd>
            </>
          ) : account ? (
            <>
              <dt>Account</dt>
              <dd>
                Since <span data-when="">{when(account.since)}</span>, not as a creator.
                {account.deleted ? ' They have deleted it.' : ''}
              </dd>
            </>
          ) : null}
          {leads.length > 0 ? <dt>{leads.length === 1 ? 'Lead' : 'Leads'}</dt> : null}
          {leads.map((lead) => (
            <dd key={lead.id} className={styles.stands}>
              <Link href={`/console/leads/${lead.id}`} className="sp-tap">
                <bdi>{lead.email}</bdi>
              </Link>
              <StatusChip {...LEAD_STATUS[lead.status]} icon={LEAD_STATUS_ICON[lead.status]} />
            </dd>
          ))}
          {waitsFor.length > 0 ? <dt>Launch emails</dt> : null}
          {waitsFor.map(({ game, confirmed }) => (
            <dd key={game}>
              {game}
              {confirmed ? '' : ', not confirmed yet'}
            </dd>
          ))}
          {mail.length > 0 ? <AddressFacts mail={mail} /> : null}
        </dl>
        {address ? <StopEmailsButton address={address} stops={mail.some(canStop)} /> : null}
        {account && !account.deleted && !creator && accountId ? (
          <DeleteAccount userId={accountId} />
        ) : null}
      </div>
      {licences.length > 0 ? (
        <section className={styles.section} aria-labelledby="games">
          <h2 className="t-h3" id="games">
            Games
          </h2>
          <PersonLicences
            licences={licences}
            signature={signature}
            origin={webPublicOrigin()}
            now={now}
            day={noticeDay}
          />
        </section>
      ) : null}
      <PersonRecord person={person} path={personPath(id)} before={before} dates={dates} />
    </div>
  );
}
