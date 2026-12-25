import { personEvents, personHistory, type AddressMail, type Person } from '@sp/db';
import type { DateContext } from '@sp/ui/format';

import { eventName, eventSource } from '../chrome/history-copy';
import { mailWords } from '../chrome/lead-copy';
import { unblockWords } from '../chrome/person-copy';
import { webSql } from '../lib/db';
import { consoleMoment } from '../lib/leads';
import { webSealing } from '../lib/sealing';
import styles from './console.module.css';
import { EventTable } from './event-table';
import { PersonHistory } from './person-history';
import { UnblockButton } from './unblock-emails';

/** Messages on a page of the history. */
const PAGE = 20;
/** Each stage is recorded once, so this is all of them but for somebody who pauses all the time. */
const EVENTS = 50;

/**
 * What mail still goes to each of somebody's addresses, for a page's list of facts, with the way
 * to let it through again where a block stops all of it.
 */
export function AddressFacts({ mail }: { mail: readonly AddressMail[] }) {
  return (
    <>
      <dt>Emails to them</dt>
      {mail.map((address) => (
        <dd key={address.email} className={styles.addressFact}>
          <span>
            {mail.length > 1 ? (
              <>
                <bdi>{address.email}</bdi>:{' '}
              </>
            ) : null}
            {mailWords(address)}
          </span>
          <UnblockButton address={address.email} says={unblockWords(address)} />
        </dd>
      ))}
    </>
  );
}

/**
 * Everything that went between us and somebody, the newest first, and the stages that they reached
 * (plan 14.2): the lower part of a lead's page and of a person's.
 */
export async function PersonRecord({
  person,
  path,
  before,
  dates,
}: {
  person: Person;
  /** The page's own address, to page through the messages at. */
  path: string;
  /** The message that the page starts after, from the address (`?before=`). */
  before: string | string[] | undefined;
  dates: DateContext;
}) {
  const sql = webSql();
  const from = typeof before === 'string' ? before : null;
  const [history, events] = await Promise.all([
    // One more than a page, to know whether there is an earlier one.
    personHistory(sql, webSealing(), person, { before: from, limit: PAGE + 1 }),
    personEvents(sql, person, EVENTS),
  ]);
  const when = consoleMoment(dates);
  const last = history.length > PAGE ? history[PAGE - 1] : undefined;
  return (
    <>
      <section className={styles.section} aria-labelledby="messages">
        <h2 className="t-h3" id="messages">
          Messages
        </h2>
        <PersonHistory
          entries={history.slice(0, PAGE)}
          older={last ? `${path}?before=${last.id}#messages` : null}
          newest={from ? `${path}#messages` : null}
          date={when}
          several={person.emails.length > 1}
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
    </>
  );
}
