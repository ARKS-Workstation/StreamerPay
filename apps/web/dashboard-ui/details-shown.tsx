import { PrivateText } from '@sp/ui/components';
import { Fragment, type ReactNode } from 'react';

import styles from './settings.module.css';

/**
 * Bank details side by side, for somebody who decides whether the new ones are theirs (Creator Terms
 * 16.6 (b)): whose name they are in, in which country, and the end of the account number.
 */
export function DetailsShown({
  rows,
}: {
  /** Null for a value that streamer-safe mode keeps out of the page. */
  rows: readonly { label: string; value: ReactNode }[];
}) {
  return (
    <dl className={styles.facts} data-details-shown="">
      {rows.map(({ label, value }) => (
        <Fragment key={label}>
          <dt className="t-body-sm">{label}</dt>
          <dd className="t-body">
            <PrivateText value={value} label={label} />
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}
