import type { PersonLicence } from '@sp/db';
import { StatusChip } from '@sp/ui/components';
import Link from 'next/link';

import { BREACHES, caseWords, COPY_KINDS, licenceState } from '../chrome/licence-copy';
import { licenceActions } from '../lib/licences';
import styles from './console.module.css';
import { CASE_ICON } from './creator-icons';
import own from './creators.module.css';
import { LicenceActions } from './licence-actions';
import history from './person-history.module.css';

/**
 * The copies of our games that somebody has or had, and what a founder can decide about each (Game
 * Licence 14, Buyer Terms 18.4 to 18.8).
 */
export function PersonLicences({
  licences,
  signature,
  origin,
  now,
  day,
}: {
  licences: readonly PersonLicence[];
  /** The first name that this founder signed an email with last. */
  signature: string;
  origin: string;
  now: Date;
  /** Writes a day as our emails write it. */
  day: (at: Date) => string;
}) {
  return (
    <ul className={history.list}>
      {licences.map((licence) => {
        const { label, tone } = licenceState(licence);
        const { case: about, order } = licence;
        const says = caseWords(licence, { day, now });
        return (
          <li key={licence.id} className={history.entry} data-licence={licence.status}>
            <div className={history.head}>
              <h3 className="t-body-lg">{licence.game}</h3>
              <StatusChip tone={tone} label={label} icon={CASE_ICON[tone]} />
            </div>
            {says ? <p className="t-body">{says}</p> : null}
            {about?.elsewhere.itemId && !about.ended ? (
              <p className="t-body">
                <Link href={`/console/queue/${about.elsewhere.itemId}`} className="sp-tap">
                  Read what they wrote
                </Link>
              </p>
            ) : null}
            <dl className={`t-body-sm ${styles.facts} ${own.facts}`}>
              <dt>{COPY_KINDS[licence.kind]}</dt>
              <dd>{day(licence.since)}</dd>
              {licence.endedAt ? (
                <>
                  <dt>Ended</dt>
                  <dd>{day(licence.endedAt)}</dd>
                </>
              ) : null}
              <dt>Devices</dt>
              <dd>{licence.devices}</dd>
              {order ? (
                <>
                  <dt>Order</dt>
                  <dd>
                    <code className="t-mono-sm">{order.id}</code>
                  </dd>
                </>
              ) : null}
              {about ? (
                <>
                  <dt>Case</dt>
                  <dd>
                    {BREACHES[about.breach].label}
                    {about.openedBy ? (
                      <>
                        . Opened by <bdi>{about.openedBy}</bdi>
                      </>
                    ) : null}
                  </dd>
                </>
              ) : null}
              {about?.pausedAt && !about.ended ? (
                <>
                  <dt>Paused</dt>
                  <dd>{day(about.pausedAt)}</dd>
                </>
              ) : null}
            </dl>
            <LicenceActions
              licenceId={licence.id}
              about={`${licence.game}, ${COPY_KINDS[licence.kind]}`}
              actions={licenceActions(licence, { origin, now })}
              signature={signature}
            />
          </li>
        );
      })}
    </ul>
  );
}
